import type test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DevelopmentController } from "../../src/development/development.mjs";
import type { DevelopmentContext } from "../../src/development/development-controller-types.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { readDevelopmentRunRecord } from "../../src/development/development-record.mjs";
import { createPlatformSnapshot } from "../../src/architecture/platform-contract.mjs";
import { newProbeId, newProbeLog, type ProbeAttempt } from "../../src/development/page-probe-record.mjs";
import { developmentArchitecture } from "./development.mjs";
import { dashboardApplicationDesign, dashboardApplicationPlan, unseal } from "./dashboard-application-fixture.mjs";

export async function probeFixture(t: test.TestContext, agent = "weekly", shared?: DevelopmentController) {
  const root = shared?.dataDir ?? await mkdtemp(join(tmpdir(), "neuma-trial-"));
  if (!shared) t.after(async () => { await unseal(root); await rm(root, { force: true, recursive: true }); });
  const controller = shared ?? new DevelopmentController({ dataDir: root, cwd: root, config: { llmConfigured: true } });
  const architecture = developmentArchitecture({ agentId: agent, platformSnapshot: createPlatformSnapshot({ allowNetwork: false }), design: dashboardApplicationDesign() });
  const plan = dashboardApplicationPlan(architecture.requirements, architecture.design);
  const agentId = architecture.agentId, id = "dev_" + (shared ? "b" : "a").repeat(32);
  const architectureRef = { version: architecture.version, candidateHash: architecture.candidateHash };
  const record = readDevelopmentRunRecord(await controller.store.create({ id, agentId, architectureRef, architecture, name: architecture.name,
    version: 1, pageProbes: newProbeLog({ id, agentId, architectureRef }), status: "running", phase: "developing", delivery: "blocked",
    summary: "试用", budgets: { corrections: 3, planRevisions: 2, integrationRepairs: 2 }, planning: { turns: 1 }, tasks: [], plan,
    planHash: hashValue(plan), planAttempts: [], reviews: [], reports: [], handoffs: [], currentTaskId: "ui", package: null, deliveries: [], feedback: null }));
  const abort = new AbortController();
  const ctx: DevelopmentContext = { controller: abort, signal: abort.signal, record, onProgress() {}, handles: new Set(), writes: Promise.resolve(),
    done: Promise.resolve(), finish() {} };
  controller.active.set(agentId, ctx);
  t.after(() => { abort.abort(); controller.active.delete(agentId); });
  const source = await controller.workspace.snapshot(agentId, id);
  const log = record.pageProbes!;
  const start = (): ProbeAttempt => {
    const row: ProbeAttempt = { id: newProbeId(), planHash: record.planHash!, role: "developer", taskId: "ui", sourceHash: source.hash,
      buildHash: source.hash, key: hashValue("scene"), intent: hashValue("frozen"), request: hashValue("request"), scene: hashValue("steps"),
      mode: "frozen", status: "pending", summary: "测试登记", actions: 0, kinds: ["click"], events: [], elapsedMs: 0, images: [] };
    log.attempts.push(row);
    return row;
  };
  return { root, controller, ctx, abort, source, record, log, start };
}
