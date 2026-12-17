import type { Flowchart, FlowchartNode } from "./flowchart-data.js";
import { layoutFlowchart } from "./flowchart-layout.js";

interface GraphOptions {
  annotated: boolean;
  activeId?: string | undefined;
  onSelect: (id: string) => void;
}

const font = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';
const groupColors = ["#0057db", "#087565", "#8052a5", "#905818"];
const wire = "#808a9a";

function element<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function text(parent: SVGElement, lines: string[], x: number, top: number, size: number, height: number, color: string, weight: number) {
  for (const line of lines) {
    const label = element("text", { x, y: top + height / 2 + size * .35, fill: color, "font-size": size, "font-weight": weight });
    label.textContent = line;
    parent.append(label);
    top += height;
  }
  return top;
}

function outline(node: FlowchartNode, width: number, height: number) {
  const x = width / 2, y = height / 2;
  if (node.kind === "decision") {
    const inset = Math.min(24, y);
    return element("path", { d: `M${-x} 0 L${-x + inset} ${-y} H${x - inset} L${x} 0 L${x - inset} ${y} H${-x + inset} Z`, "stroke-linejoin": "round" });
  }
  return element("rect", { x: -x, y: -y, width, height, rx: node.kind === "start" || node.kind === "end" ? Math.min(y, 24) : 10 });
}

// Keep presentation attributes in the SVG so a downloaded graph looks like the chat view.
export function createFlowchartGraph(chart: Flowchart, options: GraphOptions): SVGSVGElement {
  const { width, height, nodes, edges } = layoutFlowchart(chart, options.annotated);
  const graph = element("svg", { width, height, viewBox: `0 0 ${width} ${height}`, "font-family": font, "text-anchor": "middle",
    role: "group", "aria-label": chart.title });
  graph.append(element("rect", { width, height, fill: "#fff" }));
  for (const { points } of edges) {
    const tip = points.at(-1)!;
    const path = element("polyline", { points: points.map(p => p.x + "," + p.y).join(" "), fill: "none",
      stroke: wire, "stroke-width": 1.35, "stroke-linejoin": "round" });
    const arrow = element("path", { d: "M0 0L-4.5 -8H4.5Z", fill: wire,
      transform: `translate(${tip.x} ${tip.y}) rotate(${chart.direction === "LR" ? -90 : 0})` });
    graph.append(path, arrow);
  }
  for (const { label } of edges) if (label) {
    const { x, y, lines, width, height } = label;
    graph.append(element("rect", { x: x - width / 2, y: y - height / 2, width, height, rx: 5, fill: "#fff" }));
    text(graph, lines, x, y - height / 2 + 2, 12, 16, "#505865", 500);
  }

  const groups = [...new Set(chart.nodes.map(node => node.group).filter(Boolean))];
  for (const box of nodes) {
    const { node, x, y, width, height } = box;
    const active = options.activeId === node.id;
    const highlight = options.annotated && node.kind === "highlight";
    const groupColor = options.annotated && node.group ? groupColors[groups.indexOf(node.group) % groupColors.length]! : "#505050";
    const group = element("g", { transform: `translate(${x} ${y})`, class: "flowchart-node", "data-node-id": node.id, cursor: "pointer",
      tabindex: 0, role: "button", "aria-pressed": String(active), "aria-label": [node.group, node.label, ...box.notes].filter(Boolean).join("，") });
    const frame = outline(node, width, height);
    frame.setAttribute("fill", highlight ? "#eef5ff" : node.kind === "end" && options.annotated ? "#f5f6f7" : "#fff");
    frame.setAttribute("stroke", active ? "#0066ff" : highlight ? "#84b2f7" : "#c8cfd9");
    frame.setAttribute("stroke-width", active ? "2" : "1.2");
    if (active) {
      const halo = outline(node, width, height);
      halo.setAttribute("stroke", "#e1edff"); halo.setAttribute("stroke-width", "9"); halo.setAttribute("fill", "none");
      group.append(halo);
    }
    group.append(frame);
    const top = text(group, box.group, 0, -box.contentHeight / 2, 11, 16, groupColor, 550);
    const bottom = text(group, box.title, 0, top, 14, 20, highlight ? "#0057db" : "#202020", 550);
    text(group, box.notes, 0, bottom + 3, 12, 17, "#505865", 400);
    group.addEventListener("click", () => options.onSelect(node.id));
    group.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (!event.repeat) options.onSelect(node.id);
    });
    graph.append(group);
  }
  return graph;
}
