import type { Flowchart } from "./flowchart-data.js";
import type { ChatQuote } from "./chat-quotes.js";
import { createFlowchartGraph } from "./flowchart-graph.js";

const minZoom = .25, maxZoom = 3;
const clampZoom = (value: number) => Math.min(maxZoom, Math.max(minZoom, value));

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, action: () => void, className = "") {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

async function rasterize(svg: Blob, width: number, height: number) {
  const image = new Image();
  const source = URL.createObjectURL(svg);
  try {
    image.src = source;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("无法生成图片"));
    }, "image/png"));
  } finally {
    URL.revokeObjectURL(source);
  }
}

async function download(chart: Flowchart, annotated: boolean, format: "png" | "svg") {
  // Render a clean copy so selection, scrolling and zoom never affect the exported graph.
  const svg = createFlowchartGraph(chart, { annotated, onSelect() {} });
  for (const node of svg.querySelectorAll("[data-node-id]")) {
    for (const attribute of ["role", "tabindex", "aria-pressed", "data-node-id", "cursor"]) node.removeAttribute(attribute);
  }
  if (format === "png") {
    const width = svg.width.baseVal.value, height = svg.height.baseVal.value;
    const scale = Math.min(3, 8192 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));
    svg.width.baseVal.value = Math.ceil(width * scale);
    svg.height.baseVal.value = Math.ceil(height * scale);
  }
  const xml = new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml;charset=utf-8" });
  const blob = format === "svg" ? xml : await rasterize(xml, svg.width.baseVal.value, svg.height.baseVal.value);
  const link = element("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = (chart.title.replace(/[\\/:*?"<>|\r\n\t]/g, "_").replace(/^[. ]+|[. ]+$/g, "") || "流程图") + "." + format;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function createFlowchart(chart: Flowchart, onPrompt: (prompt: string | ChatQuote) => boolean) {
  const root = element("figure", "chat-flowchart");
  const panel = element("div", "flowchart-panel");
  const modal = element("dialog", "flowchart-dialog");
  modal.setAttribute("aria-label", chart.title);
  const header = element("div", "flowchart-toolbar");
  const modes = element("div", "flowchart-modes");
  modes.setAttribute("role", "group");
  modes.setAttribute("aria-label", "流程图视图");
  const canvas = element("div", "flowchart-canvas");
  const footer = element("div", "flowchart-toolbar flowchart-footer");
  const reader = element("div", "flowchart-reader");
  reader.setAttribute("aria-live", "polite");
  const error = element("div", "reply-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  let annotated = chart.nodes.some(node => node.note || node.kind === "highlight");
  let index = -1, zoom = 0;
  let svg: SVGSVGElement;
  function sizeGraph() {
    const width = svg.viewBox.baseVal.width, height = svg.viewBox.baseVal.height;
    const fit = Math.min(1.75, (canvas.clientWidth - 2) / width, (canvas.clientHeight - 2) / height);
    const ratio = zoom || Math.max(minZoom, fit);
    svg.style.width = modal.open ? width * ratio + "px" : "clamp(" + width * .88 + "px, 100%, " + width + "px)";
    canvas.classList.toggle("can-pan", modal.open && (width * ratio > canvas.clientWidth || height * ratio > canvas.clientHeight));
    zoomOut.disabled = ratio <= minZoom;
    zoomIn.disabled = ratio >= maxZoom;
    scale.textContent = Math.round(ratio * 100) + "%";
  }
  const resize = new ResizeObserver(() => { if (modal.open) sizeGraph(); });
  const plain = button("标准图", () => { annotated = false; draw(); });
  const notes = button("讲解图", () => { annotated = true; draw(); });
  const enlarge = button("放大", () => {
    if (modal.open) { modal.close(); return; }
    root.style.minHeight = root.offsetHeight + "px";
    modal.append(panel);
    enlarge.textContent = "关闭";
    zoom = 0;
    modal.showModal();
    draw();
    canvas.addEventListener("wheel", wheelZoom, { passive: false });
    resize.observe(canvas);
    enlarge.focus();
  });
  modal.addEventListener("close", () => {
    resize.disconnect();
    canvas.removeEventListener("wheel", wheelZoom);
    endPan();
    root.prepend(panel);
    root.style.minHeight = "";
    enlarge.textContent = "放大";
    zoom = 0;
    draw();
    if (document.activeElement === document.body) enlarge.focus({ preventScroll: true });
  });
  function changeZoom(delta: number) {
    zoom = clampZoom((zoom || svg.getBoundingClientRect().width / svg.viewBox.baseVal.width) + delta);
    draw();
  }
  function wheelZoom(event: WheelEvent) {
    if (!modal.open || event.shiftKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 32
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : 1;
    const delta = Math.max(-.25, Math.min(.25, event.deltaY * unit * (event.ctrlKey ? .01 : .002)));
    const before = svg.getBoundingClientRect();
    const nextZoom = clampZoom((zoom || before.width / svg.viewBox.baseVal.width) * Math.exp(-delta));
    if (nextZoom === zoom) return;
    zoom = nextZoom;
    sizeGraph();
    // SVG 从居中变为溢出时，原点也会移动。按指针在图内的相对位置补偿滚动。
    const after = svg.getBoundingClientRect();
    canvas.scrollLeft += after.left - event.clientX + (event.clientX - before.left) * after.width / before.width;
    canvas.scrollTop += after.top - event.clientY + (event.clientY - before.top) * after.height / before.height;
  }
  let pan: { id: number; x: number; y: number; left: number; top: number } | undefined;
  function endPan() {
    pan = undefined;
    canvas.classList.remove("is-panning");
  }
  canvas.addEventListener("pointerdown", event => {
    if (!modal.open || !event.isPrimary || event.button !== 0 || !canvas.classList.contains("can-pan")) return;
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY, left: canvas.scrollLeft, top: canvas.scrollTop };
  });
  canvas.addEventListener("pointermove", event => {
    if (!pan || event.pointerId !== pan.id) return;
    const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
    if (!canvas.hasPointerCapture(event.pointerId)) {
      // 确实开始拖动后再捕获，单击仍交给节点讲解。
      if (Math.hypot(dx, dy) < 4) return;
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add("is-panning");
    }
    canvas.scrollLeft = pan.left - dx;
    canvas.scrollTop = pan.top - dy;
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave", "lostpointercapture"]) {
    canvas.addEventListener(type, endPan);
  }
  const zoomOut = button("−", () => changeZoom(-.25));
  const zoomIn = button("+", () => changeZoom(.25));
  zoomOut.setAttribute("aria-label", "缩小流程图");
  zoomIn.setAttribute("aria-label", "放大流程图");
  const scale = button("", () => { zoom = 0; draw(); });
  scale.title = "适应窗口";
  const zooms = element("div", "flowchart-actions");
  zooms.append(element("span", "flowchart-zoom-hint", "滚轮缩放 · 拖动平移"), zoomOut, scale, zoomIn);
  const start = button("逐步讲解", () => {
    select(index < 0 ? 0 : -1);
    if (index >= 0) next.focus({ preventScroll: true });
  }, "flowchart-guide");
  const previous = button("上一步", () => select(index - 1));
  const next = button("下一步", () => {
    if (index === chart.nodes.length - 1) {
      select(-1);
      start.focus({ preventScroll: true });
    } else select(index + 1);
  });
  const counter = element("span");
  const pager = element("div", "flowchart-actions");
  pager.append(previous, counter, next);
  const tools = element("div", "flowchart-actions");
  tools.append(button("改图", () => prompt("请重绘流程图《" + chart.title + "》，保留其他内容，我想修改的是")));
  for (const format of ["svg", "png"] as const) {
    const save = button(format.toUpperCase(), async () => {
      save.disabled = true;
      error.hidden = true;
      try { await download(chart, annotated, format); }
      catch { warn("图片导出失败，请重试或换一种格式。"); }
      finally { save.disabled = false; }
    });
    save.title = "下载 " + format.toUpperCase() + " 图片";
    tools.append(save);
  }
  modes.append(plain, notes);
  header.append(element("strong", "flowchart-title", chart.title), modes, zooms, enlarge);
  footer.append(start, pager, tools);
  panel.append(header, canvas, footer, reader, error);
  root.append(panel, modal);

  function warn(message: string) {
    error.hidden = false;
    error.textContent = message;
  }
  function prompt(value: string | ChatQuote) {
    if (modal.open) modal.close();
    error.hidden = true;
    if (!onPrompt(value)) warn("输入框暂不可用或草稿已满，请整理后再试。");
  }
  function select(position: number, focusNode = false) {
    index = position;
    draw(focusNode);
    if (index >= 0 && !modal.open) reader.scrollIntoView({ block: "nearest" });
  }
  function draw(focusNode = false) {
    plain.setAttribute("aria-pressed", String(!annotated));
    notes.setAttribute("aria-pressed", String(annotated));
    zooms.hidden = !modal.open;
    const active = chart.nodes[index];
    const expanded = reader.dataset.active === active?.id && reader.querySelector("details")?.open;
    reader.dataset.active = active?.id ?? "";
    svg = createFlowchartGraph(chart, { annotated, activeId: active?.id, onSelect(id) {
      const selected = chart.nodes.findIndex(node => node.id === id);
      select(selected, true);
    } });
    svg.style.height = "auto";
    canvas.replaceChildren(svg);
    renderReader(active, Boolean(expanded));
    sizeGraph();
    if (active) {
      const target = svg.querySelector<SVGGElement>('[data-node-id="' + active.id + '"]');
      if (target) {
        if (focusNode) target.focus({ preventScroll: true });
        const viewport = canvas.getBoundingClientRect(), box = target.getBoundingClientRect();
        if (box.top < viewport.top || box.bottom > viewport.bottom) canvas.scrollTop += box.top - viewport.top + (box.height - viewport.height) / 2;
        if (box.left < viewport.left || box.right > viewport.right) canvas.scrollLeft += box.left - viewport.left + (box.width - viewport.width) / 2;
      }
    }
  }
  function renderReader(active: Flowchart["nodes"][number] | undefined, expanded: boolean) {
    start.textContent = active ? "收起讲解" : "逐步讲解";
    start.setAttribute("aria-expanded", String(Boolean(active)));
    pager.hidden = reader.hidden = !active;
    reader.replaceChildren();
    if (!active) return;
    counter.textContent = (index + 1) + " / " + chart.nodes.length;
    previous.disabled = index === 0;
    next.textContent = index === chart.nodes.length - 1 ? "完成" : "下一步";
    const following = chart.edges.filter(edge => edge.from === active.id).map(edge => {
      const target = chart.nodes.find(node => node.id === edge.to)!;
      return (edge.label ? edge.label + " → " : "") + target.label;
    });
    const summary = active.detail || active.note || (following.length ? "后续步骤　" + following.join("、") : "此路径在这里结束。");
    const heading = element("div", "flowchart-reader-title");
    heading.append(element("strong", "", active.label), button("追问这一步", () => {
      const lines = [`第 ${index + 1} 步 · ${active.label}`, summary];
      if (active.steps) lines.push("子步骤　" + active.steps.join(" → "));
      prompt({ kind: "step", title: chart.title, text: lines.join("\n") });
    }));
    reader.append(heading, element("div", "flowchart-detail", summary));
    if (active.steps) {
      const details = element("details");
      details.open = expanded;
      const steps = element("div", "flowchart-steps");
      for (const step of active.steps) steps.append(element("span", "", step));
      details.append(element("summary", "", "子流程 · " + active.steps.length + " 步"), steps);
      reader.append(details);
      details.addEventListener("toggle", () => {
        if (details.open && !modal.open) details.scrollIntoView({ block: "nearest" });
      });
    }
  }
  draw();
  return root;
}
