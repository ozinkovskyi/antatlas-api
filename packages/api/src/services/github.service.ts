import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

export function generateInstallUrl(state: string): string {
  return `https://github.com/apps/${config.GITHUB_APP_NAME}/installations/new?state=${encodeURIComponent(state)}`;
}

export function verifyWebhookSignature(payload: string, signature: string): boolean {
  if (!signature.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + createHmac("sha256", config.GITHUB_WEBHOOK_SECRET).update(payload).digest("hex");
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}
