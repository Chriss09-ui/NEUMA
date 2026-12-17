import type { Flowchart, FlowchartNode } from "./flowchart-data.js";

interface Point { x: number; y: number }
interface Size { width: number; height: number }
interface Track {
  from: number;
  to: number;
  center: number;
  span: number;
  depth: number;
  position: number;
}

const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
function wrap(text: string | undefined, size: number, limit: number) {
  const lines: string[] = [];
  let line = "", width = 0, widest = 0;
  const flush = () => {
    if (line.trim()) lines.push(line.trim());
    widest = Math.max(widest, width);
    line = ""; width = 0;
  };
  // Labels flow to fit the box. Extra line breaks from pasted text must not
  // produce one entire diagram row per character.
  for (const { segment } of graphemes.segment(text?.replace(/\s+/gu, " ") ?? "")) {
    const advance = size * (/^[ilI., :;!'|]$/.test(segment) ? .45 : /^[a-zA-Z0-9_-]$/.test(segment) && !/[MWmw]/.test(segment) ? .74 : 1);
    if (line && width + advance > limit) flush();
    line += segment; width += advance;
  }
  flush();
  return { lines, width: Math.ceil(widest) };
}

function measureNode(node: FlowchartNode, annotated: boolean, horizontal: boolean) {
  const limit = horizontal ? 140 : 168;
  const title = wrap(node.label, 14, limit);
  const notes = wrap(annotated ? node.note : undefined, 12, limit);
  const group = wrap(node.group, 11, limit);
  const contentHeight = title.lines.length * 20 + group.lines.length * 16 + notes.lines.length * 17 + (notes.lines.length ? 3 : 0);
  const decision = node.kind === "decision";
  const width = Math.max(horizontal ? 132 : 176, Math.max(title.width, notes.width, group.width) + (decision ? 58 : 34));
  const height = contentHeight + (decision ? 34 : 24);
  return { node, width, height, title: title.lines, notes: notes.lines, group: group.lines, contentHeight,
    layer: 0, cross: 0, depth: 0 };
}

// Within a cycle, prefer the supplied explanation order. A depth-first traversal
// alone may reach the join before the second branch and misclassify its return.
function layers(chart: Flowchart, annotated: boolean, horizontal: boolean) {
  const boxes = chart.nodes.map(node => measureNode(node, annotated, horizontal));
  const byId = new Map(boxes.map(box => [box.node.id, box]));
  const links = chart.edges.map(edge => ({ edge, source: byId.get(edge.from)!, target: byId.get(edge.to)!, back: false }));
  type Box = typeof boxes[number];
  function reaches(from: Box, to: Box, seen = new Set<Box>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return links.some(link => link.source === from && reaches(link.target, to, seen));
  }
  for (const link of links) {
    link.back = boxes.indexOf(link.source) >= boxes.indexOf(link.target) && reaches(link.target, link.source);
  }
  const ranked = new Set<Box>();
  function rank(box: Box): number {
    if (!ranked.has(box)) {
      const parents = links.filter(link => link.target === box && !link.back);
      box.layer = Math.max(0, ...parents.map(link => rank(link.source) + 1));
      ranked.add(box);
    }
    return box.layer;
  }
  boxes.forEach(rank);
  const rows = Array.from({ length: 1 + Math.max(...boxes.map(box => box.layer)) }, (_, i) => boxes.filter(box => box.layer === i));
  return { rows, boxes, links };
}

function compatible(a: Track, b: Track) {
  const left = (track: Track) => Math.min(track.from, track.to, track.center - track.span / 2);
  const right = (track: Track) => Math.max(track.from, track.to, track.center + track.span / 2);
  if (right(a) + 8 < left(b) || right(b) + 8 < left(a)) return true;
  if (a.from === b.from && a.to === b.to) return false;
  if (a.from !== b.from && a.to !== b.to) return false;
  return (!a.span && !b.span) || Math.abs(a.center - b.center) >= (a.span + b.span) / 2 + 8;
}

export function layoutFlowchart(chart: Flowchart, annotated: boolean) {
  const horizontal = chart.direction === "LR";
  const { rows, boxes, links } = layers(chart, annotated, horizontal);
  const across = (box: Size) => horizontal ? box.height : box.width;
  const along = (box: Size) => horizontal ? box.width : box.height;
  const gap = horizontal ? 26 : 32;
  let extent = 0;
  for (const row of rows) {
    const origin = (box: typeof boxes[number]) => {
      const parents = links.filter(link => !link.back && link.target === box);
      return parents.reduce((sum, link) => sum + link.source.cross, 0) / (parents.length || 1);
    };
    row.sort((a, b) => origin(a) - origin(b));
    const breadth = row.reduce((sum, box) => sum + across(box) + gap, -gap);
    let start = -breadth / 2;
    for (const box of row) {
      box.cross = start + across(box) / 2;
      start += across(box) + gap;
    }
    extent = Math.max(extent, breadth / 2);
  }

  // Build in flow-relative coordinates. Adjacent levels share a gutter, longer
  // links and loops turn into dedicated lanes outside the node columns.
  let left = -extent, right = extent;
  const gutters = Array.from({ length: rows.length + 1 }, (): Track[][] => []);
  function track(index: number, from: number, to: number, label?: Size) {
    const item = { from, to, center: (from + to) / 2, span: label ? across(label) : 0, depth: label ? along(label) : 0, position: 0 };
    const lanes = gutters[index]!;
    const lane = lanes.find(entries => entries.every(other => compatible(item, other)));
    if (lane) lane.push(item);
    else lanes.push([item]);
    return item;
  }
  const routes = links.map(({ source, target, edge }) => {
    const label = wrap(edge.label, 12, 108);
    const size = label.lines.length ? { width: label.width + 12, height: label.lines.length * 16 + 4 } : undefined;
    const adjacent = target.layer === source.layer + 1;
    let end = target.cross;
    if (!adjacent) {
      if (source.cross + target.cross < 0) { left -= 22; end = left; }
      else { right += 22; end = right; }
    }
    const out = track(source.layer + 1, source.cross, end, size);
    const enter = adjacent ? undefined : track(target.layer, end, target.cross);
    return { source, target, out, enter, lines: label.lines, size };
  });

  let depth = 16;
  for (const [index, lanes] of gutters.entries()) {
    if (lanes.length) depth += 12;
    for (const lane of lanes) {
      const thickness = Math.max(8, ...lane.map(item => item.depth + 8));
      for (const item of lane) item.position = depth + thickness / 2;
      depth += thickness;
    }
    if (lanes.length) depth += 12;
    const row = rows[index];
    if (!row) break;
    const length = Math.max(...row.map(along));
    for (const box of row) box.depth = depth + length / 2;
    depth += length;
  }
  for (const { out } of routes) {
    left = Math.min(left, out.center - out.span / 2);
    right = Math.max(right, out.center + out.span / 2);
  }
  const offset = Math.ceil(16 - left);
  const breadth = Math.ceil(right + offset + 16);
  const point = (cross: number, depth: number): Point => horizontal ? { x: depth, y: cross + offset } : { x: cross + offset, y: depth };
  const nodes = boxes.map(box => ({ ...box, ...point(box.cross, box.depth) }));
  const edges = routes.map(({ source, target, out, enter, lines, size }) => {
    const points = [point(source.cross, source.depth + along(source) / 2),
      point(out.from, out.position), point(out.to, out.position)];
    if (enter) points.push(point(enter.from, enter.position), point(enter.to, enter.position));
    points.push(point(target.cross, target.depth - along(target) / 2));
    return { points, label: size ? { ...point(out.center, out.position), ...size, lines } : null };
  });
  return { width: horizontal ? depth + 16 : breadth, height: horizontal ? breadth : depth + 16, nodes, edges };
}
