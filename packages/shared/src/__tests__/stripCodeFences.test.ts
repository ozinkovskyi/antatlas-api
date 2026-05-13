import { describe, it, expect } from "vitest";
import { stripCodeFences } from "../utils/stripCodeFences.js";

// J2 — pure-function tests for the LLM code-fence stripper.

describe("stripCodeFences", () => {
  it("returns bare JSON unchanged (idempotent on already-clean input)", () => {
    const raw = '{"links":[{"sha":"abc"}]}';
    expect(stripCodeFences(raw)).toBe(raw);
  });

  it("strips ```json fence wrapper", () => {
    const wrapped = '```json\n{"links":[]}\n```';
    expect(stripCodeFences(wrapped)).toBe('{"links":[]}');
  });

  it("strips uppercase ```JSON fence", () => {
    const wrapped = '```JSON\n{"x":1}\n```';
    expect(stripCodeFences(wrapped)).toBe('{"x":1}');
  });

  it("strips bare ``` fence (no language tag)", () => {
    const wrapped = '```\n{"x":1}\n```';
    expect(stripCodeFences(wrapped)).toBe('{"x":1}');
  });

  it("strips ```js / ```javascript / ```ts / ```typescript", () => {
    expect(stripCodeFences('```js\n{"x":1}\n```')).toBe('{"x":1}');
    expect(stripCodeFences('```javascript\n{"x":1}\n```')).toBe('{"x":1}');
    expect(stripCodeFences('```ts\n{"x":1}\n```')).toBe('{"x":1}');
    expect(stripCodeFences('```typescript\n{"x":1}\n```')).toBe('{"x":1}');
  });

  it("tolerates leading + trailing whitespace around fences", () => {
    const wrapped = "  ```json\n{\"x\":1}\n```  ";
    expect(stripCodeFences(wrapped)).toBe('{"x":1}');
  });

  it("strips ONLY the outermost fence — inner content stays intact even if it has backticks", () => {
    const wrapped = '```json\n{"code":"`inline`"}\n```';
    expect(stripCodeFences(wrapped)).toBe('{"code":"`inline`"}');
  });

  it("returns empty string unchanged", () => {
    expect(stripCodeFences("")).toBe("");
  });

  it("returns non-fenced text untouched even when it contains backticks", () => {
    const raw = "this has `backticks` but no fence";
    expect(stripCodeFences(raw)).toBe(raw);
  });

  it("strips only the prefix when there's no closing fence (defensive)", () => {
    const wrapped = '```json\n{"x":1}';
    expect(stripCodeFences(wrapped)).toBe('{"x":1}');
  });

  it("strips only the suffix when there's no opening fence (defensive)", () => {
    const wrapped = '{"x":1}\n```';
    expect(stripCodeFences(wrapped)).toBe('{"x":1}');
  });

  // Round-trip with JSON.parse — the actual use case from
  // linkDocsToCode.ts:165 where the worker was crashing.
  it("output is JSON.parse-able when input was a valid JSON in a fence", () => {
    const wrapped = '```json\n{"links":[{"sha":"abc","path":"src/a.ts"}]}\n```';
    const parsed = JSON.parse(stripCodeFences(wrapped));
    expect(parsed).toEqual({ links: [{ sha: "abc", path: "src/a.ts" }] });
  });
});
