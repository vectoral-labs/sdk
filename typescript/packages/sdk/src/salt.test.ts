import { describe, it, expect, afterEach, beforeEach } from "vitest";
import {
  resolveFingerprintConfig,
  generateSalt,
  suggestSaltId,
  MIN_SALT_LENGTH,
} from "./salt.js";
import { VectoralConfigError } from "./errors.js";

const GOOD_SALT = "9f".repeat(20);

const clearEnv = () => {
  delete process.env.VECTORAL_FINGERPRINT_SALT;
  delete process.env.VECTORAL_FINGERPRINT_SALT_ID;
};
beforeEach(clearEnv);
afterEach(() => {
  delete process.env.VECTORAL_FINGERPRINT_SALT;
  delete process.env.VECTORAL_FINGERPRINT_SALT_ID;
});

describe("resolveFingerprintConfig", () => {
  it("is inert when not enabled", () => {
    expect(resolveFingerprintConfig({ enabled: false }).config).toBeNull();
  });

  it("is unsalted by default", () => {
    const { config, warnings } = resolveFingerprintConfig(undefined);
    expect(config).toEqual({ shareGlobal: false, warnOnMissingText: false });
    expect(warnings).toEqual([]);
  });

  it("throws only for shareGlobal without enabled", () => {
    expect(() => resolveFingerprintConfig({ enabled: false, shareGlobal: true })).toThrow(
      VectoralConfigError,
    );
  });

  it("falls back to the environment", () => {
    process.env.VECTORAL_FINGERPRINT_SALT = GOOD_SALT;
    process.env.VECTORAL_FINGERPRINT_SALT_ID = "s_2026_09";
    const { config, warnings } = resolveFingerprintConfig({ enabled: true });
    expect(config).toEqual({
      salt: GOOD_SALT,
      saltId: "s_2026_09",
      shareGlobal: false,
      warnOnMissingText: true,
    });
    expect(warnings).toEqual([]);
  });

  it("disables with a warning when enabled:true resolves no salt", () => {
    for (const fp of [
      { enabled: true },
      { enabled: true, salt: undefined, saltId: undefined },
      { salt: "", saltId: "" },
      { salt: undefined, saltId: undefined },
    ] as const) {
      const { config, warnings } = resolveFingerprintConfig(fp);
      expect(config).toBeNull();
      expect(warnings[0]).toMatch(/Prompt fingerprinting is disabled/);
    }
  });

  it("treats an env var set to empty as intent to use a salt", () => {
    process.env.VECTORAL_FINGERPRINT_SALT = "";
    expect(resolveFingerprintConfig(undefined).config).toBeNull();
  });

  it("rejects a reserved vectoral: saltId", () => {
    for (const saltId of ["vectoral:unsalted-v1", "vectoral:foo"]) {
      const { config, warnings } = resolveFingerprintConfig({ salt: GOOD_SALT, saltId });
      expect(config).toBeNull();
      expect(warnings[0]).toMatch(/vectoral:/);
    }
  });

  it("matches the server: only the exact lowercase vectoral: prefix is reserved", () => {
    for (const saltId of ["Vectoral:x", "VECTORAL:x", "vectoral-x", "my-vectoral:x"]) {
      const { config, warnings } = resolveFingerprintConfig({ salt: GOOD_SALT, saltId });
      expect(config).not.toBeNull();
      expect(warnings).toEqual([]);
    }
  });

  it("disables with a warning when only one of salt and saltId is given", () => {
    const { config, warnings } = resolveFingerprintConfig({ salt: GOOD_SALT });
    expect(config).toBeNull();
    expect(warnings[0]).toMatch(/not both set/);
  });

  it("rejects a short salt", () => {
    const { config, warnings } = resolveFingerprintConfig({
      enabled: true,
      salt: "abc123",
      saltId: "s1",
    });
    expect(config).toBeNull();
    expect(warnings[0]).toMatch(new RegExp(`${MIN_SALT_LENGTH}`));
  });

  it("rejects a well-known placeholder salt", () => {
    const { config, warnings } = resolveFingerprintConfig({
      enabled: true,
      salt: "ChangeMe",
      saltId: "s1",
    });
    expect(config).toBeNull();
    expect(warnings[0]).toMatch(/placeholder/);
  });
});

describe("generateSalt", () => {
  it("produces 64 hex chars, above the minimum length", () => {
    const s = generateSalt();
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(s.length).toBeGreaterThanOrEqual(MIN_SALT_LENGTH);
  });

  it("does not repeat", () => {
    expect(generateSalt()).not.toBe(generateSalt());
  });

  it("is accepted by the resolver", () => {
    const { config } = resolveFingerprintConfig({
      enabled: true,
      salt: generateSalt(),
      saltId: suggestSaltId(),
    });
    expect(config).not.toBeNull();
  });
});

describe("suggestSaltId", () => {
  it("formats the UTC year and month, then a random suffix", () => {
    expect(suggestSaltId(new Date("2026-09-15T00:00:00Z"))).toMatch(/^s_2026_09_[0-9a-f]{4}$/);
    expect(suggestSaltId(new Date("2026-01-01T00:00:00Z"))).toMatch(/^s_2026_01_[0-9a-f]{4}$/);
  });

  it("gives different ids for salts made in the same month", () => {
    const ids = new Set(Array.from({ length: 20 }, () => suggestSaltId()));
    expect(ids.size).toBeGreaterThan(1);
  });

  it("is never a reserved id", () => {
    expect(suggestSaltId().startsWith("vectoral:")).toBe(false);
  });
});
