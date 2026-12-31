import { errorInfo } from "./ui-types.js";
import { createSelectMenu } from "./select-menu.js";
type ModelKind = "model" | "jev";
type Provider = "api-key" | "openai" | "vertex";
interface SecretView { set: boolean; hint?: string | undefined }
interface ConnectionView { chatUrl: string; model: string; apiKey: SecretView; vertexProject?: string }
interface SettingsView extends ConnectionView { provider: Provider; compatible?: ConnectionView;
  openai: { model: string; responsesUrl: string; apiKey: SecretView }; jevModel: string; jevApiKey: SecretView; llmConfigured: boolean; jevConfigured: boolean }
import { pageElement, type PageElements } from "./page-elements.js";
const byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const MIMO_URL = "https://api.xiaomimimo.com/v1/chat/completions";
const form = byId("settings-form");
const provider = byId("settings-provider"), project = byId("settings-vertex-project");
const providerMenu = createSelectMenu({ select: provider, trigger: byId("settings-provider-trigger"),
  menu: byId("settings-provider-menu"), value: byId("settings-provider-value") });
const vertexSelected = () => provider.value === "vertex";
let displayedProvider: Provider = "api-key";
const drafts = new Map<Provider, { chatUrl: string; model: string; apiKey: string; vertexProject: string }>();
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

function connectionFor(settings: SettingsView, kind: Provider): ConnectionView {
  if (kind === "openai") return { chatUrl: settings.openai.responsesUrl, model: settings.openai.model, apiKey: settings.openai.apiKey };
  const compatible = settings.compatible ?? settings;
  if (kind === "vertex") return { ...compatible, chatUrl: "", model: compatible.vertexProject ? compatible.model : "google/gemini-4-hydrogen" };
  return compatible.vertexProject ? { chatUrl: "", model: "", apiKey: compatible.apiKey } : compatible;
}

function fillConnection(settings: SettingsView, preserveEdits = false) {
  const saved = connectionFor(settings, displayedProvider);
  const draft = drafts.get(displayedProvider) ?? { chatUrl: saved.chatUrl, model: saved.model, apiKey: "", vertexProject: saved.vertexProject ?? "" };
  for (const key of ["chatUrl", "model", "apiKey"] as const) {
    if (!preserveEdits || !editedFields.has(key)) fields[key].value = draft[key];
  }
  if (!preserveEdits || !editedFields.has("vertexProject")) project.value = draft.vertexProject;
  fields.apiKey.placeholder = saved.apiKey.set ? "••••••••••••" : displayedProvider === "openai" ? "粘贴 OpenAI API Key" : "粘贴 API Key";
  byId("settings-api-key-help").textContent = displayedProvider === "openai" && !saved.apiKey.set
    ? "可在此填写，或在启动 NEUMA 的环境中设置 OPENAI_API_KEY。" : keyHelp(saved.apiKey, false);
  const configured = displayedProvider === settings.provider ? settings.llmConfigured
    : displayedProvider === "vertex" ? Boolean(saved.vertexProject) : Boolean(saved.chatUrl && saved.model && saved.apiKey.set);
  setStatus("settings-llm-status", configured, false);
}

function fill(settings: SettingsView, preserveEdits = false) {
  current = settings;
  if (!preserveEdits) { editedFields.clear(); drafts.clear(); clearJev = false; }
  if (!editedFields.has("provider")) {
    displayedProvider = settings.provider ?? (settings.vertexProject ? "vertex" : "api-key");
    provider.value = displayedProvider;
  }
  fillConnection(settings, preserveEdits);
  if (!editedFields.has("jevModel")) fields.jevModel.value = settings.jevModel;
  if (!editedFields.has("jevApiKey")) fields.jevApiKey.value = "";
  fields.jevApiKey.placeholder = settings.jevApiKey.set ? "••••••••••••" : "粘贴 TypeSafe API Key";
  byId("settings-jev-key-help").textContent = clearJev ? "保存后将清除 Jev Key 并停用 Jev。" : keyHelp(settings.jevApiKey, true);
  byId("settings-clear-jev").hidden = !settings.jevApiKey.set;
  byId("settings-clear-jev").textContent = clearJev ? "撤销清除" : "清除此 Key";
  setStatus("settings-jev-status", settings.jevConfigured, true);
  providerMenu.refresh();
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
  const vertex = vertexSelected(), openai = displayedProvider === "openai";
  provider.disabled = saving || !!modelTest || !current;
  byId("settings-vertex-field").hidden = !vertex;
  byId("settings-url-field").hidden = byId("settings-key-field").hidden = vertex;
  fields.chatUrl.required = !vertex; project.required = vertex;
  fields.chatUrl.readOnly = fields.model.readOnly = openai;
  byId("settings-use-mimo").hidden = openai;
  byId("settings-url-description").textContent = openai ? "Agent 通过此接口调用工具。" : "以 /chat/completions 结尾。";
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
  providerMenu.refresh();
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

function modelSettings(testing: boolean): Record<string, string> {
  const body: Record<string, string> = {};
  const key = fields.apiKey.value.trim(), model = fields.model.value.trim(), url = fields.chatUrl.value.trim();
  if (displayedProvider === "openai") {
    if (testing || key || current?.provider !== "openai") body.provider = "openai";
    if (key) body.openaiApiKey = key;
    return body;
  }
  const compatible = current?.compatible ?? current;
  const leavingOpenAI = current?.provider === "openai";
  const leavingVertex = current?.provider === "vertex";
  if (leavingOpenAI) body.provider = displayedProvider;
  if (vertexSelected()) {
    if (testing || leavingOpenAI || leavingVertex || project.value.trim() !== compatible?.vertexProject) body.vertexProject = project.value.trim();
  } else {
    if (testing || leavingVertex || compatible?.vertexProject || url !== (compatible?.chatUrl ?? "")) body.chatUrl = url;
    if (leavingVertex || compatible?.vertexProject) body.vertexProject = "";
    if (key) body.apiKey = key;
  }
  if (testing || body.vertexProject !== undefined || model !== (compatible?.model ?? "")) body.model = model;
  return body;
}

async function testConnection(kind: ModelKind = "model") {
  if (saving || modelTest || loading || !current) return;
  const body: Record<string, string | string[]> = kind === "jev" ? { jevModel: fields.jevModel.value.trim() } : modelSettings(true);
  if (kind === "jev" && fields.jevApiKey.value.trim()) body.jevApiKey = fields.jevApiKey.value.trim();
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
  const body: Record<string, string | string[]> = modelSettings(false);
  if (fields.jevApiKey.value.trim()) body.jevApiKey = fields.jevApiKey.value.trim();
  if (fields.jevModel.value.trim() !== (current?.jevModel ?? "")) body.jevModel = fields.jevModel.value.trim();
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
  if (!current || provider.value === displayedProvider) return;
  drafts.set(displayedProvider, { chatUrl: fields.chatUrl.value, model: fields.model.value, apiKey: fields.apiKey.value, vertexProject: project.value });
  displayedProvider = provider.value as Provider;
  fillConnection(current);
  editedFields.add("provider");
  invalidateTest("model"); updateControls();
  (vertexSelected() ? project : displayedProvider === "openai" ? fields.apiKey : fields.chatUrl).focus();
});
provider.addEventListener("change", () => provider.dispatchEvent(new Event("input")));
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
