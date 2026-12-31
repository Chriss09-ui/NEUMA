import { objectFields } from "./runtime/type-boundary.mjs";
import type { ModelConfig } from "./contracts/model.mjs";
export interface SettingsConfig extends ModelConfig { jevApiKey?: string; jevModel?: string; jevConfigured?: boolean }
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { InputError } from "./requirements/core.mjs";
import { checkedModelProfile, resolvedModelProfile, modelProfileHash, OPENAI_TERRA } from "./runtime/model-profile.mjs";
import { VERTEX_HYDROGEN_MODEL, vertexChatUrl, vertexProjectAt } from "./runtime/vertex.mjs";

const FIELDS = {
  chatUrl: "NEUMA_LLM_CHAT_URL",
  model: "NEUMA_LLM_MODEL",
  apiKey: "NEUMA_LLM_API_KEY",
  openaiApiKey: "OPENAI_API_KEY",
  jevApiKey: "TYPESAFE_API_KEY",
  jevModel: "TYPESAFE_MODEL",
};
const SECRET_FIELDS = new Set(["apiKey", "openaiApiKey", "jevApiKey"]);
const CLEARABLE = new Set([...SECRET_FIELDS, "modelProfile"]);
const fileWrites = new Map<string, Promise<void>>();

function secretHint(value: string | undefined) {
  if (!value) return { set: false, hint: "" };
  return { set: true, hint: value.length >= 12 ? value.slice(-4) : "" };
}

export function settingsView(config: SettingsConfig) {
  const compatible = config.compatibleConnection;
  return {
    provider: config.modelAuthType === "openai" ? "openai" : config.modelAuthType === "vertex-adc" ? "vertex" : "api-key",
    openai: { model: OPENAI_TERRA.model, responsesUrl: OPENAI_TERRA.responsesUrl, apiKey: secretHint(config.openaiApiKey) },
    ...(compatible && { compatible: { chatUrl: compatible.chatUrl, model: compatible.model, apiKey: secretHint(compatible.apiKey),
      ...(compatible.modelAuthType === "vertex-adc" && { vertexProject: vertexProjectAt(compatible.chatUrl) }) } }),
    ...(config.modelAuthType === "vertex-adc" && { vertexProject: vertexProjectAt(config.chatUrl) }),
    chatUrl: config.chatUrl || "",
    model: config.model || "",
    jevModel: config.jevModel || "",
    apiKey: secretHint(config.apiKey),
    jevApiKey: secretHint(config.jevApiKey),
    llmConfigured: Boolean(config.llmConfigured),
    jevConfigured: Boolean(config.jevConfigured),
    modelProfile: config.modelProfile ?? null,
    effectiveModelProfile: resolvedModelProfile(config),
    modelProfileHash: modelProfileHash(resolvedModelProfile(config)),
  };
}

export function configEnv(config: SettingsConfig) {
  const openai = config.modelAuthType === "openai";
  const compatible = openai ? config.compatibleConnection : config;
  const preserved = config.modelAuthType === "vertex-adc" ? config.compatibleConnection : undefined;
  return {
    NEUMA_LLM_PROVIDER: openai ? "openai" : "",
    OPENAI_API_KEY: (openai ? config.apiKey : config.openaiApiKey) || "",
    NEUMA_LLM_AUTH_TYPE: compatible?.modelAuthType === "vertex-adc" ? "vertex-adc" : "",
    NEUMA_LLM_CHAT_URL: compatible?.chatUrl || "",
    NEUMA_LLM_MODEL: compatible?.model || "",
    NEUMA_LLM_API_KEY: compatible?.apiKey || "",
    NEUMA_LLM_COMPATIBLE_CHAT_URL: preserved?.chatUrl || "",
    NEUMA_LLM_COMPATIBLE_MODEL: preserved?.model || "",
    NEUMA_LLM_TIMEOUT_MS: config.llmTimeoutMs ? String(config.llmTimeoutMs) : "",
    NEUMA_LLM_MODEL_PROFILE: config.modelProfile ? JSON.stringify(checkedModelProfile(config.modelProfile)) : "",
    TYPESAFE_API_KEY: config.jevApiKey || "",
    TYPESAFE_MODEL: config.jevModel || "",
  };
}

function checkChatUrl(value: string) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search
      || !url.pathname.endsWith("/chat/completions")) throw new Error();
  } catch {
    throw new InputError("接口地址需要是以 /chat/completions 结尾的 http(s) 地址");
  }
}

// Values are written unquoted into .env, so anything that changes dotenv parsing is rejected.
export function settingsUpdates(body: Record<string, unknown>, current?: ModelConfig) {
  const updates: Record<string, string> = {};
  if (body.provider !== undefined) {
    if (body.provider !== "openai" && body.provider !== "api-key" && body.provider !== "vertex")
      throw new InputError("无法识别模型接入方式");
    updates.NEUMA_LLM_PROVIDER = body.provider === "openai" ? "openai" : "";
    if (body.provider === "api-key") {
      if (body.vertexProject) throw new InputError("兼容接口配置使用模型地址和 API Key");
      updates.NEUMA_LLM_AUTH_TYPE = "";
    }
    if (body.provider === "vertex" && !body.vertexProject) throw new InputError("请填写 Google Cloud 项目 ID");
  }
  const openai = body.provider === "openai" || (body.provider === undefined && current?.modelAuthType === "openai");
  if (openai) {
    if (["chatUrl", "model", "apiKey", "vertexProject"].some(field => body[field] !== undefined)
      || Array.isArray(body.clear) && body.clear.includes("apiKey"))
      throw new InputError("OpenAI 预设使用固定接口、型号和独立的 OpenAI API Key");
  } else if (body.openaiApiKey !== undefined) throw new InputError("填写 OpenAI API Key 时请先选择 OpenAI");
  if (body.provider === "openai" && current?.modelAuthType === "vertex-adc" && current.compatibleConnection) {
    updates.NEUMA_LLM_CHAT_URL = current.compatibleConnection.chatUrl;
    updates.NEUMA_LLM_MODEL = current.compatibleConnection.model;
    updates.NEUMA_LLM_COMPATIBLE_CHAT_URL = "";
    updates.NEUMA_LLM_COMPATIBLE_MODEL = "";
  }
  if (body.vertexProject !== undefined) {
    if (body.vertexProject === "" && typeof body.chatUrl === "string") {
      updates.NEUMA_LLM_AUTH_TYPE = "";
      updates.NEUMA_LLM_COMPATIBLE_CHAT_URL = "";
      updates.NEUMA_LLM_COMPATIBLE_MODEL = "";
      if (body.model === undefined && current?.compatibleConnection) updates.NEUMA_LLM_MODEL = current.compatibleConnection.model;
    } else {
      if (body.chatUrl !== undefined || body.apiKey !== undefined)
        throw new InputError("Vertex 使用项目 ID 和 Google 本机登录，请勿同时提供接口地址或 API Key");
      if (current && current.modelAuthType !== "vertex-adc") {
        const previous = current.modelAuthType === "openai" ? current.compatibleConnection : current;
        if (previous?.chatUrl && previous.model) {
          updates.NEUMA_LLM_COMPATIBLE_CHAT_URL = previous.chatUrl;
          updates.NEUMA_LLM_COMPATIBLE_MODEL = previous.model;
        }
      }
      updates.NEUMA_LLM_CHAT_URL = vertexChatUrl(body.vertexProject);
      updates.NEUMA_LLM_MODEL = VERTEX_HYDROGEN_MODEL;
      updates.NEUMA_LLM_AUTH_TYPE = "vertex-adc";
    }
  }
  if (body.modelProfile !== undefined) updates.NEUMA_LLM_MODEL_PROFILE = body.modelProfile === null ? "" : JSON.stringify(checkedModelProfile(body.modelProfile));
  for (const [field, name] of Object.entries(FIELDS)) {
    if (body[field] === undefined || body[field] === null) continue;
    if (typeof body[field] !== "string") throw new InputError("配置项必须是文字");
    const value = (body[field] as string).trim();
    if (SECRET_FIELDS.has(field) && !value) continue;
    if (value.length > 500 || /[\s"'`#\\]/.test(value)) throw new InputError("配置项包含不支持的字符或过长");
    if (field === "chatUrl") checkChatUrl(value);
    if ((field === "model" || field === "jevModel") && value && !/^[\w.:/@-]{1,200}$/.test(value)) {
      throw new InputError("模型名只能包含字母、数字和 . : / @ - _");
    }
    if (field === "model" && !value) throw new InputError("请填写模型名");
    updates[name] = value;
  }
  if (body.clear !== undefined) {
    if (!Array.isArray(body.clear) || body.clear.some((item) => !CLEARABLE.has(item))) {
      throw new InputError("无法识别要清除的配置项");
    }
    for (const field of body.clear) updates[field === "modelProfile" ? "NEUMA_LLM_MODEL_PROFILE" : FIELDS[field as keyof typeof FIELDS]] = "";
  }
  if (!Object.keys(updates).length) throw new InputError("没有需要保存的修改");
  return updates;
}

function* envEntries(content: string) {
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf("\n", start);
    let end = newline < 0 ? content.length : newline + 1;
    const line = content.slice(start, end), name = Object.keys(parseEnv(line))[0];
    let comment = "";
    if (name !== undefined) {
      let valueStart = start + line.indexOf("=") + 1;
      while ([" ", "\t", "\r"].includes(content[valueStart]!)) valueStart++;
      let commentStart = valueStart;
      if (["\"", "'", "`"].includes(content[valueStart]!)) {
        const closing = content.indexOf(content[valueStart]!, valueStart + 1);
        // Native dotenv treats an unclosed quote as a single-line literal value.
        if (closing >= 0) {
          const followingNewline = content.indexOf("\n", closing + 1);
          end = followingNewline < 0 ? content.length : followingNewline + 1;
          commentStart = closing + 1;
        }
      }
      const marker = content.indexOf("#", commentStart);
      if (marker >= 0 && marker < end) {
        let suffix = marker;
        while (suffix > commentStart && [" ", "\t"].includes(content[suffix - 1]!)) suffix--;
        comment = content.slice(suffix, end);
      }
    }
    const raw = content.slice(start, end), ending = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
    yield { name, raw, comment, suffix: comment || ending };
    start = end;
  }
}

async function replaceEnvFile(path: string, updates: Record<string, string>) {
  let content = "";
  try { content = await readFile(path, "utf8"); }
  catch (error) { if (objectFields(error).code !== "ENOENT") throw error; }
  const pending = new Map(Object.entries(updates));
  const next = [];
  for (const { name, raw, comment, suffix } of envEntries(content)) {
    if (name === undefined || !Object.hasOwn(updates, name)) next.push(raw);
    else if (pending.has(name)) {
      next.push(`${name}=${pending.get(name)}${suffix}`);
      pending.delete(name);
    } else if (comment) next.push(comment);
  }
  let updated = next.join("");
  for (const [name, value] of pending) {
    if (updated && !updated.endsWith("\n")) updated += "\n";
    updated += `${name}=${value}\n`;
  }
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temp, updated, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function writeEnvFile(path: string, updates: Record<string, string>) {
  const file = resolve(path), values = { ...updates };
  const result = (fileWrites.get(file) ?? Promise.resolve()).then(() => replaceEnvFile(file, values));
  const queued = result.catch(() => {});
  fileWrites.set(file, queued);
  try { await result; }
  finally { if (fileWrites.get(file) === queued) fileWrites.delete(file); }
}
