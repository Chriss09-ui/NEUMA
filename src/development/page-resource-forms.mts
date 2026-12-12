import type { DevelopmentApplication } from "../contracts/development.mjs";

export interface PageResourceFormIssue { path: string; lines: number[] }

/** Tokenize start/end tags without treating quoted attributes or raw text as markup. */
function* nativeSubmitControls(html: string) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:.-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  let inForm = false, offset = 0, line = 1;
  for (let tag; (tag = tags.exec(html));) {
    const name = tag[2]?.toLowerCase();
    if (!name) continue;
    if (name === "form") inForm = !tag[1];
    if (tag[1]) continue;
    if (["script", "style", "textarea", "title"].includes(name)) {
      const close = new RegExp("</" + name + "\\s*>", "ig");
      close.lastIndex = tags.lastIndex;
      tags.lastIndex = close.exec(html) ? close.lastIndex : html.length;
      continue;
    }
    if (name !== "button" && name !== "input") continue;
    let type: string | undefined, associated = inForm;
    for (const attr of tag[3]!.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const key = attr[1]!.toLowerCase();
      if (key === "form") associated = true;
      if (key === "type") type ??= (attr[2] ?? attr[3] ?? attr[4] ?? "").toLowerCase();
    }
    const submits = name === "button" ? type === "submit" || associated && type !== "button" && type !== "reset"
      : associated && (type === "submit" || type === "image");
    if (submits) {
      line += html.slice(offset, tag.index).match(/\r\n?|\n/g)?.length ?? 0;
      offset = tag.index;
      yield { line, control: "<" + name + (type ? " type=" + type : "") + ">" };
    }
  }
}

export function pageResourceFormFailure(page: DevelopmentApplication["page"], contents: ReadonlyMap<string, Buffer>) {
  const locations: string[] = [];
  const pageResourceIssues: PageResourceFormIssue[] = [];
  let count = 0;
  for (const { path } of page?.resources ?? []) {
    if (!/\.html$/i.test(path)) continue;
    const html = contents.get(path);
    if (!html) continue;
    const lines: number[] = [];
    for (const { line, control } of nativeSubmitControls(html.toString("utf8"))) {
      count++;
      if (lines.at(-1) !== line) lines.push(line);
      if (locations.length < 8) locations.push(path + ":" + line + " " + control);
    }
    if (lines.length) pageResourceIssues.push({ path, lines });
  }
  if (count) return { pageResourceIssues, summary: "托管页沙箱禁止原生表单提交。请改用 type=button 的 click 和输入框 Enter 调用同一处理函数。" + locations.join("，")
    + (count > locations.length ? " 等共 " + count + " 处，全部行号见 pageResourceIssues。" : "") };
}
