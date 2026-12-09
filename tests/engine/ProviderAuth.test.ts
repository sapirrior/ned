import { describe, expect, test } from "bun:test";
import { resolveModelAndAuth } from "../../src/engine/index.ts";

describe("resolveModelAndAuth", () => {
  test("canonicalizes provider aliases and preserves model IDs with extra slashes", () => {
    const resolved = resolveModelAndAuth(
      "openrouter/anthropic/claude-3.5-sonnet",
      {
        env: { OPENROUTER_API_KEY: "sk-or-test" },
      },
    );

    expect(resolved.provider).toBe("openrouter");
    expect(resolved.model).toBe("anthropic/claude-3.5-sonnet");
    expect(resolved.modelId).toBe("openrouter/anthropic/claude-3.5-sonnet");
    expect(resolved.apiKey).toBe("sk-or-test");
    expect(resolved.baseUrl).toBe("https://openrouter.ai/api/v1");

    const nim = resolveModelAndAuth("nvidianim/meta/llama-3.1-70b", {
      env: { NVIDIA_API_KEY: "nvapi-test" },
    });
    expect(nim.provider).toBe("nvidiaNim");
    expect(nim.modelId).toBe("nvidiaNim/meta/llama-3.1-70b");
  });

  test("resolves provider-specific API key aliases before NED_API_KEY fallback", () => {
    const google = resolveModelAndAuth("google/gemini-2.5-flash", {
      env: {
        GEMINI_API_KEY: "gem-key",
        GOOGLE_API_KEY: "goog-key",
        NED_API_KEY: "ned-key",
      },
    });
    expect(google.apiKey).toBe("gem-key");

    const fallback = resolveModelAndAuth("openai/gpt-4.1", {
      env: { NED_API_KEY: "ned-fallback" },
    });
    expect(fallback.apiKey).toBe("ned-fallback");
  });

  test("uses compatible_base_url only for compatible provider and ignores runtime BASE_URL env", () => {
    const compatible = resolveModelAndAuth("compatible/local-qwen", {
      compatibleBaseUrl: "https://persisted.compatible.example/v1",
      env: {
        COMPATIBLE_API_KEY: "sk-secret",
        COMPATIBLE_BASE_URL: "https://ignored-env.example/v1",
        NED_BASE_URL: "https://ignored-ned.example/v1",
      },
    });
    expect(compatible.baseUrl).toBe("https://persisted.compatible.example/v1");

    const openai = resolveModelAndAuth("openai/gpt-4.1", {
      compatibleBaseUrl: "https://persisted.compatible.example/v1",
      env: {
        OPENAI_API_KEY: "sk-secret",
        OPENAI_BASE_URL: "https://ignored-env.example/v1",
      },
    });
    expect(openai.baseUrl).toBe("https://api.openai.com/v1");
  });

  test("fails before request on missing key or unsupported provider without leaking secrets", () => {
    expect(() =>
      resolveModelAndAuth("openai/gpt-4.1", {
        env: {},
      }),
    ).toThrow(/Missing credentials for provider "openai"/);

    const secret = "sk-very-secret-token-12345";
    expect(() =>
      resolveModelAndAuth("customprovider/my-model", {
        env: { CUSTOMPROVIDER_API_KEY: secret },
      }),
    ).toThrow(/Unsupported provider "customprovider"/);

    try {
      resolveModelAndAuth("customprovider/my-model", {
        env: { CUSTOMPROVIDER_API_KEY: secret },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
    }
  });
});
