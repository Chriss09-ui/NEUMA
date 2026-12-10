import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { RequestBindings, SamplePrivacy } from "./cassette-privacy.mjs";
import { matchRequest } from "./cassette.mjs";

test("匹配保留跨字段的引用关系、用户提供的校验和与工具契约", () => {
  function signature(task: string, reference: string, checksum: string, type: string) {
    const payload = { task, reference, checksum };
    return matchRequest("/v1/chat/completions", {
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      tools: [{ function: { name: "submit_result", parameters: { properties: { result: { type } } } } }],
    }, new RequestBindings(new SamplePrivacy())).sha256;
  }
  const a = randomUUID(), b = randomUUID(), checksum = "a".repeat(64), expected = signature(a, a, checksum, "string");
  assert.equal(signature(b, b, checksum, "string"), expected);
  assert.notEqual(signature(a, b, checksum, "string"), expected);
  assert.notEqual(signature(a, a, "b".repeat(64), "string"), expected);
  assert.notEqual(signature(a, a, checksum, "number"), expected);
});
