import { DASHBOARD_APPLICATION_HTML, dashboardApplicationDesign, dashboardApplicationDraft, dashboardPlanReply, startDashboardApplicationModel, type FixtureReply } from "../helpers/dashboard-application-fixture.mjs";
import { fixtureJsonObject, fixtureRequirements, fixtureString, fixtureText, type FixtureChatRequest } from "../helpers/http-model.mjs";
import { sufficientPreflight } from "../helpers/consultation.mjs";
import { architectureStageSubmission } from "../helpers/architecture-stages.mjs";
import { passingReview, validDesign } from "../helpers/architecture.mjs";
import { fidelityResult } from "../helpers/fidelity.mjs";
import { emptyDraft } from "../../src/requirements/core.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import type { RequirementItem } from "../../src/contracts/architecture.mjs";
import type { JourneyScenario } from "./scenario.mjs";

function designFor(requirements: RequirementItem[]) {
  const fixed = dashboardApplicationDesign(requirements);
  return validDesign(requirements, { ...fixed, schemaVersion: 3 as const,
    components: [{ id: "dashboard", purpose: "呈现和切换固定经营指标", necessity: "让用户在同一看板复盘两个周期", inputs: "周期", outputs: "对应的三项指标" }],
    steps: [{ id: "display", componentId: "dashboard", dependsOn: [], input: "用户选择", output: "经营指标", completion: "页面呈现对应周期的数据" }],
    coverage: requirements.map(item => ({ requirementId: item.id, componentIds: ["dashboard"], verification: item.text })),
    execution: { language: "javascript", hosting: "builtin", reason: "一个受控的本地周期动作和一个托管页面即可完成任务" },
    selectionBasis: { capacity: "两个固定演示周期", process: "按选择读取指标并更新页面", quality: "界面与动作返回的实际周期一致",
      requirementIds: requirements.map(item => item.id), assumptions: [] },
    acceptance: fixed.acceptance.map(row => ({ ...row, verification: { stage: "development", owner: "generated-code", adapterId: "action" } as const })),
  });
}

export function startJourneyModel(scenario: JourneyScenario, inspectPrompt?: (system: string, names: readonly string[]) => void) {
  let requirements: RequirementItem[] = [];
  const controls = `<section class="filters">
    <label>复盘备注 <input id="note" oninput="document.getElementById('echoNote').textContent=this.value"></label><output id="echoNote"></output>
    <label>展示比例 <input type="range" id="scale" min="10" max="90" value="30" oninput="document.getElementById('bar').setAttribute('width',this.value)"></label>
    <svg id="plot" aria-label="展示比例" width="100" height="20"><rect id="bar" width="30" height="20" fill="#2b6149"/></svg></section>`;
  return startDashboardApplicationModel({ imageInput: true, html: DASHBOARD_APPLICATION_HTML.replace('<section class="insight">', controls + '<section class="insight">'), browserChecks: scenario.browserChecks, async respond(body: FixtureChatRequest, names): Promise<FixtureReply | undefined> {
    const system = fixtureText(body.messages[0]?.content);
    inspectPrompt?.(system, names);
    const content = body.messages.find(message => message.role === "user")?.content;
    const first = fixtureText(content);
    if (!names.length && Array.isArray(content) && content.some(part => part.type === "image_url"
      && String(objectFields(part.image_url).url).startsWith("data:image/png;base64,iVBOR"))) return { reply: '{"verdict":"pass"}' };
    if (!body.stream) {
      if (system.includes("需求实现审查者")) return { name: "preflight", json: await sufficientPreflight() };
      const payload = fixtureJsonObject(first);
      const messages = Array.isArray(payload.evidenceMessages) ? payload.evidenceMessages.map(objectFields) : [];
      const current = payload.latestUserMessage ?? messages.find(row => row.id === payload.latestUserMessageId)?.content;
      const initial = current === scenario.userTurns[0];
      const draft = initial ? emptyDraft() : dashboardApplicationDraft();
      if (!initial) draft.task.value += "，允许编辑复盘备注并通过滑块调节演示图形";
      if (initial) draft.name = { value: "经营数据看板", source: "user" };
      return { name: "draft", json: { draft, proposedGap: initial ? "task" : "none", question: initial ? "你想在什么场景下看哪些指标，怎样选择统计周期？" : "" } };
    }
    if (names.includes("open_agent_requirements")) return { name: "open_agent_requirements", args: { mode: "new" } };
    if (names.includes("submit_requirement_route")) return { name: "submit_requirement_route", args: { route: "continue", quote: "" } };
    if (names.includes("run_application_action")) return undefined;
    const payload = fixtureJsonObject(first);
    if (Array.isArray(payload.requirements)) requirements = fixtureRequirements(payload.requirements);
    const design = designFor(requirements);
    if (names.some(name => /^submit_architecture_(blueprint|module|integration)$/.test(name))) {
      const stage = architectureStageSubmission({ tools: names.map(name => ({ name })), payload: { ...payload, requirements }, candidate: design });
      return stage ? { name: stage.name!, args: stage.args } : undefined;
    }
    if (names.includes("submit_architecture_review")) {
      const review = passingReview(fixtureString(payload.candidateHash), design);
      return { name: "submit_architecture_review", args: { ...review, acceptanceScopeChecks: review.acceptanceScopeChecks!.map(row =>
        ({ acceptanceId: row.acceptanceId, adapterRulePath: "/adapters/action/proves", sufficient: true, reason: row.reason })) } };
    }
    if (names.includes("submit_requirement_fidelity")) return { name: "submit_requirement_fidelity",
      args: fidelityResult({ contextHash: payload.contextHash, requirements, candidate: design }) };
    if (names.includes("submit_development_plan")) return dashboardPlanReply(body, requirements, design, scenario.browserChecks, 3);
    return undefined;
  } });
}
