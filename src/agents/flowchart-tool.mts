import { parseFlowchart } from "../../public/flowchart-data.js";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import type { PrototypeSession } from "./prototype-port.mjs";
import { InputError } from "../requirements/core.mjs";

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const id = { ...text(32), pattern: "^[a-zA-Z0-9_-]+$" };
const parameters: ToolSchema = {
  type: "object", additionalProperties: false, required: ["title", "nodes", "edges"],
  properties: {
    title: text(80), direction: { type: "string", enum: ["TB", "LR"], description: "从上往下或从左往右" },
    nodes: { type: "array", minItems: 2, maxItems: 30, description: "按逐步讲解顺序排列，编号唯一",
      items: { type: "object", additionalProperties: false, required: ["id", "label"], properties: {
        id, label: text(48), kind: { type: "string", enum: ["step", "decision", "start", "end", "highlight"] },
        note: { ...text(80), description: "节点短注" }, detail: { ...text(400), description: "点击节点显示的讲解" },
        group: { ...text(20), description: "所属组名" },
        steps: { type: "array", minItems: 2, maxItems: 8, items: text(48), description: "可展开的有序子步骤" },
      } } },
    edges: { type: "array", minItems: 1, maxItems: 60, items: { type: "object", additionalProperties: false,
      required: ["from", "to"], properties: { from: id, to: id, label: { ...text(24), description: "分支条件或关系" } } } },
  },
};

export function createFlowchartTool(session: PrototypeSession): NeumaTool {
  return {
    name: "draw_flowchart", label: "正在绘制流程图…", executionMode: "sequential", parameters,
    description: "在私聊里绘制可交互流程图，无需文件权限。用户要求流程图或可视化步骤、分支、对照实验时优先调用，明确要求纯文字时除外。依据材料填写节点和连线，讲解时补充标注与细节。修改时提交完整新图。每轮一张，整体限 8000 字符。成功后图自动附在回复末尾，正文只需正常讲解，不要再写图示代码。",
    async execute(_id, value, signal) {
      signal?.throwIfAborted();
      session.controller.signal.throwIfAborted();
      if (!session.busy || session.cancelled) throw new InputError("当前对话已结束");
      if (session.flowchart) throw new InputError("本轮已生成一张流程图，请直接回答。修改图示可在下一轮进行。");
      const chart = parseFlowchart(value);
      // Preserve one fenced line even when a label contains Markdown delimiters.
      const json = JSON.stringify(chart).replaceAll("`", "\\u0060");
      if (json.length > 8000) throw new InputError("流程图转义后超过 8000 字符，请精简标注或讲解");
      session.flowchart = "\n\n```neuma-flowchart\n" + json + "\n```";
      return { content: [{ type: "text", text: "已生成流程图，将随本轮回复展示。请直接用简短正文讲解，建议不超过 3900 字，无需重复图示代码。" }],
        details: { nodes: chart.nodes.length, edges: chart.edges.length } };
    },
  };
}
