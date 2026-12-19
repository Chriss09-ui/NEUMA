/// <reference lib="dom" />
import { createHash } from "node:crypto";
import type { Frame } from "playwright-core";
import { interaction } from "../applications/browser-check-contract.mjs";
import { capturePageFrame, privateRegions } from "./browser-visibility.mjs";
import type { BrowserCheck } from "../contracts/application.mjs";
import { safeDiagnosticText } from "../projects/project-diagnostics.mjs";
import { selectBrowser } from "./browser-discovery.mjs";
import { candidateChecks, checkError, inspectFrameChecks, mountCandidatePage, type CheckObserver } from "./browser-page-checks.mjs";
import { withCandidateBrowserHost, type PreviewBrowserRuntime } from "./activation-browser-host.mjs";
import { isolateBrowserPage, withBrowserSlot } from "./browser-queue.mjs";
import { runBrowserPage } from "./browser-page.mjs";

export const previewViewport = { width: 1440, height: 900 };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const previewText = (value: unknown, length = 240) => safeDiagnosticText(value)
  .replace(/(?:https?|file|wss?):\/\/\S+|\/(?:Users|private|home|tmp)\/\S+/gi, "[本机资源]")
  .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[已隐藏]").slice(0, length);
export interface Control { ref: string; selector: string; tag: string; name: string; value: string; width: number; height: number }
export interface Observation { state: string; revision: number; controls: Control[]; text: string }
export interface ProbeVisit extends CheckObserver {
  steps: BrowserCheck[];
  resume?: { at: number; state: string };
  mounted(info: { browser: string; instance: string; revision: number }): Promise<void>;
}
export interface PreviewResult {
  status: "passed" | "blocked" | "failed" | "stale";
  summary: string; failedStep?: number; observation?: Observation; images: Buffer[];
  tasks: { id: string; action: string; status: string; revision: number | null }[];
}

export async function observePreview(frame: Frame, version: string): Promise<Observation> {
  const revision = Number(await frame.page().locator("body").getAttribute("data-context-revision"));
  const view = await frame.evaluate(privateSelectors => {
    const controls = [];
    const ignored = privateSelectors + ",[hidden],[inert],[aria-hidden=true],script,style,textarea,template";
    const visibleText = (node: Element, limit: number) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let result = "";
      for (let item = walker.nextNode(); item && result.length < limit; item = walker.nextNode()) {
        const parent = item.parentElement;
        if (!parent || parent.closest(ignored) || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        result += " " + (item.textContent ?? "").slice(0, limit);
      }
      return result.trim().slice(0, limit);
    };
    for (const node of document.querySelectorAll("button,input,textarea,select,output,canvas,svg,[role=button],[role=slider],[id]")) {
      if (controls.length >= 50) break;
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height || node.matches("script,style,form,:disabled,input[type=password],input[type=file],input[type=hidden]")
        || node.closest(privateSelectors + ",[hidden],[inert],[aria-hidden=true]") || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const tag = node.localName;
      if (!/^[a-z][a-z0-9-]*$/.test(tag)) continue;
      let selector = "";
      if (/^[A-Za-z][\w-]{0,79}$/.test(node.id)) selector = "#" + node.id;
      else if (document.querySelectorAll(tag).length === 1) selector = tag;
      if (!selector || document.querySelectorAll(selector).length !== 1 || /password|secret|token|credential|api[_-]?key/i.test(node.id)) continue;
      const input = node instanceof HTMLInputElement;
      const value = input ? (["range", "number"].includes(node.type) ? node.value : "") :
        node instanceof HTMLSelectElement ? node.selectedOptions[0]?.closest(ignored) ? "" : node.selectedOptions[0]?.textContent ?? "" :
        node instanceof HTMLElement && node.childElementCount < 3 ? visibleText(node, 120) : "";
      const label = node.getAttribute("aria-label") || (input && node.labels?.[0] && visibleText(node.labels[0], 80)) || node.getAttribute("title") || node.id || tag;
      controls.push({ selector, tag: input ? tag + "/" + node.type : tag, name: label.slice(0, 80), value: value.trim().slice(0, 120),
        width: Math.round(box.width), height: Math.round(box.height) });
    }
    return { controls, text: visibleText(document.body, 1000) };
  }, privateRegions);
  const controls = view.controls.map((item, i) => ({ ...item, ref: "c" + (i + 1), name: previewText(item.name, 80), value: previewText(item.value, 120) }));
  const text = previewText(view.text, 520);
  return { state: digest([version, revision, controls, text]), revision, controls, text };
}

export function publicObservation(view: Observation) {
  return { ...view, controls: view.controls.map(({ selector, ...rest }) => rest), trust: "untrusted_page" };
}

export async function bindPreviewTargets(frame: Frame, steps: BrowserCheck[]) {
  const selectors = steps.map(step => interaction(step) && "selector" in step ? step.selector : "");
  const handle = await frame.evaluateHandle(values => values.map(selector => selector ? document.querySelector(selector) : null), selectors);
  return {
    dispose: () => handle.dispose(),
    current: (at: number) => {
      const selector = selectors[at];
      if (!selector) return true;
      return handle.evaluate((nodes, { at, selector, privacy }) => {
        const node = nodes[at];
        return !!node?.isConnected && document.querySelectorAll(selector).length === 1 && document.querySelector(selector) === node
          && !node.closest(privacy + ",[inert],[hidden],[aria-hidden=true]") && !node.matches(":disabled")
          && node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }, { at, selector, privacy: privateRegions });
    },
  };
}

/** A batch owns one clean isolated context. Replay only synthetic, local steps to resume a previous observation. */
export async function visitPreview(runtime: PreviewBrowserRuntime, visit: ProbeVisit): Promise<PreviewResult> {
  return withBrowserSlot("preview", runtime.signal, async () => {
    const { candidate, signal } = runtime;
    const browser = await selectBrowser({ signal });
    return withCandidateBrowserHost(runtime, async host => {
      let observation: Observation | undefined, stale = false;
      const images: Buffer[] = [], rows = candidateChecks(visit.steps);
      let writeFailure: unknown, closed = false;
      const persist = async (op: () => Promise<void>) => {
        if (closed) throw new Error("预览已结束");
        try { signal.throwIfAborted(); await op(); signal.throwIfAborted(); }
        catch (error) { writeFailure = error; throw error; }
      };
      const report = await runBrowserPage(host.url, { browser, viewport: previewViewport, isolated: true, signal,
        timeoutMs: Math.min(180_000, 22_000 + visit.steps.length * 6500), beforeNavigate: page => isolateBrowserPage(page, host) }, async page => {
        const frame = await mountCandidatePage(page, host, candidate.manifest.stateVersion, rows);
        const revision = Number(rows[0]!.observed!.contextRevision);
        await persist(() => visit.mounted({ browser: browser.engine + "/" + page.context().browser()!.version(), instance: host.instanceId, revision }));
        const before = await capturePageFrame(frame, 2500).catch(() => undefined);
        if (before) images.push(before);
        let targets: Awaited<ReturnType<typeof bindPreviewTargets>> | undefined;
        try {
          await inspectFrameChecks(frame, visit.steps, rows, {
            before: async index => {
              if (visit.resume?.at === index) {
                if ((await observePreview(frame, candidate.deliveryVersion)).state !== visit.resume.state) {
                  stale = true;
                  throw new Error("控件或页面修订已变化，请重新观察。");
                }
                targets = await bindPreviewTargets(frame, visit.steps.slice(index));
              }
              if (targets && !await targets.current(index - visit.resume!.at)) {
                stale = true;
                throw new Error("控件已经重绘或不可操作，请重新观察。");
              }
              if (frame.url() !== host.frameUrl || page.url() !== host.url) throw new Error("页面已离开本次试用范围");
              await persist(() => visit.before(index));
            },
            after: (index, row) => persist(() => visit.after(index, row)),
          });
        } finally {
          await targets?.dispose().catch(() => {});
          if (!writeFailure && !closed && !signal.aborted && frame.url() === host.frameUrl) {
            observation = await observePreview(frame, candidate.deliveryVersion);
            const after = await capturePageFrame(frame, 2500).catch(() => undefined);
            if (after && !before?.equals(after)) images.push(after);
          }
        }
      });
      closed = true;
      signal.throwIfAborted();
      if (writeFailure) throw writeFailure;
      const tasks = await host.tasks();
      const result = { images, tasks, ...(observation && { observation }) };
      if (stale) return { ...result, status: "stale", summary: "页面状态已改变，请重新观察并使用新控件编号。" };
      if (host.runtimeUnavailable) return { ...result, status: "blocked", summary: "隔离后台未能运行，请先恢复运行环境再继续。" };
      const failure = rows.findIndex(row => row.status === "failed");
      const detail = rows[failure]?.detail ?? report.pageErrors[0]?.message ?? report.consoleErrors[0]?.message
        ?? report.requestFailures[0]?.reason ?? (report.httpErrors[0] && "资源请求失败 " + report.httpErrors[0].status) ?? report.runError;
      if (failure >= 1 || report.pageErrors.length || report.consoleErrors.length || report.httpErrors.length || report.requestFailures.length)
        return { ...result, status: "failed", ...(failure >= 3 && failure < visit.steps.length + 3 && { failedStep: failure - 3 }),
          summary: previewText(detail ?? "页面实测未通过") };
      if (!report.ok || !observation || failure >= 0 || tasks.some(task => task.status !== "completed"))
        return { ...result, status: "blocked", summary: "页面或动作结果未确认，请核对环境后继续。" + previewText(checkError(detail ?? "")) };
      return { ...result, status: "passed", summary: visit.steps.length ? "本次后台页面检查通过，仍需正式验收。" : "已打开页面并读取可见控件。" };
    });
  });
}
