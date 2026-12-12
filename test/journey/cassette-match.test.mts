import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { RequestBindings, SamplePrivacy } from "./cassette-privacy.mjs";
import { matchRequest } from "./cassette.mjs";

test("匹配保留跨字段的引用关系、用户提供的校验和与工具契约", () => {
  function signature(task: string, reference: string, checksum: string, type: string) {
    const payload = { task, reference, checksum };
    return matchRequest("/v1/chat/completions", {
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      tools: [{ function: { name: "submit_result", parameters: { properties: { result: { type } } } } }],
    }, new RequestBindings(new SamplePrivacy())).sha256;
  }
  const a = randomUUID(), b = randomUUID(), checksum = "a".repeat(64), expected = signature(a, a, checksum, "string");
  assert.equal(signature(b, b, checksum, "string"), expected);
  assert.notEqual(signature(a, b, checksum, "string"), expected);
  assert.notEqual(signature(a, a, "b".repeat(64), "string"), expected);
  assert.notEqual(signature(a, a, checksum, "number"), expected);
});

test("仅候选助手系统提示中的临时目录随运行绑定，业务发话仍逐字核对", () => {
  const signature = (suffix: string, role: string) => matchRequest("/v1/chat/completions", { messages: [{ role,
    content: "参考资料\n<cwd>\n" + join(tmpdir(), "neuma-activation-page-" + suffix, "agents", "demo", "workspace") + "\n</cwd>" }] },
    new RequestBindings(new SamplePrivacy())).sha256;
  assert.equal(signature("abc123", "system"), signature("def456", "system"));
  assert.notEqual(signature("abc123", "user"), signature("def456", "user"));
});

test("整合修复任务及后续报告绑定同一编号，业务文本和其他任务编号仍参与匹配", () => {
  const signature = (id: string, taskId: string, note: string, integration = true) => {
    const bindings = new RequestBindings(new SamplePrivacy());
    const request = (payload: unknown) => matchRequest("/v1/chat/completions", { messages: [{ role: "user", content: JSON.stringify(payload) }] }, bindings).sha256;
    return [request({ task: { id, integration } }), request({ report: { taskId }, note })];
  };
  const a = "integration_ab12cd34", b = "integration_9abc1234";
  assert.deepEqual(signature(a, a, "固定备注"), signature(b, b, "固定备注"));
  assert.notDeepEqual(signature(a, b, "固定备注"), signature(b, b, "固定备注"));
  assert.notDeepEqual(signature(a, a, a), signature(b, b, b));
  assert.notDeepEqual(signature(a, a, "", false), signature(b, b, "", false));
});
