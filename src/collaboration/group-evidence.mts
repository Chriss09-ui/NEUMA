import { createHash } from "node:crypto";
import type { CollaborationService } from "./groups.mjs";
import type { GroupArtifact, GroupTask } from "../contracts/collaboration.mjs";

interface Location { line: number; text: string; source: string }
type Index = Map<string, Location | null>;
const labelPattern = /^[\s|#*【[]*([A-Za-z]{1,12}[-_]?\d{1,8})(?=[\s|:：.、）)】\]]|$)/u;
const split = (text: string) => text.split(/\r\n?|\n/u);

function indexLines(index: Index, source: string, text: string, start: number) {
  split(text).forEach((row, offset) => {
    const label = labelPattern.exec(row)?.[1];
    if (!label) return;
    index.set(label, index.has(label) ? null : { source, line: start + offset, text: row });
  });
}

export function lineIndex(text: string, firstLine: number) {
  const index: Index = new Map();
  indexLines(index, "", text, firstLine);
  return Object.fromEntries([...index].flatMap(([key, value]) => value ? [[key, value.line]] : []).slice(0, 200));
}

// Duplicate identifiers and incomplete text cannot establish a unique source location.
async function selectedIndex(service: CollaborationService, groupId: string, ids: string[], signal?: AbortSignal) {
  const index: Index = new Map();
  if (!service.materials.preview || !service.materials.get || ids.length > 10) return index;
  for (const id of ids) {
    signal?.throwIfAborted();
    const file = await service.requireMaterial(groupId, id);
    if (file.kind !== "text") continue;
    const page = await service.materials.preview(groupId, id, { signal });
    if (page.truncated || page.nextOffset !== null) return new Map<string, Location | null>();
    indexLines(index, id, page.text, 1);
  }
  return index;
}

const marker = String.raw`([A-Za-z]{1,12}[-_]?\d{1,8})(?!\w)`;
const range = String.raw`\s*(?:[-–—~～至到]\s*)`;
const locationPattern = new RegExp(String.raw`(?<![\w-])` + marker + "(?:" + range + marker + ")?" +
  String.raw`[，,、：:（(\[【\s]*第\s*(\d{1,8})(?:` + range + String.raw`(\d{1,8}))?\s*行`, "gu");
const quotation = new RegExp(String.raw`(?<![\w-])` + marker + String.raw`\s*(?:说|表示|提到|原话|写道)?\s*[:：]?\s*“([^”]+)”`, "gu");
const tableQuote = new RegExp(String.raw`“([^”]+)”\s*\|\s*(?:第[一二三四五六七八九十\d]+节\s*)?` + marker, "gu");

function citations(row: string, index: Index, issues: Set<string>, unchecked: Set<string>) {
  let verified = 0;
  const locate = (id: string) => {
    const entry = index.get(id);
    if (!entry) unchecked.add(id);
    return entry;
  };
  for (const [, first, last, start, end] of row.matchAll(locationPattern)) {
    const a = locate(first!), b = last ? locate(last) : a;
    if (!a || !b) continue;
    if (a.source !== b.source) { unchecked.add(first! + "–" + last); continue; }
    if (a.line !== Number(start) || b.line !== Number(end ?? start)) {
      issues.add(last ? first + "–" + last + " 应为第 " + a.line + "–" + b.line + " 行" : first + " 应为第 " + a.line + " 行");
    } else verified++;
  }
  const quote = (id: string, value: string) => {
    const entry = locate(id);
    if (!entry) return;
    if (!entry.text.includes(value)) issues.add(id + " 的引文与第 " + entry.line + " 行不一致，请按原文逐字引用或改为转述");
    else verified++;
  };
  for (const [, id, value] of row.matchAll(quotation)) quote(id!, value!);
  for (const [, value, id] of row.matchAll(tableQuote)) quote(id!, value!);
  return verified;
}

// A range in the first column heading can describe the labelled rows beneath it.
function tableRange(rows: string[], i: number) {
  const heading = rows[i]!.split("|", 2)[1];
  const range = heading?.match(/第\s*\d+\s*[-–—~～至到]\s*\d+\s*行/u)?.[0];
  if (!range || !/^\|\s*:?-{2,}/u.test(rows[i + 1] ?? "")) return;
  const labels: string[] = [];
  for (let row = i + 2; row < rows.length && rows[row]!.startsWith("|"); row++) {
    const label = labelPattern.exec(rows[row]!)?.[1];
    if (!label) return;
    labels.push(label);
  }
  if (labels.length < 2) return;
  const prefix = labels[0]!.replace(/\d+$/u, "");
  if (labels.some((label) => label.replace(/\d+$/u, "") !== prefix)) return;
  return labels[0] + "–" + labels.at(-1) + " " + range;
}

const count = (text: string) => text.match(/[\p{Script=Han}A-Za-z0-9]/gu)?.length ?? 0;
export const fileSha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function proseRows(text: string) {
  let fence = "";
  return split(text).map((line) => {
    if (fence) {
      const trimmed = line.trim();
      if (trimmed.startsWith(fence) && /^(`+|~+)$/u.test(trimmed)) fence = "";
      return "";
    }
    fence = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? "";
    return fence ? "" : line;
  });
}

export function documentTiming(text: string) {
  return timingForRows(proseRows(text));
}

function timingForRows(rows: string[]) {
  const sections: { title: string; seconds: number; characters: number }[] = [];
  let active: typeof sections[number] | undefined;
  for (const line of rows) {
    if (/^#{1,6}\s/u.test(line)) {
      const heading = /^#{1,6}\s+(.+?)[（(【[]\s*(?:预计|估算|约|计划|时长)?\s*[:：]?\s*(\d{1,6})\s*秒\s*[）)】\]]/u.exec(line);
      active = undefined;
      if (heading) {
        active = { title: heading[1]!.trim().slice(0, 100), seconds: Number(heading[2]), characters: 0 };
        sections.push(active);
      }
    } else if (active && !/^\s*\|/u.test(line)) {
      active.characters += count(line.replace(/（(?:简报|来源|方案建议)[^）]*）/gu, ""));
    }
  }
  if (!sections.length) return undefined;
  return { seconds: sections.reduce((n, s) => n + s.seconds, 0), characters: sections.reduce((n, s) => n + s.characters, 0), sections };
}

// A matching suffix of a longer expression cannot establish a calculation error.
function partOfExpression(row: string, match: RegExpExecArray) {
  const left = row.slice(0, match.index).trimEnd(), right = row.slice(match.index + match[0].length).trimStart();
  const operator = /[+\-*/×÷−＋－^]/u;
  return operator.test(left.at(-1) ?? "") || operator.test(right[0] ?? "") || /\d,$/u.test(left) || /^,\d/u.test(right);
}

function checkNumbers(row: string, issues: Set<string>) {
  row = row.replace(/^\s*[-*+]\s+/u, "");
  for (const match of row.matchAll(/(?<![\d.-])(\d{1,10})\s*[/÷]\s*(\d{1,10})\s*[=＝≈]\s*(\d{1,6}(?:\.\d{1,6})?)\s*[%％]/gu)) {
    if (partOfExpression(row, match)) continue;
    const [, a, b, percent] = match;
    if (!Number(b)) { issues.add("比例的分母不能为 0"); continue; }
    const actual = Number(a) / Number(b) * 100;
    const decimals = percent!.split(".")[1]?.length ?? 0;
    if (Math.abs(actual - Number(percent)) > 0.5 * 10 ** -decimals + 1e-9)
      issues.add(a + "/" + b + " 的百分比约为 " + Number(actual.toFixed(6)) + "%");
  }
  for (const match of row.matchAll(/(?<![\d.+\-*/])(\d{1,7}(?:\s*[+＋]\s*\d{1,7}){1,50})\s*[=＝]\s*(\d{1,10})(?![\d.])/gu)) {
    if (partOfExpression(row, match)) continue;
    const [, sum, answer] = match;
    const actual = sum!.split(/[+＋]/u).reduce((n, value) => n + Number(value), 0);
    if (actual !== Number(answer)) issues.add(sum!.slice(0, 120) + " 的和应为 " + actual);
  }
}

type Timing = NonNullable<ReturnType<typeof documentTiming>>;
function checkTiming(rows: string[], timing: Timing, issues: Set<string>) {
  let column = -1;
  for (const row of rows) {
    const seconds = /(?:时长合计|总时长|合计|总计)\s*[为共约：:]?\s*(\d+)\s*秒/u.exec(row)?.[1];
    if (seconds && Number(seconds) !== timing.seconds) issues.add("各段时长合计为 " + timing.seconds + " 秒");
    const characters = /(?:口播正文|正文字符数|口播字符数)\s*[共约为：:]*\s*(\d+)\s*(?:个)?字符/u.exec(row)?.[1];
    if (characters && Number(characters) !== timing.characters) issues.add("口播正文共 " + timing.characters + " 个字符");
    if (!row.startsWith("|")) { column = -1; continue; }
    const cells = row.slice(1).replaceAll("**", "").split("|").map((s) => s.trim());
    if (cells.some((cell) => cell.includes("字符数"))) column = cells.findIndex((cell) => cell.includes("字符数"));
    if (column < 1) continue;
    const title = cells[0]!, claim = /^约?\s*(\d+)\s*(?:个?字符)?$/u.exec(cells[column] ?? "")?.[1];
    const expected = /^(合计|总计)$/u.test(title) ? timing : timing.sections.find((s) => s.title === title);
    if (expected && claim && Number(claim) !== expected.characters) issues.add(title + "应为 " + expected.characters + " 个字符");
  }
}

export async function inspectDocument(service: CollaborationService, groupId: string, task: GroupTask,
  author: string, path: string, content: string, signal?: AbortSignal, artifacts: GroupArtifact[] = []) {
  const issues = new Set<string>(), unchecked = new Set<string>();
  const rows = proseRows(content);
  const timed = timingForRows(rows);
  let verified = 0;
  if (/\.(?:md|markdown|txt)$/iu.test(path)) {
    const child = task.children.find((item) => item.assigneeId === author && item.status === "running");
    if (child && task.children.some((item) => item.reviewOf === child.id)
      && /^(?:[\s#>*]*(?:状态[：: ]*|(?:初稿|返修稿|修订稿|本稿|当前版本)[，、：: ]*)?)(?:尚?待|等待)(?:独立)?(?:复核|复审|审阅)/mu.test(rows.join("\n")))
      issues.add("请从交付正文移除待审阅或待复核的临时状态，交接要求放在本轮结果中");
    const ids = task.attachmentIds ?? [];
    const index = ids.length && /第\s*\d+|“/u.test(content) ? await selectedIndex(service, groupId, ids, signal) : new Map<string, Location | null>();
    for (const [i, row] of rows.entries()) {
      verified += citations(row.replaceAll("`", "").replaceAll("**", ""), index, issues, unchecked);
      const header = row.startsWith("|") && row.includes("行") ? tableRange(rows, i) : undefined;
      if (header) verified += citations(header, index, issues, unchecked);
      for (const [, value] of row.matchAll(/SHA-?256[^a-fA-F0-9\n]{0,16}([a-fA-F0-9]{64})\b/giu)) {
        const file = artifacts.find((item) => item.taskId === task.id && item.hash === value!.toLowerCase());
        if (file) issues.add("不要把平台内部指纹标为文件摘要，" + file.name + " 的文件 SHA-256 为 " + fileSha256(file.content));
      }
      checkNumbers(row, issues);
    }
    if (timed) checkTiming(rows, timed, issues);
  }
  return { sha256: fileSha256(content), characters: count(content), timing: timed, verifiedReferences: verified,
    uncheckedReferences: [...unchecked].slice(0, 20), issues: [...issues].slice(0, 12) };
}
