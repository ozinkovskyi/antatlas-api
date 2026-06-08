// ATL-016 — Smoke-test the Anthropic response schema.

import { describe, it, expect } from "vitest";
import { AnthropicMessageResponseSchema } from "../../schemas/external/anthropic.schema.js";

describe("AnthropicMessageResponseSchema (ATL-016)", () => {
  it("accepts a text-only response", () => {
    expect(() =>
      AnthropicMessageResponseSchema.parse({
        id: "msg_01",
        content: [{ type: "text", text: "hello" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ).not.toThrow();
  });

  it("accepts a tool_use + text mixed response", () => {
    const parsed = AnthropicMessageResponseSchema.parse({
      id: "msg_02",
      content: [
        { type: "tool_use", id: "tu_1", name: "search", input: { query: "x" } },
        { type: "text", text: "result" },
      ],
    });
    // Discriminated union retains type narrowing.
    const text = parsed.content.find((c) => c.type === "text");
    expect(text?.type === "text" ? text.text : null).toBe("result");
  });

  it("accepts a thinking + text mixed response", () => {
    expect(() =>
      AnthropicMessageResponseSchema.parse({
        content: [
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "answer" },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects an empty content array", () => {
    expect(() => AnthropicMessageResponseSchema.parse({ content: [] })).toThrow();
  });

  it("rejects an unknown content block type", () => {
    expect(() =>
      AnthropicMessageResponseSchema.parse({
        content: [{ type: "future_block_type", payload: "x" }],
      }),
    ).toThrow();
  });
});
