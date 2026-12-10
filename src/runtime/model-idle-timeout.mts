import { isInteger, objectFields } from "./type-boundary.mjs";
import type { IdleTimeoutDiagnostic, ModelConfig } from "../contracts/model.mjs";
import type { ProviderDiagnostic } from "../contracts/requirements.mjs";
export type { IdleTimeoutDiagnostic };
export interface ModelResponseTransport {
  ok: boolean; status?: number | undefined; statusText?: string | undefined; headers?: Headers | undefined;
  body?: { getReader?(): ReadableStreamDefaultReader<Uint8Array>; cancel(reason?: unknown): Promise<unknown> } | null | undefined;
  text?(): Promise<string>;
}
export type FetchPort<R = Response> = (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<R>;
/** A scoped Node transport owns outbound model routing and upstream authorization. */
export interface TransportModelConfig extends ModelConfig { modelFetch?: FetchPort }
export type ModelRequestAuthorization = (input: Parameters<FetchPort>[0], init: RequestInit) => Promise<RequestInit>;
export interface ModelIdleTimeoutOptions {
  idleTimeoutMs: number;
  authorize?: ModelRequestAuthorization | undefined;
  onDiagnostic?: (diagnostic: IdleTimeoutDiagnostic) => unknown | Promise<unknown>;
}
const nativeResponse = (value: unknown): boolean => value instanceof Response;
export const DEFAULT_MODEL_IDLE_TIMEOUT_MS = 300_000;
export const MODEL_IDLE_TIMEOUT_CODE = "NEUMA_MODEL_IDLE_TIMEOUT";

export function isModelTransportPhase(value: unknown): value is IdleTimeoutDiagnostic["phase"] {
  return value === "auth" || value === "headers" || value === "body";
}

export function modelIdleTimeoutMessage(phase?: unknown) {
  return phase === "auth" ? "等待 Google Cloud 本机凭据超时，模型请求尚未发出" : "模型连续未返回响应数据，已停止等待；已有进度保留";
}

export function safeModelTransport(input: unknown) {
  const source = objectFields(input);
  const modelTransport: Partial<IdleTimeoutDiagnostic> = {};
  if (isModelTransportPhase(source.phase)) modelTransport.phase = source.phase;
  for (const key of ["idleTimeoutMs", "elapsedMs", "firstResponseMs", "lastDataMs", "chunkCount", "receivedBytes"] as const) {
    const entry = source[key];
    if (isInteger(entry) && entry >= (key === "idleTimeoutMs" ? 1 : 0)) modelTransport[key] = entry;
    else if (entry === null && (key === "firstResponseMs" || key === "lastDataMs")) modelTransport[key] = null;
  }
  return Object.keys(modelTransport).length ? modelTransport : undefined;
}

export function modelIdleTimeoutFailure(source: ProviderDiagnostic | undefined) {
  if (source?.stage !== "llm" || source.reason !== "api_idle_timeout") return;
  const modelTransport = safeModelTransport(source);
  return { reason: source.reason, message: modelIdleTimeoutMessage(modelTransport?.phase),
    ...(modelTransport && { modelTransport }) };
}

export function modelIdleTimeoutMs(config: ModelConfig = {}) {
  const value = config.llmIdleTimeoutMs ?? config.llmTimeoutMs ?? DEFAULT_MODEL_IDLE_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    throw new TypeError("模型无响应等待时间必须为正整数毫秒");
  return value;
}

/** Watch transport inactivity, never the total duration or model response contents. */
export function withModelIdleTimeout<R extends ModelResponseTransport>(fetchImpl: FetchPort<R>, { idleTimeoutMs = DEFAULT_MODEL_IDLE_TIMEOUT_MS, authorize, onDiagnostic }: Partial<ModelIdleTimeoutOptions> = {}): FetchPort<R | Response> {
  modelIdleTimeoutMs({ llmIdleTimeoutMs: idleTimeoutMs });
  return async (input, init = {}) => {
    const external = init.signal ?? objectFields(input).signal as AbortSignal | null | undefined;
    external?.throwIfAborted();
    const controller = new AbortController(), started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined, unreadErrorResponse: ModelResponseTransport | undefined, streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let finished = false, firstResponseMs: number | null = null, lastDataMs: number | null = null;
    let phase: IdleTimeoutDiagnostic["phase"] = authorize ? "auth" : "headers";
    let chunkCount = 0, receivedBytes = 0;
    const cleanup = () => { clearTimeout(timer); external?.removeEventListener("abort", cancelled); };
    const finish = () => { finished = true; cleanup(); };
    const stop = (reason: unknown) => {
      if (finished) return;
      finish(); controller.abort(reason);
      try { streamController?.error(reason); } catch { /* The consumer may have already cancelled. */ }
      try { void (reader ? reader.cancel(reason) : unreadErrorResponse?.body?.cancel(reason))?.catch(() => {}); }
      catch { /* Cleanup must not delay cancellation. */ }
    };
    const cancelled = () => stop(external?.reason);
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const diagnostic: IdleTimeoutDiagnostic = { phase, idleTimeoutMs,
          elapsedMs: Math.round(performance.now() - started), firstResponseMs, lastDataMs, chunkCount, receivedBytes };
        const message = phase === "auth" ? modelIdleTimeoutMessage(phase) : `连续 ${idleTimeoutMs} 毫秒未收到模型响应数据`;
        const error = Object.assign(new Error(`${MODEL_IDLE_TIMEOUT_CODE}: ${message}`), {
          name: "TimeoutError", code: MODEL_IDLE_TIMEOUT_CODE, reason: "idle_timeout", idleTimeoutMs, diagnostic,
        });
        try { void Promise.resolve(onDiagnostic?.(diagnostic)).catch(() => {}); } catch { /* Diagnostics do not control the request. */ }
        stop(error);
      }, idleTimeoutMs);
    };
    const wait = async <T,>(operation: () => T | PromiseLike<T>): Promise<T> => {
      controller.signal.throwIfAborted();
      let abort = () => {};
      try {
        return await Promise.race([Promise.resolve().then(() => {
          controller.signal.throwIfAborted(); return operation();
        }), new Promise<never>((_, reject) => {
          abort = () => reject(controller.signal.reason);
          controller.signal.addEventListener("abort", abort, { once: true });
          if (controller.signal.aborted) abort();
        })]);
      } finally { controller.signal.removeEventListener("abort", abort); }
    };
    external?.addEventListener("abort", cancelled, { once: true });
    reset();
    try {
      let options: RequestInit = { ...init, signal: controller.signal };
      if (authorize) {
        options = await wait(() => authorize(input, options));
        controller.signal.throwIfAborted();
        phase = "headers";
        reset();
      }
      const response = await wait(() => fetchImpl(input, options));
      controller.signal.throwIfAborted();
      firstResponseMs = Math.round(performance.now() - started);
      phase = "body";
      reset();
      const lazyErrorBody = response.ok === false;
      if (lazyErrorBody && (typeof response.text !== "function" || response.body === null)) { finish(); return response; }
      if (lazyErrorBody) {
        // Error consumers may discard the body without reading it. Only start body waiting on demand.
        clearTimeout(timer); unreadErrorResponse = response;
      } else if (!response.body?.getReader) {
        // Some injected transports provide only text(); real Fetch responses use the stream below.
        if (!response.body && !nativeResponse(response) && typeof response.text === "function") {
          return new Proxy(response, { get(target, key) {
            if (key === "text") return async () => {
              try { return await wait(() => target.text!()); } finally { finish(); }
            };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          } });
        }
        finish(); return response;
      }
      if (!lazyErrorBody) reader = response.body!.getReader!();
      const body = new ReadableStream<Uint8Array>({
        start(value) { streamController = value; },
        async pull(value) {
          try {
            if (!reader) { reader = response.body!.getReader!(); reset(); }
            const next = await wait(() => reader!.read());
            if (next.done) { finish(); value.close(); return; }
            if (next.value.byteLength > 0) {
              chunkCount++; receivedBytes += next.value.byteLength;
              lastDataMs = Math.round(performance.now() - started); reset();
            }
            value.enqueue(next.value);
          } catch (error) { stop(error); }
        },
        cancel(reason) { stop(reason); },
      }, { highWaterMark: 0 });
      return new Response(body, { status: response.status!, statusText: response.statusText!, headers: response.headers! });
    } catch (error) {
      stop(error); throw error;
    }
  };
}
