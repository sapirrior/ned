import { describe, expect, test } from "bun:test";
import { redactSecrets } from "../../src/logger/index.ts";

describe("redactSecrets", () => {
  test("redacts API keys, bearer headers, and query tokens", () => {
    const raw =
      "Request failed with Bearer abc.def.ghi, sk-proj-1234567890abcdef, " +
      "https://example.com/v1?key=AIzaSyDummySecretValue123456&token=xyz";
    const redacted = redactSecrets(raw);

    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("sk-proj-1234567890abcdef");
    expect(redacted).not.toContain("AIzaSyDummySecretValue123456");
    expect(redacted).not.toContain("token=xyz");
    expect(redacted).toContain("[REDACTED]");
  });
});
