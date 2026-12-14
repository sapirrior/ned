import { describe, expect, test } from "bun:test";
import {
  resolveApiConfig,
  resolveApiToken,
} from "../../../src/channels/api/ApiConfig.ts";

describe("ApiConfig", () => {
  test("returns undefined when neither slice nor API env vars are set", () => {
    expect(resolveApiConfig(undefined, {})).toBeUndefined();
  });

  test("bootstraps defaults when NED_API_TOKEN is present", () => {
    const config = resolveApiConfig(undefined, {
      NED_API_TOKEN: "a".repeat(32),
      NED_API_ALLOWED_HOSTS: "ned.example.com, localhost:8787",
      NED_API_ALLOWED_ORIGINS: "https://app.example.com",
    });
    expect(config).toEqual({
      host: "127.0.0.1",
      port: 8787,
      command_prefix: "!",
      allowed_hosts: ["ned.example.com", "localhost:8787"],
      allowed_origins: ["https://app.example.com"],
      max_file_bytes: 25 * 1024 * 1024,
    });
  });

  test("rejects unknown keys and invalid ports", () => {
    expect(() => resolveApiConfig({ port: 99999 }, {})).toThrow();
    expect(() => resolveApiConfig({ extra_field: true }, {})).toThrow();
  });

  test("enforces minimum 32-character NED_API_TOKEN", () => {
    expect(() => resolveApiToken({})).toThrow("Missing NED_API_TOKEN");
    expect(() => resolveApiToken({ NED_API_TOKEN: "short" })).toThrow(
      "at least 32 characters",
    );
    expect(resolveApiToken({ NED_API_TOKEN: "x".repeat(32) })).toBe(
      "x".repeat(32),
    );
  });
});
