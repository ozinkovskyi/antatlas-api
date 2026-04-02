// Pre-populate all env vars required by config.ts before any module is imported
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
process.env.REDIS_HOST = "localhost";
process.env.REDIS_PORT = "6379";
process.env.CLERK_SECRET_KEY = "sk_test_testkey1234567890";
process.env.GITHUB_APP_ID = "12345";
process.env.GITHUB_APP_NAME = "test-app";
process.env.GITHUB_APP_PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xHn/ygWep4sOMR7tHkdEDdGWkKqBRgHFGNEv\n-----END RSA PRIVATE KEY-----";
process.env.GITHUB_CLIENT_ID = "github_client_id";
process.env.GITHUB_CLIENT_SECRET = "github_client_secret";
process.env.GITHUB_WEBHOOK_SECRET = "webhook_secret";
process.env.CONFLUENCE_CLIENT_ID = "confluence_client_id";
process.env.CONFLUENCE_CLIENT_SECRET = "confluence_client_secret";
process.env.CONFLUENCE_CALLBACK_URL = "http://localhost:3001/api/v1/confluence/callback";
process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
// 64 hex chars = 32 bytes
process.env.ENCRYPTION_KEY = "a".repeat(64);
