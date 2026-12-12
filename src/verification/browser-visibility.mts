/// <reference lib="dom" />
import type { ElementHandle, Locator } from "playwright-core";

// 此函数在目标 frame 的浏览器环境执行，所有依赖均来自该 document。
function rendered(element: Node): boolean {
  if (!(element instanceof Element)) return false;
  function styled(node: Element): boolean {
    const { visibility } = getComputedStyle(node);
    if (visibility === "hidden" || visibility === "collapse") return false;
    for (let current: Element | null = node; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === "none" || Number(style.opacity) === 0 || style.contentVisibility === "hidden") return false;
    }
    return true;
  }
  const box = element.getBoundingClientRect();
  if (!styled(element) || box.width <= 0 || box.height <= 0) return false;
  if (!(element instanceof SVGElement)) return true;
  const shapes = "path,rect,circle,ellipse,line,polygon,polyline,text,tspan,image,use,foreignObject";
  const graphics = element.matches(shapes) ? [element] : Array.from(element.querySelectorAll(shapes));
  return graphics.some(shape => {
    if (!(shape instanceof SVGGraphicsElement) || shape.closest("defs,clipPath,mask,pattern,marker,symbol") || !styled(shape)) return false;
    const bbox = shape.getBBox();
    const rect = shape.getBoundingClientRect();
    for (let svg = shape.ownerSVGElement; svg; svg = svg.ownerSVGElement) {
      const viewport = svg.getBoundingClientRect();
      const { overflowX, overflowY } = getComputedStyle(svg);
      if (overflowX !== "visible" && (rect.right < viewport.left || rect.left > viewport.right)) return false;
      if (overflowY !== "visible" && (rect.bottom < viewport.top || rect.top > viewport.bottom)) return false;
    }
    const style = getComputedStyle(shape);
    const painted = (paint: string) => paint !== "none" && paint !== "transparent" && !/^rgba\([^)]*,\s*0\)$/.test(paint);
    const area = bbox.width > 0 && bbox.height > 0 && rect.width > 0 && rect.height > 0;
    if (shape.matches("image,use,foreignObject")) return area;
    return (area && !shape.matches("line") && painted(style.fill) && Number(style.fillOpacity) > 0)
      || ((bbox.width > 0 || bbox.height > 0) && (rect.width > 0 || rect.height > 0) && painted(style.stroke)
        && Number(style.strokeOpacity) > 0 && parseFloat(style.strokeWidth) > 0);
  });
}

export async function isRenderedElementVisible(node: ElementHandle<Node>): Promise<boolean> {
  if (!await node.evaluate(rendered)) return false;
  // 跨源 frame 内的 computedStyle 看不到外层 iframe 或其祖先的透明度。
  let frame = await node.ownerFrame();
  while (frame?.parentFrame()) {
    const embedding = await frame.frameElement();
    try { if (!await embedding.evaluate(rendered)) return false; }
    finally { await embedding.dispose(); }
    frame = frame.parentFrame();
  }
  return true;
}

export async function isRenderedVisible(locator: Locator): Promise<boolean> {
  if (!await locator.count()) return false;
  const node = await locator.elementHandle();
  try { return await isRenderedElementVisible(node); }
  finally { await node.dispose(); }
}

export async function assertRenderedVisibility(locator: Locator, expected = true): Promise<void> {
  if (await isRenderedVisible(locator) !== expected)
    throw new Error(`${locator} 预期${expected ? "可见" : "隐藏"}，实际${expected ? "不可见" : "仍可见"}`);
}
