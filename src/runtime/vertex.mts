import { GoogleAuth } from "google-auth-library";
import { InputError } from "../requirements/core.mjs";
import type { ModelConfig } from "../contracts/model.mjs";
import type { ModelRequestAuthorization } from "./model-idle-timeout.mjs";
import { objectFields } from "./type-boundary.mjs";

const prefix = "https://aiplatform.googleapis.com/v1/projects/";
const suffix = "/locations/global/endpoints/openapi/chat/completions";
const projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
export const VERTEX_HYDROGEN_MODEL = "google/gemini-4-hydrogen";
export const VERTEX_HYDROGEN_THINKING_LEVELS = {
  off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh",
} as const;
const hydrogenEfforts = new Set<string>(Object.values(VERTEX_HYDROGEN_THINKING_LEVELS));

export function vertexChatUrl(project: unknown): string {
  if (typeof project !== "string" || !projectId.test(project.trim())) {
    throw new InputError("请填写 Google Cloud 项目 ID（6 到 30 位小写字母、数字或连字符）");
  }
  return prefix + project.trim() + suffix;
}

export function vertexProjectAt(url: unknown): string {
  if (typeof url !== "string" || !url.startsWith(prefix) || !url.endsWith(suffix)) return "";
  const project = url.slice(prefix.length, -suffix.length);
  return projectId.test(project) ? project : "";
}

export class VertexLoginError extends Error {
  constructor() { super("无法取得 Google Cloud 本机凭据，请运行 gcloud auth application-default login 后重试"); }
}

export function vertexRequestAuthorization(config: ModelConfig): ModelRequestAuthorization | undefined {
  if (config.modelAuthType !== "vertex-adc") return;
  const endpoint = config.chatUrl, project = vertexProjectAt(endpoint);
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!project || url !== endpoint) throw new InputError("Google 本机凭据仅用于所选项目的 Vertex 官方模型接口");
    init.signal?.throwIfAborted();
    let token: string | null | undefined;
    try { token = await auth.getAccessToken(); } catch { throw new VertexLoginError(); }
    // GoogleAuth does not accept a signal. Discard credentials that arrive after the caller stopped waiting.
    init.signal?.throwIfAborted();
    if (!token) throw new VertexLoginError();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("authorization", "Bearer " + token);
    headers.set("x-goog-user-project", project);
    let body = init.body;
    if (config.model === VERTEX_HYDROGEN_MODEL && typeof body === "string") {
      const completion = objectFields(JSON.parse(body));
      if (!hydrogenEfforts.has(String(completion.reasoning_effort))) {
        completion.reasoning_effort = VERTEX_HYDROGEN_THINKING_LEVELS.off;
        body = JSON.stringify(completion);
      }
    }
    return { ...init, headers, ...(body !== undefined && { body }), redirect: "error" };
  };
}

// Session history preserves opaque reasoning_details across tools and session restores. Vertex expects
// the same signature on its original tool call (or message) in the next request.
export function vertexReplayHooks(config: ModelConfig) {
  const format = "vertex:" + vertexProjectAt(config.chatUrl) + "/" + config.model;
  const ids = new Map<number, string>();
  return {
    onProviderStreamEvent(chunk: unknown) {
      const choices = objectFields(chunk).choices;
      if (!Array.isArray(choices)) return;
      const delta = objectFields(objectFields(choices[0]).delta);
      const details: { type: string; format: string; data: string; index?: number; id?: string }[] = [];
      const signatureOf = (part: unknown) => objectFields(objectFields(objectFields(part).extra_content).google).thought_signature;
      const messageSignature = signatureOf(delta);
      if (typeof messageSignature === "string") details.push({ type: "reasoning.encrypted", format, data: messageSignature });
      if (Array.isArray(delta.tool_calls)) for (const [position, item] of delta.tool_calls.entries()) {
        const call = objectFields(item), signature = signatureOf(call);
        const index = typeof call.index === "number" ? call.index : position;
        if (typeof call.id === "string" && call.id) ids.set(index, call.id);
        const id = ids.get(index);
        if (typeof signature === "string") details.push({ type: "reasoning.encrypted", format, data: signature, index, ...(id && { id }) });
      }
      if (details.length) delta.reasoning_details = details;
    },
    onPayload(raw: unknown) {
      const payload = objectFields(raw);
      if (Array.isArray(payload.messages)) for (const item of payload.messages) {
        const message = objectFields(item);
        if (!Array.isArray(message.reasoning_details)) continue;
        for (const entry of message.reasoning_details) {
          const detail = objectFields(entry);
          if (detail.format !== format || typeof detail.data !== "string") continue;
          const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
          const target = typeof detail.index !== "number" ? message
            : calls.find((call) => detail.id && objectFields(call).id === detail.id) ?? calls[detail.index];
          if (target) objectFields(target).extra_content = { google: { thought_signature: detail.data } };
        }
        delete message.reasoning_details;
      }
      return raw;
    },
  };
}
