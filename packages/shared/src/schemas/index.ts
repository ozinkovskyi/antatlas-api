// ATL-016 — Public barrel for every Zod schema at process/trust boundaries.
//
// Three domains:
//   - jobs/      → BullMQ payloads (.strict() — internal contract)
//   - webhooks/  → External webhook bodies (default permissive — only
//                   validate fields we read; ignore additive drift)
//   - external/  → External SDK responses (Anthropic)
//
// Consumers parse at the boundary:
//   - Job handler:   const payload = ComputeFreshnessPayloadSchema.parse(job.data)
//   - Webhook route: const body    = GitHubPushPayloadSchema.parse(parsed)
//   - SDK response:  const data    = AnthropicMessageResponseSchema.parse(raw)

export * from "./jobs/index.js";
export * from "./webhooks/index.js";
export * from "./external/index.js";
