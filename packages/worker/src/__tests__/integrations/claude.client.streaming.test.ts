import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// P2 streaming (2026-05-14) — exercise the SSE parser end-to-end via a
// mocked fetch ReadableStream. The accumulating wrapper `callClaudeExtended`
// must remain bit-for-bit compatible with the old blocking impl (returns
// the same final string), but the underlying network shape changes from
// "one big response" to "many small deltas." If anyone refactors the SSE
// parser away from text_delta events, these tests fire.

// Build a ReadableStream that emits the given SSE frames as one chunk
// per call to .read(). Useful for asserting that the parser handles
// chunked reads correctly.
function makeSseStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i >= frames.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(frames[i]!));
      i += 1;
    },
  });
}

// Build a single-chunk stream (the simplest case).
function makeSingleChunkStream(text: string): ReadableStream<Uint8Array> {
  return makeSseStream([text]);
}

// Minimal SSE frame: `data: <json>\n\n`. The Anthropic spec has
// `event: <name>` too, but the parser only reads `data:` lines.
function sseFrame(json: object): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

const originalFetch = globalThis.fetch;

describe("streamClaude (P2 SSE primitive)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Helper: mock global fetch to return a Response with the given body.
  function mockFetchOk(body: ReadableStream<Uint8Array> | string) {
    const bodyStream = typeof body === "string" ? makeSingleChunkStream(body) : body;
    const fetchMock = vi.fn(async () =>
      new Response(bodyStream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it("yields one chunk per content_block_delta event, in arrival order", async () => {
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 100 } } }),
      sseFrame({ type: "content_block_start", index: 0 }),
      sseFrame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }),
      sseFrame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } }),
      sseFrame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } }),
      sseFrame({ type: "content_block_stop", index: 0 }),
      sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
      sseFrame({ type: "message_stop" }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const deltas: string[] = [];
    for await (const chunk of streamClaude("sys", "user", 100)) {
      if (chunk.delta) deltas.push(chunk.delta);
    }
    expect(deltas).toEqual(["Hello ", "world", "!"]);
  });

  it("accumulating wrapper callClaudeExtended returns the concatenated text", async () => {
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 50 } } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "<p>Hello" } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: " world</p>" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 5 } }),
    ].join(""));

    const { callClaudeExtended } = await import("../../integrations/claude.client.js");
    const result = await callClaudeExtended("sys", "user", 100);
    expect(result).toBe("<p>Hello world</p>");
  });

  it("populates inputTokens from message_start and outputTokens from message_delta", async () => {
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 1234 } } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "x" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 567 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const chunks = [];
    for await (const c of streamClaude("sys", "user", 100)) chunks.push(c);
    // The text-delta chunk carries inputTokens (cumulative after
    // message_start). The final message_delta carries outputTokens.
    expect(chunks[0]!.inputTokens).toBe(1234);
    const final = chunks[chunks.length - 1]!;
    expect(final.outputTokens).toBe(567);
  });

  it("handles SSE frames split across multiple .read() chunks (TCP reality)", async () => {
    // Anthropic doesn't guarantee one frame per TCP packet — the parser
    // must buffer partial frames. Split a single frame mid-JSON.
    const fullFrame = sseFrame({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "split-across-tcp" },
    });
    const mid = Math.floor(fullFrame.length / 2);
    const part1 = fullFrame.slice(0, mid);
    const part2 = fullFrame.slice(mid);

    mockFetchOk(makeSseStream([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      part1,
      part2,
      sseFrame({ type: "message_delta", usage: { output_tokens: 1 } }),
    ]));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const deltas: string[] = [];
    for await (const c of streamClaude("sys", "user", 100)) {
      if (c.delta) deltas.push(c.delta);
    }
    expect(deltas).toEqual(["split-across-tcp"]);
  });

  it("ignores non-text_delta content_block_delta events (e.g. input_json_delta)", async () => {
    // Tool-use streaming sends `delta: { type: "input_json_delta", ... }`.
    // The drafter doesn't use tool-use; we just must not crash or yield text.
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      sseFrame({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "real text" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 2 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const deltas: string[] = [];
    for await (const c of streamClaude("sys", "user", 100)) {
      if (c.delta) deltas.push(c.delta);
    }
    expect(deltas).toEqual(["real text"]);
  });

  it("ignores ping events and malformed data lines without crashing", async () => {
    // Anthropic sends periodic `event: ping\ndata: <something>\n\n`.
    // Some malformed JSON should also not crash the parser.
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      "data: this-is-not-json\n\n",
      "event: ping\ndata: ping\n\n",
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "survived" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 1 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const deltas: string[] = [];
    for await (const c of streamClaude("sys", "user", 100)) {
      if (c.delta) deltas.push(c.delta);
    }
    expect(deltas).toEqual(["survived"]);
  });

  it("throws when Anthropic returns a non-2xx status with the error body", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("Rate limit exceeded", { status: 429 }),
    ) as unknown as typeof fetch;

    const { streamClaude } = await import("../../integrations/claude.client.js");
    await expect(async () => {
      for await (const _ of streamClaude("sys", "user", 100)) {
        // no-op
      }
    }).rejects.toThrow(/429/);
  });

  it("returns empty string when Anthropic emits no text_delta events", async () => {
    // Edge: Claude can decide to emit nothing (low-confidence abstain
    // path on the drafter prompt explicitly allows this). The
    // accumulator must resolve to "" without crashing on the empty
    // result.
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 10 } } }),
      sseFrame({ type: "content_block_start", index: 0 }),
      sseFrame({ type: "content_block_stop", index: 0 }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 0 } }),
    ].join(""));

    const { callClaudeExtended } = await import("../../integrations/claude.client.js");
    const result = await callClaudeExtended("sys", "user", 100);
    expect(result).toBe("");
  });

  it("handles the last frame missing a trailing blank line (stream-end edge)", async () => {
    // The SSE spec says frames are terminated by \n\n, but some HTTP
    // libraries close the connection right after the last data line.
    // The parser should still emit the final delta even without the
    // closing blank line — or, defensively, lose the final partial
    // frame without crashing. We assert the "no crash" floor.
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "complete frame" } }),
      // Final frame has only single \n, not the required \n\n.
      `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 1 } })}\n`,
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const deltas: string[] = [];
    // Must not throw.
    for await (const c of streamClaude("sys", "user", 100)) {
      if (c.delta) deltas.push(c.delta);
    }
    // The properly-terminated frame is parsed; the truncated one is
    // dropped silently. That's the defensive contract.
    expect(deltas).toEqual(["complete frame"]);
  });

  it("releases the reader even when the consumer breaks out early", async () => {
    // The drafter could `for await` and `break` on the first chunk
    // (e.g. on cancel). Without `finally { reader.releaseLock() }` the
    // underlying ReadableStream stays locked and a subsequent caller
    // would throw "Invalid state: ReadableStreamDefaultReader has been
    // released". This test depends on Node's stream impl; the smoke
    // shape is "doesn't throw on early break."
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "first" } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "second" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 2 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    let firstSeen = "";
    for await (const c of streamClaude("sys", "user", 100)) {
      if (c.delta) {
        firstSeen = c.delta;
        break; // simulate cancel
      }
    }
    expect(firstSeen).toBe("first");
    // No exception on the break. (If finally{} weren't there, the next
    // streamClaude call could fail on lock state. We don't probe a
    // second call here — the contract is the early-break itself works.)
  });

  it("returns accumulated text when stream closes without a final message_delta event", async () => {
    // Defensive edge: Anthropic could in theory close the connection
    // mid-stream (network blip, server restart). The reader's done=true
    // signal arrives before message_delta. Whatever text we already
    // accumulated should still resolve — never throw, never return
    // undefined. This is the "graceful degradation" floor.
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 10 } } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "partial " } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "before close" } }),
      // NO message_delta — connection effectively dropped here.
    ].join(""));

    const { callClaudeExtended } = await import("../../integrations/claude.client.js");
    const result = await callClaudeExtended("sys", "user", 100);
    expect(result).toBe("partial before close");
  });

  it("legacy callClaude (short-output, non-streaming) is unchanged by the streaming refactor", async () => {
    // Backward-compat smoke: `callClaude` is used by linkDocsToCode +
    // freshnessSummary for small JSON-shaped outputs. It still POSTs a
    // non-streaming request and reads `.json()`. The streaming refactor
    // must NOT touch it.
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ content: [{ type: "text", text: "small response" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const { callClaude } = await import("../../integrations/claude.client.js");
    const result = await callClaude("sys", "user");
    expect(result).toBe("small response");
    // Confirm the request was NOT a stream request.
    const init = ((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1] ?? {}) as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.stream).toBeUndefined();
  });

  it("sends stream:true and accept:event-stream headers to Anthropic", async () => {
    const fetchMock = mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: {} } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 0 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    for await (const _ of streamClaude("sys", "user", 100)) {
      // drain
    }

    expect(fetchMock).toHaveBeenCalledOnce();
    const init = (fetchMock.mock.calls[0]![1] ?? {}) as RequestInit;
    const body = JSON.parse((init.body as string));
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(100);
    const headers = init.headers as Record<string, string>;
    expect(headers.accept).toBe("text/event-stream");
    expect(headers["anthropic-version"]).toBeDefined();
    expect(headers["x-api-key"]).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────────
// A1 — Anthropic prompt caching on the system prompt
// ────────────────────────────────────────────────────────────────────
//
// The static system prompts in claude.client.ts (LINKING / SUMMARY /
// PROPOSAL_DRAFT / DOC_GENERATION) are cacheable across calls within
// Anthropic's 5-min ephemeral TTL. The cache is tagged by sending the
// system field as an array `[{ type: "text", text, cache_control: {
// type: "ephemeral" } }]` instead of a plain string.
//
// These tests guard both surfaces:
//   • callClaude (non-streaming, used by linker + summarizer)
//   • streamClaude (used by the drafter via callClaudeExtendedWithUsage)
// AND verify the new SSE parser fields + callClaudeExtendedWithUsage
// surface cache tokens correctly.

describe("A1 prompt caching — request shape", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("callClaude sends system as array with cache_control: ephemeral", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ content: [{ type: "text", text: "x" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const { callClaude } = await import("../../integrations/claude.client.js");
    await callClaude("my-system-prompt", "user", "claude-sonnet-4-6");

    const init = ((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1] ?? {}) as RequestInit;
    const body = JSON.parse(init.body as string) as {
      system: Array<{ type: string; text: string; cache_control: { type: string } }>;
    };
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system).toHaveLength(1);
    expect(body.system[0]!.type).toBe("text");
    expect(body.system[0]!.text).toBe("my-system-prompt");
    expect(body.system[0]!.cache_control).toEqual({ type: "ephemeral" });
  });

  it("streamClaude sends system as array with cache_control: ephemeral", async () => {
    const fetchMock = vi.fn(async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "message_start", message: { usage: {} } })}\n\n`));
          c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 0 } })}\n\n`));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { streamClaude } = await import("../../integrations/claude.client.js");
    for await (const _ of streamClaude("my-drafter-prompt", "user", 4096, "claude-sonnet-4-6")) {
      // drain
    }

    const init = (fetchMock.mock.calls[0]![1] ?? {}) as RequestInit;
    const body = JSON.parse(init.body as string) as {
      system: Array<{ type: string; text: string; cache_control: { type: string } }>;
    };
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system[0]!.text).toBe("my-drafter-prompt");
    expect(body.system[0]!.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("A1 prompt caching — SSE parser surfaces cache tokens", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetchOk(body: string): ReturnType<typeof vi.fn> {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(body));
        c.close();
      },
    });
    const fetchMock = vi.fn(async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  function sseFrame(json: object): string {
    return `data: ${JSON.stringify(json)}\n\n`;
  }

  it("captures cache_read_input_tokens + cache_creation_input_tokens from message_start, yields on message_delta", async () => {
    mockFetchOk([
      sseFrame({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 800,
            cache_read_input_tokens: 1188,    // hit — Sonnet drafter prompt
            cache_creation_input_tokens: 0,
          },
        },
      }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 3 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const chunks = [];
    for await (const c of streamClaude("sys", "user", 100, "claude-sonnet-4-6")) {
      chunks.push(c);
    }
    const finalChunk = chunks[chunks.length - 1]!;
    expect(finalChunk.cacheReadInputTokens).toBe(1188);
    expect(finalChunk.cacheCreationInputTokens).toBe(0);
    expect(finalChunk.outputTokens).toBe(3);
  });

  it("defaults cache fields to 0 when Anthropic omits them (untagged or pre-cache call)", async () => {
    mockFetchOk([
      sseFrame({ type: "message_start", message: { usage: { input_tokens: 800 } } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 1 } }),
    ].join(""));

    const { streamClaude } = await import("../../integrations/claude.client.js");
    const chunks = [];
    for await (const c of streamClaude("sys", "user", 100, "claude-sonnet-4-6")) {
      chunks.push(c);
    }
    const finalChunk = chunks[chunks.length - 1]!;
    expect(finalChunk.cacheReadInputTokens).toBe(0);
    expect(finalChunk.cacheCreationInputTokens).toBe(0);
  });

  it("callClaudeExtendedWithUsage returns { text, usage } with cache totals", async () => {
    mockFetchOk([
      sseFrame({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 1100,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "<p>" } }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "result</p>" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 7 } }),
    ].join(""));

    const { callClaudeExtendedWithUsage } = await import("../../integrations/claude.client.js");
    const result = await callClaudeExtendedWithUsage("sys", "user", 100, "claude-sonnet-4-6");
    expect(result.text).toBe("<p>result</p>");
    expect(result.usage.cacheReadInputTokens).toBe(1100);
    expect(result.usage.cacheCreationInputTokens).toBe(0);
    expect(result.usage.inputTokens).toBe(500);
    expect(result.usage.outputTokens).toBe(7);
  });

  it("callClaudeExtendedWithUsage reports cache_creation_input_tokens on first call in TTL window", async () => {
    mockFetchOk([
      sseFrame({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 1188,  // first call: cache write
          },
        },
      }),
      sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "x" } }),
      sseFrame({ type: "message_delta", usage: { output_tokens: 1 } }),
    ].join(""));

    const { callClaudeExtendedWithUsage } = await import("../../integrations/claude.client.js");
    const result = await callClaudeExtendedWithUsage("sys", "user", 100, "claude-sonnet-4-6");
    expect(result.usage.cacheReadInputTokens).toBe(0);
    expect(result.usage.cacheCreationInputTokens).toBe(1188);
  });
});
