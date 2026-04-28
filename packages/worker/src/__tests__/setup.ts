// Pre-populate all env vars required by config.ts before any module is imported.
// `??=` so an externally-provided DATABASE_URL (CI, .env file, exported var)
// takes precedence — the worker integration tests (B5.11) need a real Postgres,
// and unconditionally overriding here would force them to a bogus URL.
process.env.NODE_ENV ??= "test";
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
process.env.REDIS_HOST ??= "localhost";
process.env.REDIS_PORT ??= "6379";
process.env.GITHUB_APP_ID ??= "12345";
process.env.GITHUB_APP_PRIVATE_KEY ??= "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xHn/ygWep4sOMR7tHkdEDdGWkKqBRgHFGNEv\n-----END RSA PRIVATE KEY-----";
process.env.CONFLUENCE_CLIENT_ID ??= "confluence_client_id";
process.env.CONFLUENCE_CLIENT_SECRET ??= "confluence_client_secret";
process.env.ANTHROPIC_API_KEY ??= "sk-ant-test-key";
// 64 hex chars = 32 bytes
process.env.ENCRYPTION_KEY ??= "a".repeat(64);
