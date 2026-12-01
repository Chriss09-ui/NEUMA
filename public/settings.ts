import { errorInfo } from "./ui-types.js";
type ModelKind = "model" | "jev";
interface SecretView { set: boolean; hint?: string | undefined }
interface SettingsView { chatUrl: string; model: string; vertexProject?: string; jevModel: string; apiKey: SecretView; jevApiKey: SecretView; llmConfigured: boolean; jevConfigured: boolean }
import { pageElement, type PageElements } from "./page-elements.js";
const byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const MIMO_URL = "https://api.xiaomimimo.com/v1/chat/completions";
const form = byId("settings-form");
const provider = byId("settings-provider"), project = byId("settings-vertex-project");
const vertexSelected = () => provider.value === "vertex";
let customModel = "", vertexModel = "google/gemini-4-hydrogen";
const fields = { chatUrl: byId("settings-chat-url"), model: byId("settings-model"), apiKey: byId("settings-api-key"),
  jevApiKey: byId("settings-jev-key"), jevModel: byId("settings-jev-model") };
let current: SettingsView | null = null, saving = false, clearJev = false;
let loading: { sequence: number } | null = null, loadSequence = 0;
let modelTest: { kind: ModelKind; sequence: number; controller: AbortController } | null = null, modelTestSequence = 0;
const editedFields = new Set();

function showError(message = "") { byId("settings-error").textContent = message; byId("settings-error").hidden = !message; }

function keyHelp(secret: SecretView | undefined, optional: boolean) {
  if (!secret?.set) return optional ? "未设置。留空则不启用。" : "未设置。";
  return `已设置${secret.hint ? `（末尾 ${secret.hint}）` : ""}。留空表示不修改，填写新值会替换。`;
}

function setStatus(id: keyof PageElements, configured: boolean, optional: boolean) {
  const el = byId(id);
  el.className = `status ${configured ? "ok" : optional ? "" : "off"}`;
  el.textContent = configured ? "已配置" : optional ? "未启用" : "未配置";
}

function fill(settings: SettingsView, preserveEdits = false) {
  current = settings;
  if (!preserveEdits) { editedFields.clear(); clearJev = false; }
  if (!editedFields.has("provider")) provider.value = settings.vertexProject ? "vertex" : "api-key";
  if (!editedFields.has("vertexProject")) project.value = settings.vertexProject ?? "";
  for (const [key, field] of Object.entries(fields)) {
    if (!editedFields.has(key)) field.value = ["apiKey", "jevApiKey"].includes(key) ? "" : settings[key as "chatUrl" | "model" | "jevModel"];
  }
  if (settings.vertexProject && !editedFields.has("chatUrl")) fields.chatUrl.value = "";
  fields.apiKey.placeholder = settings.apiKey.set ? "••••••••••••" : "粘贴 API Key";
  fields.jevApiKey.placeholder = settings.jevApiKey.set ? "••••••••••••" : "粘贴 TypeSafe API Key";
  byId("settings-api-key-help").textContent = keyHelp(settings.apiKey, false);
  byId("settings-jev-key-help").textContent = clearJev ? "保存后将清除 Jev Key 并停用 Jev。" : keyHelp(settings.jevApiKey, true);
  byId("settings-clear-jev").hidden = !settings.jevApiKey.set;
  byId("settings-clear-jev").textContent = clearJev ? "撤销清除" : "清除此 Key";
  setStatus("settings-llm-status", settings.llmConfigured, false);
  setStatus("settings-jev-status", settings.jevConfigured, true);
}

async function load() {
  if (loading || saving || modelTest) return;
  const request = { sequence: ++loadSequence }; loading = request;
  updateControls();
  try {
    const response = await fetch("/api/settings");
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (request.sequence !== loadSequence || saving) return;
    fill(result, true);
    showError();
  } catch {
    if (request.sequence === loadSequence && !saving) showError("无法读取当前配置，请确认本地服务正在运行。");
  } finally { if (loading === request) { loading = null; updateControls(); } }
}

for (const [key, field] of Object.entries(fields)) field.addEventListener("input", () => {
  editedFields.add(key);
  if (["chatUrl", "model", "apiKey"].includes(key)) {
    invalidateTest("model");
  } else invalidateTest("jev");
});

function updateControls() {
  for (const el of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) el.disabled = saving || !!modelTest;
  const vertex = vertexSelected();
  provider.disabled = saving || !!modelTest;
  byId("settings-vertex-field").hidden = !vertex;
  byId("settings-url-field").hidden = byId("settings-key-field").hidden = vertex;
  fields.chatUrl.required = !vertex; project.required = vertex;
  fields.chatUrl.disabled = fields.apiKey.disabled = provider.disabled || vertex;
  project.disabled = provider.disabled || !vertex;
  byId("settings-save").textContent = saving ? "保存中…" : "保存设置";
  for (const kind of ["model", "jev"] as const) {
    const testing = modelTest?.kind === kind;
    byId(`settings-${kind}-test`).disabled = saving || !!modelTest || !!loading || !current;
    byId(`settings-${kind}-test`).textContent = testing ? "测试中…" : "测试连接";
    byId(`settings-${kind}-test-cancel`).hidden = !testing;
    byId(`settings-${kind}-test-cancel`).disabled = !testing;
  }
}

function showTestResult(message = "", state = "", kind: ModelKind = "model") {
  const result = byId(`settings-${kind}-test-result`);
  result.textContent = message; result.hidden = !message; result.dataset.state = state;
}

function cancelModelTest(message = "测试已取消。", kind = modelTest?.kind) {
  if (!modelTest || modelTest.kind !== kind) return;
  const request = modelTest; modelTest = null; modelTestSequence++;
  request.controller.abort(); showTestResult(message, "cancelled", request.kind); updateControls();
}

function invalidateTest(kind: ModelKind) {
  cancelModelTest("", kind); showTestResult("", "", kind);
}

async function testConnection(kind: ModelKind = "model") {
  if (saving || modelTest || loading || !current) return;
  const body: Record<string, string | string[]> = kind === "jev" ? { jevModel: fields.jevModel.value.trim() }
    : vertexSelected() ? { vertexProject: project.value.trim(), model: fields.model.value.trim() }
    : { chatUrl: fields.chatUrl.value.trim(), model: fields.model.value.trim(), ...(current.vertexProject && { vertexProject: "" }) };
  const key = (kind === "jev" ? fields.jevApiKey : fields.apiKey).value.trim();
  if (key && (kind === "jev" || !vertexSelected())) body[kind === "jev" ? "jevApiKey" : "apiKey"] = key;
  else if (kind === "jev" && clearJev) body.clear = ["jevApiKey"];
  const request = { kind, sequence: ++modelTestSequence, controller: new AbortController() };
  modelTest = request; updateControls(); showTestResult("正在测试连接…", "testing", kind);
  try {
    const response = await fetch(`/api/settings/test-${kind}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: request.controller.signal });
    const result = await response.json();
    if (request.sequence !== modelTestSequence || request.controller.signal.aborted) return;
    if (!response.ok) { showTestResult(`测试失败：${result.error || "服务暂时无法完成测试，请重试。"}`, "error", kind); return; }
    if (result.ok !== true || typeof result.model !== "string" || !Number.isFinite(result.latencyMs) || result.latencyMs < 0) {
      showTestResult("测试失败：测试结果不完整，请重试。", "error", kind); return;
    }
    showTestResult(`连接成功 · ${result.model} · ${Math.round(result.latencyMs)} ms`, "success", kind);
  } catch {
    if (request.sequence === modelTestSequence && !request.controller.signal.aborted)
      showTestResult("测试失败：无法连接本地服务，请确认 NEUMA 正在运行。", "error", kind);
  } finally {
    if (modelTest === request) { modelTest = null; updateControls(); }
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saving || modelTest) return;
  const body: Record<string, string | string[]> = {};
  for (const [key, el] of Object.entries(fields)) {
    if (vertexSelected() && (key === "apiKey" || key === "chatUrl")) continue;
    const value = el.value.trim();
    if (key === "apiKey" || key === "jevApiKey") { if (value) body[key] = value; }
    else if (value !== (current?.[key as "chatUrl" | "model" | "jevModel"] ?? "")) body[key] = value;
  }
  if (vertexSelected() && project.value.trim() !== current?.vertexProject) {
    body.vertexProject = project.value.trim(); body.model = fields.model.value.trim();
  } else if (!vertexSelected() && current?.vertexProject) {
    body.vertexProject = ""; body.chatUrl = fields.chatUrl.value.trim();
  }
  if (clearJev && !body.jevApiKey) body.clear = ["jevApiKey"];
  if (!Object.keys(body).length) { byId("settings-note").textContent = "没有需要保存的修改。"; return; }
  loadSequence++; loading = null;
  saving = true; updateControls(); showError();
  try {
    const response = await fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "保存失败，请重试");
    fill(result);
    showTestResult(); showTestResult("", "", "jev");
    byId("settings-note").textContent = `已保存（${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}），下一轮对话起生效。`;
    document.dispatchEvent(new CustomEvent("neuma:settings-changed"));
  } catch (caught) { showError(errorInfo(caught).message); }
  finally { saving = false; updateControls(); }
});

byId("settings-model-test").addEventListener("click", () => { void testConnection(); });
provider.addEventListener("input", () => {
  if (vertexSelected()) { customModel = fields.model.value; fields.model.value = vertexModel; }
  else { vertexModel = fields.model.value; fields.model.value = customModel; }
  editedFields.add("provider"); editedFields.add("model");
  invalidateTest("model"); updateControls();
  (vertexSelected() ? project : fields.chatUrl).focus();
});
project.addEventListener("input", () => { editedFields.add("vertexProject"); invalidateTest("model"); });
byId("settings-model-test-cancel").addEventListener("click", () => cancelModelTest("测试已取消。", "model"));
byId("settings-jev-test").addEventListener("click", () => { void testConnection("jev"); });
byId("settings-jev-test-cancel").addEventListener("click", () => cancelModelTest("测试已取消。", "jev"));

for (const toggle of form.querySelectorAll<HTMLElement>("[data-reveal]")) {
  toggle.addEventListener("click", () => {
    const target = byId(toggle.dataset.reveal as "settings-api-key" | "settings-jev-key");
    target.type = target.type === "password" ? "text" : "password";
    toggle.textContent = target.type === "password" ? "显示" : "隐藏";
  });
}
byId("settings-use-mimo").addEventListener("click", () => {
  fields.chatUrl.value = MIMO_URL; editedFields.add("chatUrl"); invalidateTest("model"); fields.chatUrl.focus();
});
byId("settings-clear-jev").addEventListener("click", () => {
  clearJev = !clearJev;
  invalidateTest("jev");
  editedFields.add("jevApiKey");
  fields.jevApiKey.value = "";
  byId("settings-clear-jev").textContent = clearJev ? "撤销清除" : "清除此 Key";
  byId("settings-jev-key-help").textContent = clearJev ? "保存后将清除 Jev Key 并停用 Jev。" : keyHelp(current?.jevApiKey, true);
});
document.addEventListener("neuma:route", (event) => {
  if (event.detail.page !== "settings") cancelModelTest("");
  else if (!saving && !modelTest && !editedFields.size) void load();
});
void load();
