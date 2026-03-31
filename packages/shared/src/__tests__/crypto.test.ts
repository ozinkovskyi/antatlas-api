import { describe, it, expect } from "vitest";
import { encrypt, decrypt } from "../utils/crypto.js";

const TEST_KEY = "a".repeat(64); // 32-byte key as 64 hex chars

describe("encrypt / decrypt", () => {
  it("round-trips a plain string", () => {
    const original = "hello world";
    const ciphertext = encrypt(original, TEST_KEY);
    expect(decrypt(ciphertext, TEST_KEY)).toBe(original);
  });

  it("round-trips a single char string", () => {
    const ciphertext = encrypt("x", TEST_KEY);
    expect(decrypt(ciphertext, TEST_KEY)).toBe("x");
  });

  it("round-trips a long string with special chars", () => {
    const original = "Bearer xoxb-1234-secret!@#$%^&*()\nmultiline\ttabbed";
    const ciphertext = encrypt(original, TEST_KEY);
    expect(decrypt(ciphertext, TEST_KEY)).toBe(original);
  });

  it("produces different ciphertexts each call (random IV)", () => {
    const c1 = encrypt("same", TEST_KEY);
    const c2 = encrypt("same", TEST_KEY);
    expect(c1).not.toBe(c2);
  });

  it("output has three colon-separated hex segments", () => {
    const result = encrypt("test", TEST_KEY);
    const parts = result.split(":");
    expect(parts).toHaveLength(3);
    // iv (12 bytes = 24 hex), authTag (16 bytes = 32 hex), ciphertext (variable)
    expect(parts[0]).toMatch(/^[0-9a-f]{24}$/);
    expect(parts[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(parts[2]).toMatch(/^[0-9a-f]+$/);
  });

  it("decrypt throws on tampered ciphertext", () => {
    const encrypted = encrypt("secret", TEST_KEY);
    const parts = encrypted.split(":");
    // Flip last byte of ciphertext
    const tampered = parts[0] + ":" + parts[1] + ":" + parts[2].slice(0, -2) + "ff";
    expect(() => decrypt(tampered, TEST_KEY)).toThrow();
  });

  it("decrypt throws on malformed input (missing colons)", () => {
    expect(() => decrypt("notencrypted", TEST_KEY)).toThrow("Invalid encrypted value format");
  });

  it("decrypt throws with wrong key", () => {
    const encrypted = encrypt("secret", TEST_KEY);
    const wrongKey = "b".repeat(64);
    expect(() => decrypt(encrypted, wrongKey)).toThrow();
  });
});
