import { describe, expect, test } from "bun:test";

import {
  normalizeMaxHistoryCommands,
  redactSensitiveCommand,
} from "./context";

describe("history context safety helpers", () => {
  test("normalizes history counts to a bounded finite integer", () => {
    expect(normalizeMaxHistoryCommands(undefined)).toBe(10);
    expect(normalizeMaxHistoryCommands(Number.NaN)).toBe(10);
    expect(normalizeMaxHistoryCommands(-1)).toBe(0);
    expect(normalizeMaxHistoryCommands(12.9)).toBe(12);
    expect(normalizeMaxHistoryCommands(100)).toBe(50);
  });
  test("redacts secret assignments while preserving the command", () => {
    expect(
      redactSensitiveCommand(
        "curl https://example.test -H 'Authorization: Bearer abc123' API_KEY=secret-value",
      ),
    ).toBe(
      "curl https://example.test -H 'Authorization: Bearer [REDACTED]' API_KEY=[REDACTED]",
    );
  });

  test("redacts secret flags and known provider token formats", () => {
    expect(
      redactSensitiveCommand(
        "uwu --api-key \"sk-1234567890\" --token ghp_1234567890",
      ),
    ).toBe("uwu --api-key \"[REDACTED]\" --token [REDACTED]");
  });

  test("redacts complete PEM private-key blocks", () => {
    expect(
      redactSensitiveCommand(
        `openssl --private-key '-----BEGIN RSA PRIVATE KEY-----
secret
-----END RSA PRIVATE KEY-----'`,
      ),
    ).toBe("openssl --private-key '[REDACTED PRIVATE KEY]'");
  });

  test("leaves ordinary commands unchanged", () => {
    expect(redactSensitiveCommand("git status --short")).toBe("git status --short");
  });
});
