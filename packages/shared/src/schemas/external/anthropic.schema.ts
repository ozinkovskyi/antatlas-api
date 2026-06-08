// ATL-016 — Anthropic `/v1/messages` response schema.
//
// Mirrors the shape `packages/worker/src/integrations/claude.client.ts:175-184`
// previously cast naked. Discriminated union on `type` inside content
// blocks so a new block type (Anthropic ships these periodically) trips
// ZodError → drafter abstain path (see project_impact_feature_system_design.md).
//
// The wire shape is pinned by the `anthropic-version: 2023-06-01` header
// that the client already sends. No version pin needed in the schema.
//
// Outer object is permissive — Anthropic adds fields like `model`,
// `stop_reason`, `stop_sequence` frequently and we ignore them.

import { z } from "zod";

const ContentBlockText = z.object({
  type: z.literal("text"),
  text: z.string(),
});

const ContentBlockToolUse = z.object({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.unknown()),
});

const ContentBlockThinking = z.object({
  type: z.literal("thinking"),
  thinking: z.string(),
});

export const AnthropicContentBlockSchema = z.discriminatedUnion("type", [
  ContentBlockText,
  ContentBlockToolUse,
  ContentBlockThinking,
]);

export type AnthropicContentBlock = z.infer<typeof AnthropicContentBlockSchema>;

export const AnthropicUsageSchema = z.object({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation_input_tokens: z.number().optional(),
});

export type AnthropicUsage = z.infer<typeof AnthropicUsageSchema>;

export const AnthropicMessageResponseSchema = z.object({
  id: z.string().optional(),
  content: z.array(AnthropicContentBlockSchema).min(1),
  usage: AnthropicUsageSchema.optional(),
});

export type AnthropicMessageResponse = z.infer<typeof AnthropicMessageResponseSchema>;
