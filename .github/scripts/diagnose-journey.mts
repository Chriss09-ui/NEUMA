import { DevelopmentExecutor, type ExecutionOutcome } from "../../src/development/development-executor.mjs";
import { errorField } from "../../src/runtime/type-boundary.mjs";

// CI's mock journey runs in this process. A fresh probe cannot explain an
// earlier native failure. Never print application inputs, output or paths.
let remaining = 8;
async function observe(stage: "sandbox" | "action", pending: Promise<ExecutionOutcome>) {
  try {
    const result = await pending;
    if (result.status !== "passed" && remaining-- > 0) {
      const marker = /^NEUMA_ISOLATION_FAIL line=\d{1,6} win32=\d{1,10}$/m.exec(result.stderr)?.[0];
      const status = ["error", "not_run", "failed"].includes(result.status) ? result.status : "unknown";
      const reason = ["timeout", "isolation_setup_failed", "cleanup_failed", "cancelled", "spawn_failed",
        "invalid_action_or_execution_directory", "action_result_missing_or_failed", "process_terminated",
        "isolation_helper_unavailable", "progress_save_failed"].find(name => name === result.reason);
      console.log(JSON.stringify({ stage, status, reason, exitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode : null, marker }));
    }
    return result;
  } catch (error) {
    const code = ["EACCES", "EPERM", "EBUSY", "ENOENT", "ENOTEMPTY"].find(name => name === errorField(error, "code"));
    if (remaining-- > 0) console.log(JSON.stringify({ stage, status: "exception", code }));
    throw error;
  }
}

const { sandboxRun, runAction } = DevelopmentExecutor.prototype;
DevelopmentExecutor.prototype.sandboxRun = function (input) { return observe("sandbox", sandboxRun.call(this, input)); };
DevelopmentExecutor.prototype.runAction = function (input) { return observe("action", runAction.call(this, input)); };
