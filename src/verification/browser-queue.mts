import type { Page } from "playwright-core";
import type { BrowserHost } from "./activation-browser-host.mjs";

interface Waiter { priority: boolean; grant(): void }
const waiting: Waiter[] = [];
let active = false;

function dispatch() {
  if (active || !waiting.length) return;
  active = true;
  const index = waiting.findIndex(row => row.priority);
  waiting.splice(Math.max(index, 0), 1)[0]!.grant();
}

/** Hold the slot until the host, driver and temporary storage have actually closed. */
export async function withBrowserSlot<T>(phase: "activation" | "preview", signal: AbortSignal, visit: () => Promise<T>) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const waiter = { priority: phase === "activation", grant() {
      signal.removeEventListener("abort", abort);
      resolve();
    } };
    function abort() {
      const index = waiting.indexOf(waiter);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    waiting.push(waiter);
    dispatch();
  });
  try { signal.throwIfAborted(); return await visit(); }
  finally { active = false; dispatch(); }
}

export async function isolateBrowserPage(page: Page, host: BrowserHost) {
  page.setDefaultTimeout(5500);
  const origins = new Set([new URL(host.url).origin, new URL(host.frameUrl).origin]);
  const context = page.context();
  let main = false, frame = false;
  context.on("page", popup => { if (popup !== page) void popup.close().catch(() => {}); });
  page.on("download", download => { void download.cancel().catch(() => {}); });
  await context.routeWebSocket(/.*/, socket => socket.close());
  await context.route(/.*/, route => {
    const request = route.request(), url = request.url();
    if (!origins.has(new URL(url).origin)) return route.abort("blockedbyclient");
    if (request.isNavigationRequest()) {
      if (url === host.url && !main) main = true;
      else if (url === host.frameUrl && main && !frame) frame = true;
      else return route.abort("blockedbyclient");
    }
    return route.continue();
  });
}
