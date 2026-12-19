/// <reference lib="dom" />
import type { Locator } from "playwright-core";
import type { BrowserCheck, BrowserPoint } from "../contracts/application.mjs";
import { PAGE_KEYS } from "../applications/browser-check-contract.mjs";
import { assertRenderedVisibility, renderedText } from "./browser-visibility.mjs";
import { setTimeout as delay } from "node:timers/promises";

type Gesture = Extract<BrowserCheck, { kind: "wheel" | "drag" | "press" }>;
type Measurement = Extract<BrowserCheck, { kind: "assert-number" | "assert-line" }>;
const timeout = 5000;

export async function gesture(target: Locator, step: Gesture) {
  await assertRenderedVisibility(target);
  if (step.kind === "press") {
    if (!PAGE_KEYS.includes(step.key)) throw new Error("按键不在允许范围内");
    await target.press(step.key, { timeout });
    return { key: step.key };
  }
  await target.scrollIntoViewIfNeeded({ timeout });
  const page = target.page(), box = await target.boundingBox(), viewport = page.viewportSize();
  if (!box || !viewport || box.width < 2 || box.height < 2) throw new Error("目标区域没有可用尺寸");
  const resolve = ({ x, y }: BrowserPoint) => {
    if (![x, y].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw new Error("相对坐标超出目标区域");
    const left = box.x + Math.min(box.width - 1, x * box.width), top = box.y + Math.min(box.height - 1, y * box.height);
    if (left < 0 || left >= viewport.width || top < 0 || top >= viewport.height) throw new Error("手势超出当前视口");
    return [left, top] as const;
  };
  const from = step.kind === "wheel" ? step.at : step.from;
  const start = resolve(from);
  const visible = await target.evaluate((node, point) => {
    const r = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(r.left + Math.min(r.width - 1, point.x * r.width),
      r.top + Math.min(r.height - 1, point.y * r.height)));
  }, from);
  if (!visible) throw new Error("手势起点被遮挡，请重新观察目标");
  await page.mouse.move(...start);
  if (step.kind === "wheel") await page.mouse.wheel(0, step.deltaY);
  else {
    const end = resolve(step.to);
    if (start.every((value, i) => value === end[i])) throw new Error("拖动的起点和终点重合");
    await page.mouse.down();
    try { await page.mouse.move(...end, { steps: 12 }); }
    finally { await page.mouse.up(); }
  }
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  return { width: box.width, height: box.height, startX: start[0], startY: start[1] };
}

async function visibleNumber(target: Locator) {
  const field = await target.evaluate(node => {
    if (node instanceof HTMLInputElement && ["text", "number", "range"].includes(node.type)) return node.value;
    if (!(node instanceof HTMLElement || node instanceof SVGTextElement)) return "";
  });
  const raw = field ?? await renderedText(target);
  const value = raw.trim().replace(/^−/, "-");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) return;
  return Number(value);
}

// Compare actual SVG screen geometry to two independently specified points on the visible plot.
async function lineError(target: Locator, step: Extract<Measurement, { kind: "assert-line" }>) {
  return target.evaluate((node, { from, to, tolerance }) => {
    if (!(node instanceof SVGLineElement)) throw new Error("需要可观察的 SVG line，其他画面须独立核实");
    const matrix = node.getScreenCTM(), plot = node.ownerSVGElement?.getBoundingClientRect();
    if (!matrix || !plot || !plot.width || !plot.height) throw new Error("没有可测量的绘图区域");
    const a = node.getPointAtLength(0).matrixTransform(matrix);
    const b = node.getPointAtLength(node.getTotalLength()).matrixTransform(matrix);
    const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
    if (!length || Math.hypot((from.x - to.x) * plot.width, (from.y - to.y) * plot.height) <= 2 * Math.max(1, tolerance))
      throw new Error("线段或参照点间距不足，无法核实方向");
    const errors = [from, to].map(point => {
      const x = plot.left + point.x * plot.width, y = plot.top + point.y * plot.height;
      const fraction = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / length ** 2));
      return Math.hypot(x - a.x - dx * fraction, y - a.y - dy * fraction);
    });
    return Math.max(...errors);
  }, step);
}

export async function measure(target: Locator, step: Measurement, once = false) {
  const end = performance.now() + timeout;
  let detail: string;
  do {
    await assertRenderedVisibility(target);
    if (step.kind === "assert-number") {
      const found = await visibleNumber(target);
      if (found !== undefined && Math.abs(found - step.value) <= step.tolerance)
        return { expected: step.value, actual: found, tolerance: step.tolerance };
      detail = `${step.selector} 预期 ${step.value} ± ${step.tolerance}，实测 ${found ?? "不是单个可见数值"}`;
    } else {
      const error = await lineError(target, step);
      if (error <= step.tolerance) return { errorPx: error, tolerance: step.tolerance };
      detail = `${step.selector} 预期线段距两个参照点均不超过 ${step.tolerance} 像素，实测最大偏差 ${error.toFixed(2)} 像素`;
    }
    if (once || performance.now() >= end) throw new Error(detail);
    await delay(80);
  } while (true);
}
