import { objectFields } from "./type-boundary.mjs";

// JEV evaluates each question against the same state. Leave headroom for its framing and answer.
export function jevMaterialOverflow(state: unknown, questions: unknown) {
  const stateJson = JSON.stringify(state);
  for (const [id, question] of Object.entries(objectFields(questions))) {
    const json = `{"state":${stateJson},"questions":${JSON.stringify({ [id]: question })}}`;
    const bytes = Buffer.byteLength(json);
    // Count punctuation separately, group ASCII letters/digits, charge other characters at UTF-8 byte cost.
    let estimatedTokens = bytes;
    for (const [word] of json.matchAll(/[a-zA-Z]+|[0-9]+/g)) estimatedTokens -= word.length - Math.ceil(word.length / 3);
    if (estimatedTokens > 28_000 || bytes > 64 * 1024) return { question: id, bytes, estimatedTokens };
  }
  return null;
}

export const recordRows = (value: unknown) => Array.isArray(value) ? value.map(objectFields) : [];
export const stringIds = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
export const containsPath = (parent: string, child: string) => parent === "" || parent === child || child.startsWith(parent + "/");

// Exact identifiers keep R1 distinct from R10. Shared text also finds evidence in rows without identifiers.
export function judgmentTerms(text: string) {
  const terms = new Set(text.toLowerCase().match(/[a-z0-9_]+(?:[.:-][a-z0-9_]+)*/g) ?? []);
  for (const [word] of text.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    if (word.length === 2) terms.add(word);
    for (let i = 0; i + 2 < word.length; i++) terms.add(word.slice(i, i + 3));
  }
  return terms;
}

export function judgmentTextScore(text: string, query: ReadonlySet<string>) {
  let matches = 0;
  for (const term of judgmentTerms(text)) if (term.length >= 2 && query.has(term)) matches++;
  return matches;
}
