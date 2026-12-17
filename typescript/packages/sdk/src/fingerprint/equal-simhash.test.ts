import { describe, it, expect, vi } from "vitest";

// Force every SimHash to the same value, so the salted simhash equals the
// global one. No real prompt does this, which is why it needs a mock.
vi.mock("./similarity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./similarity.js")>();
  return { ...actual, simHash64: () => 0x1234n };
});

import { promptFingerprintBlock } from "./index.js";

const text = "please summarize the quarterly report for the finance team today";
const salt = "0123456789abcdef0123456789abcdef";

describe("simhash_global guard, with every SimHash forced equal", () => {
  it("a salted block with shareGlobal omits simhash_global when it would equal simhash", () => {
    const block = promptFingerprintBlock(text, { salt, saltId: "acme-2026-09", shareGlobal: true });
    expect(block).toBeDefined();
    expect(block!.simhash).toBe("0000000000001234");
    expect(block).not.toHaveProperty("simhash_global");
  });

  it("the unsalted block still carries simhash_global equal to simhash", () => {
    const block = promptFingerprintBlock(text);
    expect(block!.simhash).toBe("0000000000001234");
    expect(block!.simhash_global).toBe(block!.simhash);
  });
});
