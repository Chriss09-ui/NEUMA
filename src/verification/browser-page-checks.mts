/// <reference lib="dom" />
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Frame, Locator, Page } from "playwright-core";
import type { AssistantCheck, AssistantTurn, BrowserAssertion, BrowserCheck } from "../contracts/application.mjs";
import { safeDiagnosticText } from "../projects/project-diagnostics.mjs";
import { ASSISTANT_TIMEOUT_MS, type CandidateRequestTrace, type runCandidateAssistant } from "./activation-assistant-turn.mjs";
import { assertRenderedVisibility, capturePageFrame, isRenderedElementVisible, isRenderedVisible, renderedText } from "./browser-visibility.mjs";
import { gesture, measure } from "./browser-gestures.mjs";
import { assistantTurns, interaction as isInteraction } from "../applications/browser-check-contract.mjs";
import type { BrowserHost } from "./activation-browser-host.mjs";

interface FrameBridge {
  state: { get(): Promise<{ stateVersion: number }> };
  actions: { run(id: string, input: unknown): Promise<{ taskId: string }> };
  tasks: { get(id: string): Promise<{ task: { status: string; error?: string } }>;
    subscribe(listener: (event: FrameTaskEvent) => void): () => void };
}
interface FrameTaskEvent {
  taskId: string; actionId: string; deliveryVersion: string; contextRevision: number; stale: boolean; status: string; sequence: number;
}
declare const window: Window & { neuma: FrameBridge };
export interface BrowserCheckResult { kind: string; phase?: string; turn?: number; sceneId?: string; selector?: string; actionId?: string; status: "not_run" | "passed" | "failed";
  detail?: string; requestTrace?: CandidateRequestTrace[]; observed?: Record<string, string | number>; elapsedMs?: number }
export const checkError = (error: unknown) => error instanceof Error ? error.message : String(error);
const timeout = 5000;

async function until(test: () => Promise<boolean>, message: string) {
  const end = performance.now() + timeout;
  do { if (await test()) return; await delay(80); } while (performance.now() < end);
  throw new Error(message);
}

// Ignore layout-only containers and metadata. Locate actual text boxes or rendered controls/graphics in the main region.
async function visibleContent(frame: Frame) {
  const content = frame.locator("body, body *");
  const indices = await content.evaluateAll(nodes => {
    const roots = Array.from(document.querySelectorAll("main, [role=main]"));
    return nodes.flatMap((node, index) => {
      if (roots.length && !roots.some(root => root.contains(node)) || node.closest('script,style,template,noscript,[aria-busy=true],[role=progressbar]')) return [];
      if (node.matches("svg,canvas,button,input,select,textarea,video") || node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0) return [index];
      return Array.from(node.childNodes).some(child => {
        const text = child.textContent?.trim();
        if (child.nodeType !== Node.TEXT_NODE || !text || /^(?:加载中|正在加载|请稍候|loading|please wait)[\s.…]*$/iu.test(text)) return false;
        const range = document.createRange(); range.selectNodeContents(child);
        const box = range.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      }) ? [index] : [];
    });
  });
  for (const index of indices) if (await isRenderedVisible(content.nth(index))) return true;
  return false;
}

async function checkHidden(frame: Frame) {
  const problem = await frame.evaluate(() => {
    for (const el of document.querySelectorAll("*")) {
      const own = Object.prototype.hasOwnProperty.call(el, "hidden");
      const hidden = Reflect.get(el, "hidden");
      const label = el.localName + (el.id ? "#" + el.id : "");
      if (own && !(el instanceof HTMLElement)) return label + " 误写了非 HTMLElement 的 .hidden 自有属性";
      if (typeof hidden === "boolean" && hidden !== el.hasAttribute("hidden")) return label + " 的 .hidden 与 hidden 属性不一致";
    }
    return null;
  });
  if (problem) throw new Error(problem);
  for (const el of await frame.locator("[hidden]").all()) {
    if (await isRenderedVisible(el)) throw new Error(await el.evaluate(node => node.localName + (node.id ? "#" + node.id : "")) + " 有 hidden 属性但仍然可见");
  }
}

async function visiblePixels(target: Locator) {
  // Take the current match without waiting for a mount. A redraw may replace it during the screenshot.
  const matches = await target.elementHandles();
  try {
    if (matches.length > 1) throw new Error(`${target} 匹配到多个元素，无法确定绘制目标`);
    const [node] = matches;
    if (!node || !await isRenderedElementVisible(node)) return;
    let png: Buffer;
    // A drag may highlight axis labels without moving the plot. Preserve the actual DOM selection.
    try { png = await node.screenshot({ timeout, animations: "disabled",
      style: "::selection { background: transparent !important; color: inherit !important; fill: inherit !important }" }); }
    catch (error) {
      if (!await isRenderedElementVisible(node)) return;
      throw error;
    }
    if (await isRenderedElementVisible(node)) return createHash("sha256").update(png).digest("hex");
  } finally { await Promise.all(matches.map(node => node.dispose())); }
}

async function pixels(target: Locator) {
  const hash = await visiblePixels(target);
  if (hash === undefined) throw new Error(`${target} 预期可见，实际不可见`);
  return hash;
}

async function moveRange(target: Locator, value: number) {
  await assertRenderedVisibility(target);
  const { min, max, vertical, reverse } = await target.evaluate((node, requested) => {
    if (!(node instanceof HTMLInputElement) || node.type !== "range" || node.disabled) throw new Error("目标不是可用的滑块");
    const probe = node.cloneNode() as HTMLInputElement;
    probe.value = String(requested);
    if (probe.valueAsNumber !== requested || !probe.validity.valid) throw new Error("滑块值不在有效刻度上");
    const style = getComputedStyle(node);
    return { min: node.min === "" ? 0 : Number(node.min), max: node.max === "" ? 100 : Number(node.max),
      vertical: style.writingMode.startsWith("vertical"), reverse: style.direction === "rtl" };
  }, value);
  if (min === max || value === min || value === max) {
    await target.press(value === max ? "End" : "Home");
  } else {
    const box = await target.boundingBox();
    if (!box) throw new Error("滑块没有布局盒");
    const fraction = reverse ? (max - value) / (max - min) : (value - min) / (max - min);
    await target.click({ position: { x: vertical ? box.width / 2 : Math.min(box.width - 1, box.width * fraction),
      y: vertical ? Math.min(box.height - 1, box.height * fraction) : box.height / 2 } });
    // Native thumb metrics vary by browser. Correct the final ticks through trusted keyboard input.
    await until(async () => {
      const current = Number(await target.inputValue());
      if (current === value) return true;
      await target.press(current < value ? "ArrowUp" : "ArrowDown");
      return false;
    }, "滑块未到达声明的数值");
  }
  if (Number(await target.inputValue()) !== value) throw new Error("滑块实际值与检查项不符");
}

export async function runStep(frame: Frame, step: BrowserCheck, baselines: Map<string, string>): Promise<Record<string, string | number> | void> {
  if (step.kind === "action") {
    const taskId = await frame.evaluate(async ({ actionId, json }) =>
      (await window.neuma.actions.run(actionId, JSON.parse(json))).taskId, { actionId: step.actionId, json: JSON.stringify(step.input) });
    await until(async () => {
      const task = await frame.evaluate(async id => (await window.neuma.tasks.get(id)).task, taskId);
      if (task.status === "completed") return true;
      if (!["running", "queued"].includes(task.status)) throw new Error(`应用动作 ${step.actionId} 返回 ${task.status}：${task.error ?? ""}`);
      return false;
    }, "应用动作未在检查时间内完成");
    return { taskId, status: "completed" };
  }
  if (step.selector.includes(">>")) throw new Error("目标只能定位当前页面内的 CSS 元素");
  const target = frame.locator("css=" + step.selector);
  if (step.kind !== "assert-hidden" && step.kind !== "assert-changed") await target.waitFor({ state: "attached", timeout });
  switch (step.kind) {
    case "click": await target.click({ timeout }); break;
    case "hover": await target.hover({ timeout }); break;
    case "press": case "wheel": case "drag": return gesture(target, step);
    case "assert-number": case "assert-line": return measure(target, step);
    case "fill": await target.fill(step.value, { timeout }); break;
    case "range": await moveRange(target, step.value); return { value: await target.inputValue() };
    case "wait-visible": await until(() => isRenderedVisible(target), "等待可见元素超时"); break;
    case "assert-visible": case "assert-hidden": await assertRenderedVisibility(target, step.kind === "assert-visible"); break;
    case "assert-text":
      await until(async () => (await renderedText(target)).includes(step.value), "元素未显示期望文字");
      await assertRenderedVisibility(target);
      break;
    case "assert-changed": {
      const beforeSha256 = baselines.get(step.selector);
      if (beforeSha256 === undefined) throw new Error(`${step.selector} 缺少操作前可见基线`);
      const end = performance.now() + timeout;
      for (;;) {
        const afterSha256 = await visiblePixels(target);
        if (afterSha256 !== undefined && afterSha256 !== beforeSha256) {
          baselines.set(step.selector, afterSha256);
          return { beforeSha256, afterSha256 };
        }
        if (performance.now() >= end) {
          if (afterSha256 !== undefined) throw new Error(`${step.selector} 可见但绘制未变`);
          const detail = await target.count() ? "元素已挂载但无可见绘制" : "元素未挂载";
          throw new Error(`${step.selector} 最终不可见（${detail}）`);
        }
        await delay(80);
      }
    }
  }
}

function turnRows(turn: AssistantTurn) {
  return [{ kind: "助手页面快照" }, { kind: "助手回复" }, ...(turn.expectAction ? [
    { kind: "助手动作", actionId: turn.expectAction }, { kind: "同实例任务通知" },
    ...turn.expectPageChecks.map(step => ({ ...step, phase: "assistant" })), { kind: "助手操作后画面更新" }] : [])];
}

export function candidateChecks(steps: BrowserCheck[], assistant?: AssistantCheck): BrowserCheckResult[] {
  return [
    ...["页面桥握手", "主内容渲染", "隐藏状态"].map(kind => ({ kind })),
    ...steps, ...(steps.length ? [{ kind: "交互后主内容" }] : []),
    ...assistantTurns(assistant).flatMap((turn, index) => turnRows(turn).map(row => (
      assistant?.version === 2 ? { ...row, turn: index + 1 } : row))),
    { kind: "页面运行错误" },
  ].map(row => ({ ...row, status: "not_run" }));
}

export async function recordCheck(row: BrowserCheckResult, inspect: () => Promise<void>) {
  const start = performance.now();
  try { await inspect(); row.status = "passed"; }
  catch (error) { row.status = "failed"; row.detail = checkError(error); throw error; }
  finally { row.elapsedMs = Math.round(performance.now() - start); }
}

export async function mountCandidatePage(page: Page, host: BrowserHost, stateVersion: number, rows: BrowserCheckResult[]) {
  let frame: Frame;
  await recordCheck(rows[0]!, async () => {
    await page.locator("body[data-context-revision]").waitFor({ state: "attached", timeout });
    const iframe = page.locator("iframe");
    await assertRenderedVisibility(iframe);
    const candidate = page.frame({ url: host.frameUrl });
    if (!candidate || candidate.parentFrame() !== page.mainFrame() || new URL(host.frameUrl).origin === new URL(host.url).origin
      || await iframe.getAttribute("sandbox") !== "allow-scripts") throw new Error("候选跨源沙箱未正确挂载");
    frame = candidate;
    const state = await frame.evaluate(async () => window.neuma.state.get());
    await frame.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    });
    if (state.stateVersion !== stateVersion) throw new Error("宿主桥未返回候选版本的状态");
    rows[0]!.detail = host.frameUrl;
    rows[0]!.observed = { instanceId: host.instanceId, stateVersion: state.stateVersion, sandbox: "allow-scripts",
      contextRevision: Number(await page.locator("body").getAttribute("data-context-revision")) };
  });
  return frame!;
}

export async function inspectCandidatePage(page: Page, host: BrowserHost, stateVersion: number, steps: BrowserCheck[], rows: BrowserCheckResult[],
  assistant?: AssistantCheck, screenshots?: Buffer[]) {
  const frame = await mountCandidatePage(page, host, stateVersion, rows);
  await inspectFrameChecks(frame, steps, rows);
  async function capture() {
    if (!screenshots) return;
    const png = await capturePageFrame(frame, timeout);
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    if (!screenshots[0] || digest(screenshots[0]) !== digest(png)) screenshots.push(png);
  }
  await capture();
  if (assistant) {
    let offset = 3 + steps.length + Number(steps.length > 0);
    let previous: { revision: number; hadAction: boolean; viewId?: string } | undefined;
    for (const turn of assistantTurns(assistant)) {
      const mustAdvance = Boolean(previous && (previous.hadAction
        || ("expectViewId" in turn && previous.viewId !== undefined && turn.expectViewId !== previous.viewId)));
      await inspectAssistant(page, frame, host, turn, rows.slice(offset), previous?.revision, mustAdvance);
      const observed = rows[offset]!.observed!;
      previous = {
        revision: Number(observed.revision),
        hadAction: Boolean(turn.expectAction),
        ...(typeof observed.viewId === "string" ? { viewId: observed.viewId } : {}),
      };
      offset += turnRows(turn).length;
    }
    await capture();
  }
}

async function beforeAssertion(frame: Frame, step: BrowserAssertion, baselines: Map<string, string>) {
  const target = frame.locator("css=" + step.selector);
  if (step.kind === "assert-changed") { baselines.set(step.selector, await pixels(target)); return false; }
  const visible = await isRenderedVisible(target);
  const matched = step.kind === "assert-number" || step.kind === "assert-line" ? visible && await measure(target, step, true).then(() => true, () => false)
    : step.kind === "assert-text" ? visible && (await renderedText(target)).includes(step.value)
    : step.kind === "assert-visible" ? visible : !visible;
  if (matched && visible) baselines.set(step.selector, await pixels(target));
  return matched;
}

async function inspectAssistant(page: Page, frame: Frame, host: BrowserHost, check: AssistantTurn, rows: BrowserCheckResult[], previous?: number, mustAdvance = false) {
  const panel = page.locator("#candidate-assistant"), output = panel.locator("output");
  await recordCheck(rows[0]!, async () => {
    try { await page.locator("body[data-assistant-context]").waitFor({ state: "attached", timeout }); }
    catch { throw new Error("候选页面没有用 assistant.setContext 发布当前视图快照。"); }
    if (previous !== undefined) await until(async () => {
      const current = Number(await page.locator("body").getAttribute("data-context-revision"));
      return mustAdvance ? current > previous : current >= previous;
    }, mustAdvance ? "追问前没有收到同一页面的新视图修订。" : "追问前页面视图修订异常回退。");
  });
  // Observe at the receiving end of the actual iframe bridge. Earlier page-action tasks cannot satisfy the turn.
  const events = await frame.evaluateHandle(() => {
    const received: FrameTaskEvent[] = [];
    const unsubscribe = window.neuma.tasks.subscribe(event => { if (event.status === "completed") received.push(event); });
    return { received, unsubscribe };
  });
  try {
    // Capture this turn's candidate view before opening the overlaid composer and sending the prompt.
    const baselines = new Map<string, string>(), alreadyMatched: boolean[] = [];
    for (const [i, step] of (check.expectPageChecks ?? []).entries()) {
      try { alreadyMatched.push(await beforeAssertion(frame, step, baselines)); }
      catch (error) { await recordCheck(rows[4 + i]!, async () => { throw new Error("无法取得对话前画面：" + checkError(error)); }); }
    }
    let receipt: Awaited<ReturnType<typeof runCandidateAssistant>>;
    await recordCheck(rows[1]!, async () => {
      if (!await panel.evaluate(el => (el as HTMLDetailsElement).open)) await panel.locator("summary").click();
      await panel.getByRole("textbox").fill(check.prompt);
      const [response] = await Promise.all([
        page.waitForResponse(res => res.url() === host.url + "/assistant" && res.request().method() === "POST", { timeout: ASSISTANT_TIMEOUT_MS + 2000 }),
        panel.getByRole("button").click(),
      ]);
      await panel.locator("output[data-status]").waitFor({ state: "attached", timeout });
      if (!response.ok()) throw new Error((await renderedText(output)) || (await output.textContent()) || "候选助手对话报错。");
      receipt = await response.json();
      if (!receipt.reply || await renderedText(output) !== receipt.reply || !await isRenderedVisible(output) || receipt.instanceId !== host.instanceId)
        throw new Error("浮窗没有显示当前候选助手的完整回复。");
      rows[0]!.observed = { instanceId: receipt.instanceId, deliveryVersion: receipt.deliveryVersion, revision: receipt.revision, viewId: receipt.viewId };
      rows[1]!.observed = { prompt: safeDiagnosticText(check.prompt), reply: safeDiagnosticText(receipt.reply), modelRequests: receipt.modelRequests };
      await panel.locator("summary").click();
    });
    if (!check.expectAction) return;
    await recordCheck(rows[2]!, async () => {
      if (!receipt.taskId || receipt.actionId !== check.expectAction)
        throw new Error(`预期助手调用 ${check.expectAction}，实际${receipt.actionId ?? "没有调用应用动作"}。`);
      rows[2]!.observed = { actionId: receipt.actionId, taskId: receipt.taskId };
    });
    await recordCheck(rows[3]!, async () => {
      const { taskId, actionId, deliveryVersion, revision } = receipt;
      await until(async () => {
        const event = await events.evaluate(({ received }, expected) => received.find(e => e.taskId === expected.taskId &&
          e.actionId === expected.actionId && e.deliveryVersion === expected.deliveryVersion && e.contextRevision === expected.revision && !e.stale),
          { taskId, actionId, deliveryVersion, revision });
        if (!event) return false;
        rows[3]!.observed = { taskId: event.taskId, sequence: event.sequence, contextRevision: event.contextRevision };
        return true;
      }, "跨源页面未收到本轮助手动作在当前实例和快照上的 tasks.changed 完成通知。");
    });
    for (const [i, step] of check.expectPageChecks.entries()) await recordCheck(rows[4 + i]!, async () => {
      const observed = await runStep(frame, step, baselines);
      if (observed) rows[4 + i]!.observed = observed;
    });
    await recordCheck(rows[4 + check.expectPageChecks.length]!, async () => {
      if (alreadyMatched.every(Boolean)) {
        let changed = false;
        for (const [selector, before] of baselines) {
          if (await pixels(frame.locator("css=" + selector)) !== before) { changed = true; break; }
        }
        if (!changed) throw new Error("发话前所有期望结果已成立，目标画面也未变化。请核对助手动作和页面更新。");
      }
      await checkHidden(frame);
    });
  } finally { await events.evaluate(observer => observer.unsubscribe()).catch(() => {}); await events.dispose(); }
}

function* interactionSegments(steps: BrowserCheck[]) {
  let start = 0;
  for (let index = 1; index < steps.length; index++) {
    if (isInteraction(steps[index]!) && !isInteraction(steps[index - 1]!)) {
      yield steps.slice(start, index);
      start = index;
    }
  }
  yield steps.slice(start);
}

export interface CheckObserver {
  before(index: number): Promise<void>;
  after(index: number, row: BrowserCheckResult): Promise<void>;
}

export async function inspectFrameChecks(frame: Frame, steps: BrowserCheck[], rows: BrowserCheckResult[], observer?: CheckObserver) {
  await recordCheck(rows[1]!, () => until(() => visibleContent(frame), "页面主内容区未出现可见内容"));
  await recordCheck(rows[2]!, () => checkHidden(frame));
  let index = 3;
  for (const segment of interactionSegments(steps)) {
    const targets = new Set(segment.flatMap(step => step.kind === "assert-changed" ? [step.selector] : []));
    const baselines = new Map<string, string>();
    for (const step of segment) {
      const row = rows[index++]!;
      await observer?.before(index - 4);
      try { await recordCheck(row, async () => {
        if (isInteraction(step)) {
          for (const selector of targets) {
            if (baselines.has(selector)) continue;
            const hash = await visiblePixels(frame.locator("css=" + selector));
            if (hash !== undefined) baselines.set(selector, hash);
          }
        }
        const observed = await runStep(frame, step, baselines);
        if (observed) row.observed = observed;
        await checkHidden(frame);
      }); } finally { await observer?.after(index - 4, row); }
    }
  }
  if (steps.length) await recordCheck(rows[steps.length + 3]!, async () => {
    await until(() => visibleContent(frame), "交互后主内容不可见");
    await checkHidden(frame);
  });
}
