import { objectFields } from "./type-boundary.mjs";

function commonChineseCharacters(): ReadonlySet<string> {
  // GB 2312 level one has 3,755 common Han characters in rows of 94, starting at B0 A1.
  const encoded: number[] = [];
  for (let i = 0; i < 3755; i++) encoded.push(0xb0 + Math.floor(i / 94), 0xa1 + i % 94);
  return new Set(new TextDecoder("gb18030").decode(Uint8Array.from(encoded)));
}
const commonHan = commonChineseCharacters();
const chinesePunctuation = new Set("，。；：（）“”、！？");

// JEV evaluates each question against the same state. Leave headroom for its framing and answer.
export function* jevQuestionSizes(state: unknown, questions: unknown) {
  const stateJson = JSON.stringify(state);
  for (const [id, question] of Object.entries(objectFields(questions))) {
    const json = `{"state":${stateJson},"questions":${JSON.stringify({ [id]: question })}}`;
    const bytes = Buffer.byteLength(json);
    let estimatedTokens = bytes;
    for (const [word] of json.matchAll(/[a-zA-Z]+|[0-9]+/g)) estimatedTokens -= word.length - Math.ceil(word.length / 3);
    let hanCount = 0;
    for (const char of json) {
      if (commonHan.has(char)) hanCount++;
      else if (chinesePunctuation.has(char)) estimatedTokens -= 2;
    }
    // Charge 1.5 tokens per common Han character, rounded up. Uncalibrated Unicode keeps its byte cost.
    estimatedTokens -= Math.floor(hanCount * 1.5);
    yield { question: id, bytes, estimatedTokens };
  }
}

export function jevMaterialOverflow(state: unknown, questions: unknown) {
  for (const measure of jevQuestionSizes(state, questions))
    if (measure.estimatedTokens > 28_000 || measure.bytes > 64 * 1024) return measure;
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
