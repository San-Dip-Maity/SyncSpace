import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuthSecret } from "@/lib/auth/secret";

describe("getAuthSecret", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns the configured secret", () => {
    vi.stubEnv("AUTH_SECRET", "a-private-value-that-is-long-enough-to-use");
    expect(new TextDecoder().decode(getAuthSecret())).toBe("a-private-value-that-is-long-enough-to-use");
  });

  it.each([
    ["missing", ""],
    ["too short", "short"],
    ["published in the repository", "syncspace-super-secure-production-secret-key-32-chars-min"],
  ])("throws when the secret is %s", (_case, value) => {
    vi.stubEnv("AUTH_SECRET", value);
    expect(() => getAuthSecret()).toThrow(/AUTH_SECRET/);
  });
});
