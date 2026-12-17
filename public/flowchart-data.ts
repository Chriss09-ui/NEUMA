export interface FlowchartNode {
  id: string;
  label: string;
  note?: string;
  detail?: string;
  group?: string;
  kind?: "step" | "decision" | "start" | "end" | "highlight";
  steps?: string[];
}
export interface FlowchartEdge { from: string; to: string; label?: string }
export interface Flowchart { title: string; nodes: FlowchartNode[]; edges: FlowchartEdge[]; direction?: "TB" | "LR" }

function fields(value: unknown, allowed: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(where + "的字段无效");
  return value as Record<string, unknown>;
}

function text(value: unknown, limit: number, where: string) {
  if (typeof value !== "string" || !value.trim() || value.length > limit
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff\ufffe\uffff]/u.test(value))
    throw new Error(where + "应为 1 至 " + limit + " 字的有效文本");
  return value.trim();
}

function id(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(value))
    throw new Error("节点编号只允许 1 至 32 位字母、数字、下划线和短横线");
  return value;
}

// Both tool calls and restored chat content cross a trust boundary.
export function parseFlowchart(value: unknown): Flowchart {
  const data = fields(value, ["title", "nodes", "edges", "direction"], "流程图");
  const title = text(data.title, 80, "图标题");
  if (!Array.isArray(data.nodes) || data.nodes.length < 2 || data.nodes.length > 30)
    throw new Error("流程图需要 2 至 30 个节点");
  if (!Array.isArray(data.edges) || !data.edges.length || data.edges.length > 60)
    throw new Error("流程图需要 1 至 60 条连线");
  if (data.direction !== undefined && data.direction !== "TB" && data.direction !== "LR")
    throw new Error("方向应为 TB 或 LR");
  const ids = new Set<string>();
  const nodes = data.nodes.map((entry: unknown) => {
    const raw = fields(entry, ["id", "label", "note", "detail", "group", "kind", "steps"], "节点");
    const node: FlowchartNode = { id: id(raw.id), label: text(raw.label, 48, "节点名称") };
    if (ids.has(node.id)) throw new Error("节点编号重复 " + node.id);
    ids.add(node.id);
    if (raw.kind !== undefined) {
      const kind = raw.kind;
      if (kind !== "step" && kind !== "decision" && kind !== "start" && kind !== "end" && kind !== "highlight")
        throw new Error("节点类型无效 " + node.id);
      node.kind = kind;
    }
    if (raw.note !== undefined) node.note = text(raw.note, 80, "标注");
    if (raw.detail !== undefined) node.detail = text(raw.detail, 400, "讲解");
    if (raw.group !== undefined) node.group = text(raw.group, 20, "分组");
    if (raw.steps !== undefined) {
      if (!Array.isArray(raw.steps) || raw.steps.length < 2 || raw.steps.length > 8)
        throw new Error("子流程需要 2 至 8 个步骤");
      node.steps = raw.steps.map((step: unknown) => text(step, 48, "子步骤"));
    }
    return node;
  });
  const edges = data.edges.map((entry: unknown) => {
    const raw = fields(entry, ["from", "to", "label"], "连线");
    const edge: FlowchartEdge = { from: id(raw.from), to: id(raw.to) };
    if (!ids.has(edge.from) || !ids.has(edge.to)) throw new Error("连线指向不存在的节点 " + edge.from + " → " + edge.to);
    if (raw.label !== undefined) edge.label = text(raw.label, 24, "连线说明");
    return edge;
  });
  const chart: Flowchart = { title, nodes, edges };
  if (data.direction) chart.direction = data.direction;
  if (JSON.stringify(chart).length > 8000) throw new Error("流程图超过 8000 字符，请精简内容或拆图");
  return chart;
}

export function splitFlowchartReply(content: string): { body: string; chart?: Flowchart | null } {
  const suffix = /(?:^|\n)```neuma-flowchart\n([^\n]*)\n```\s*$/u.exec(content);
  if (!suffix) return { body: content };
  const body = content.slice(0, suffix.index).trimEnd();
  try {
    if (suffix[1]!.length > 8000) return { body, chart: null };
    return { body, chart: parseFlowchart(JSON.parse(suffix[1]!)) };
  } catch {
    return { body, chart: null };
  }
}
