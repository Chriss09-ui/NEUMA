import undici from "undici";
import { ProviderError } from "../requirements/core.mjs";
import { modelIdleTimeoutMessage, modelIdleTimeoutMs, withModelIdleTimeout } from "./model-idle-timeout.mjs";
import type { FetchPort, TransportModelConfig } from "./model-idle-timeout.mjs";
import { boundModelResponse } from "./model-stream-bounds.mjs";
import { vertexRequestAuthorization } from "./vertex.mjs";

/** A session owns its proxy connections. The idle timer covers credentials, headers and each body read. */
export function createModelTransport(config: TransportModelConfig, halt: (error: Error) => void) {
  const idleTimeoutMs = modelIdleTimeoutMs(config);
  const proxy = config.modelFetch ? undefined : new undici.EnvHttpProxyAgent({
    headersTimeout: 0, bodyTimeout: 0, allowH2: false, proxyTunnel: true,
  });
  const send: FetchPort = config.modelFetch ?? (async (input, init) => {
    // The driver and Node expose different Fetch declarations. Only a URL and JSON body cross this boundary.
    const response = await undici.fetch(String(input), { ...init, dispatcher: proxy } as undici.RequestInit);
    return response as unknown as Response;
  });
  const timed = withModelIdleTimeout(send, { idleTimeoutMs,
    authorize: config.modelFetch ? undefined : vertexRequestAuthorization(config),
    onDiagnostic: diagnostic => halt(new ProviderError(modelIdleTimeoutMessage(diagnostic.phase), {
      stage: "llm", reason: "api_idle_timeout", ...diagnostic,
    })),
  });
  const fetch: FetchPort = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (config.modelAuthType === "none") headers.delete("authorization");
    const response = await timed(input, { ...init, headers, redirect: "error" });
    return response instanceof Response ? boundModelResponse(response) : response;
  };
  return { fetch, close: () => proxy?.destroy() };
}
