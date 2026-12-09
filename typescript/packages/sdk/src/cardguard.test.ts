import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { guardAccount, guardContext, looksLikeCardNumber } from "./cardguard.js";
import type { AccountBlock, AccountContextBlock } from "./resources/inference.js";

interface Vector {
  input: string;
  flagged: boolean;
  why: string;
}

const vectors: Vector[] = JSON.parse(
  readFileSync(new URL("./testdata/cardguard_vectors.json", import.meta.url), "utf8"),
);

const PAN = "4111 1111 1111 1111";

describe("looksLikeCardNumber vectors", () => {
  it("has both flagged and passing vectors", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(40);
    expect(vectors.some((v) => v.flagged)).toBe(true);
    expect(vectors.some((v) => !v.flagged)).toBe(true);
  });

  for (const v of vectors) {
    it(`${v.flagged ? "flags" : "passes"}: ${v.why}`, () => {
      expect(looksLikeCardNumber(v.input)).toBe(v.flagged);
    });
  }
});

describe("guardAccount", () => {
  it("returns clean input unchanged and warns about nothing", () => {
    const account: AccountBlock = {
      subscription_tier: "pro",
      context: {
        plan_type: "trial",
        trial_credit_remaining: 3.2,
        customer_risk_hints: [{ type: "resale", level: "low", note: "ok" }],
      },
    };
    const g = guardAccount(account);
    expect(g.warnings).toEqual([]);
    expect(g.account).toEqual(account);
  });

  it("scans account members other than context and subscription_tier", () => {
    const account = {
      first_seen: "2026-01-02T03:04:05Z",
      card_number: "4242424242424242",
      extra: { note: "pay 4242 4242 4242 4242" },
      "4242424242424242": "x",
      context: { plan_type: "paid" },
    } as unknown as AccountBlock;
    const g = guardAccount(account);
    expect(g.account).toEqual({
      first_seen: "2026-01-02T03:04:05Z",
      extra: {},
      context: { plan_type: "paid" },
    });
    expect(g.warnings.map((w) => w.field).sort()).toEqual([
      "account.[removed: possible_card_number]",
      "account.card_number",
      "account.extra.note",
    ].sort());
    expect(JSON.stringify(g)).not.toContain("4242");
  });

  it.each(["context", "Context", "CONTEXT"])(
    "never sends [] hints that the guard itself emptied (%s)",
    (key) => {
      const account = JSON.parse(
        `{"${key}":{"customer_risk_hints":["4242424242424242"]}}`,
      ) as AccountBlock;
      const g = guardAccount(account);
      expect(JSON.stringify(g.account)).not.toContain("customer_risk_hints");
      expect(JSON.stringify(g.account)).not.toContain("4242");
      expect(g.warnings).toHaveLength(1);
    },
  );

  it("still sends an explicit [] hints list under a mis-cased context, as `context`", () => {
    const account = { Context: { customer_risk_hints: [] } } as unknown as AccountBlock;
    expect(guardAccount(account).account).toEqual({ context: { customer_risk_hints: [] } });
  });

  it("sends one context, the last mis-cased copy as the server reads it, guarded", () => {
    const account = JSON.parse(
      '{"context":{"plan_type":"pro"},"CONTEXT":{"trust_label":"4242424242424242"}}',
    ) as AccountBlock;
    const g = guardAccount(account);
    expect(g.account).toEqual({ context: {} });
    expect(g.warnings).toEqual([{ field: "account.context.trust_label", reason: "possible_card_number" }]);
  });

  it("passes undefined through", () => {
    expect(guardAccount(undefined)).toEqual({ account: undefined, warnings: [] });
  });

  it("drops a flagged subscription_tier", () => {
    const g = guardAccount({ subscription_tier: PAN, first_seen: "2026-01-01T00:00:00Z" });
    expect(g.account).toEqual({ first_seen: "2026-01-01T00:00:00Z" });
    expect(g.warnings).toEqual([
      { field: "account.subscription_tier", reason: "possible_card_number" },
    ]);
  });

  it("drops flagged scalar context fields", () => {
    const g = guardAccount({
      context: { trust_label: PAN, plan_type: PAN, card_country: "US" },
    });
    expect(g.account?.context).toEqual({ card_country: "US" });
    expect(g.warnings.map((w) => w.field).sort()).toEqual([
      "account.context.plan_type",
      "account.context.trust_label",
    ]);
  });

  it("drops only the note of a hint, keeping the hint", () => {
    const g = guardAccount({
      context: {
        customer_risk_hints: [
          { type: "card_testing", level: "medium" },
          { type: "resale", level: "high", note: `paid with ${PAN}` },
        ],
      },
    });
    expect(g.account?.context?.customer_risk_hints).toEqual([
      { type: "card_testing", level: "medium" },
      { type: "resale", level: "high" },
    ]);
    expect(g.warnings).toEqual([
      {
        field: "account.context.customer_risk_hints[1].note",
        reason: "possible_card_number",
      },
    ]);
  });

  it("drops a whole hint whose type is flagged, keeping original indexes in paths", () => {
    const g = guardAccount({
      context: {
        customer_risk_hints: [
          { type: "resale", level: "low" },
          { type: PAN, level: "high" },
          { type: "other", level: "low", note: PAN },
        ],
      },
    });
    expect(g.account?.context?.customer_risk_hints).toEqual([
      { type: "resale", level: "low" },
      { type: "other", level: "low" },
    ]);
    expect(g.warnings.map((w) => w.field)).toEqual([
      "account.context.customer_risk_hints[1].type",
      "account.context.customer_risk_hints[2].note",
    ]);
  });

  it("omits the hints field when every hint was dropped, since [] withdraws them all", () => {
    const g = guardAccount({
      context: { customer_risk_hints: [{ type: PAN, level: "high" }] },
    });
    expect(g.account?.context).toEqual({});
    expect("customer_risk_hints" in (g.account?.context ?? {})).toBe(false);
  });

  it("keeps an explicit [] (withdraw) untouched", () => {
    const g = guardAccount({ context: { customer_risk_hints: [] } });
    expect(g.account?.context).toEqual({ customer_risk_hints: [] });
    expect(g.warnings).toEqual([]);
  });

  it("drops the whole identifier when its value is flagged or digits-only", () => {
    const flagged = guardAccount({
      context: {
        customer_scoped_payment_identifier: { provider: "stripe", value: PAN },
      },
    });
    expect(flagged.account?.context).toEqual({});
    expect(flagged.warnings).toEqual([
      {
        field: "account.context.customer_scoped_payment_identifier.value",
        reason: "possible_card_number",
      },
    ]);

    const digits = guardAccount({
      context: {
        // Not Luhn-valid or in range, but no accepted provider issues all digits.
        customer_scoped_payment_identifier: { provider: "stripe", value: "12345678" },
      },
    });
    expect(digits.account?.context).toEqual({});
    expect(digits.warnings).toEqual([
      {
        field: "account.context.customer_scoped_payment_identifier.value",
        reason: "possible_card_number",
      },
    ]);
  });

  it("accepts alphanumeric identifier values, including an Adyen alias", () => {
    const context: AccountContextBlock = {
      customer_scoped_payment_identifier: { provider: "adyen", value: "A411111111111111" },
    };
    const g = guardAccount({ context });
    expect(g.warnings).toEqual([]);
    expect(g.account?.context).toEqual(context);
  });

  it("does not treat value_sha256 as an all-digits value", () => {
    const context: AccountContextBlock = {
      customer_scoped_payment_identifier: {
        provider: "stripe",
        value_sha256: "1".repeat(64),
      },
    };
    expect(guardAccount({ context }).warnings).toEqual([]);
  });

  it("drops a flagged PAR and a flagged member of an unknown object", () => {
    const g = guardAccount({
      context: {
        issuer_payment_account_reference: "4111111111111111",
        extra_card_facts: { bin: "424242", last4: "4242", network: PAN },
      },
    } as AccountBlock);
    expect(g.account?.context).toEqual({
      extra_card_facts: { bin: "424242", last4: "4242" },
    });
    expect(g.warnings.map((w) => w.field).sort()).toEqual([
      "account.context.extra_card_facts.network",
      "account.context.issuer_payment_account_reference",
    ]);
  });

  it("guards a descriptor-shaped object like any unknown member", () => {
    const g = guardAccount({
      context: {
        card_descriptor: { bin: "4111111111111111", last4: "1111", exp_month: 1, exp_year: 2030 },
      },
    } as AccountBlock);
    expect(g.account?.context).toEqual({
      card_descriptor: { last4: "1111", exp_month: 1, exp_year: 2030 },
    });
    expect(g.warnings[0]).toEqual({
      field: "account.context.card_descriptor.bin",
      reason: "possible_card_number",
    });
  });

  it("scans an integer PAN passed as a number", () => {
    const g = guardAccount({
      context: { trial_credit_remaining: 4111111111111111 as number },
    });
    expect(g.account?.context).toEqual({});
    expect(g.warnings).toHaveLength(1);
  });

  it("scans float and negative number leaves by their JSON text", () => {
    for (const n of [4111111111111111.0, -4111111111111111, 4111111111111111.5]) {
      const g = guardAccount({ context: { trial_credit_remaining: n } });
      expect(g.account?.context).toEqual({});
      expect(g.warnings).toEqual([
        { field: "account.context.trial_credit_remaining", reason: "possible_card_number" },
      ]);
    }
    const ok = guardAccount({ context: { trial_credit_remaining: 12.5 } });
    expect(ok.warnings).toHaveLength(0);
  });

  it("never puts the suspected value in a warning", () => {
    const g = guardAccount({
      subscription_tier: PAN,
      context: { trust_label: PAN, customer_risk_hints: [{ type: "x", level: "low", note: PAN }] },
    });
    expect(JSON.stringify(g.warnings)).not.toMatch(/4111/);
  });

  it("does not mutate the caller's object", () => {
    const account: AccountBlock = {
      subscription_tier: PAN,
      context: {
        trust_label: PAN,
        customer_scoped_payment_identifier: { provider: "stripe", value: PAN },
        customer_risk_hints: [{ type: "resale", level: "high", note: PAN }],
      },
    };
    const before = JSON.stringify(account);
    guardAccount(account);
    expect(JSON.stringify(account)).toBe(before);
  });
});

describe("guardContext", () => {
  it("uses bare paths when given an empty root", () => {
    const g = guardContext(
      { customer_risk_hints: [{ type: "resale", level: "low", note: PAN }] },
      "",
    );
    expect(g.warnings).toEqual([
      { field: "customer_risk_hints[0].note", reason: "possible_card_number" },
    ]);
  });
});

describe("card numbers inside separated runs", () => {
  const a = "4111111111111111";
  const b = "5555555555554444";

  it.each([
    [`${a} ${b}`, "one space"],
    [`${a}-${a}`, "one dash"],
  ])("flags two numbers joined by %s", (input) => {
    expect(looksLikeCardNumber(input)).toBe(true);
  });

  it("flags a card number with a stray group beside it, at any run length", () => {
    expect(looksLikeCardNumber("9 4242 4242 4242 4242")).toBe(true);
    expect(looksLikeCardNumber("4242 4242 4242 4242 9")).toBe(true);
  });

  it("passes grouped order and phone-style numbers with no Luhn-valid span", () => {
    expect(looksLikeCardNumber("2026-1207-0001-2345")).toBe(false);
    expect(looksLikeCardNumber("4155 5501 3220 4812")).toBe(false);
  });

  it("an alias glued to a letter shields only its own group", () => {
    expect(looksLikeCardNumber(`A378282246310005 ${a}`)).toBe(true);
    expect(looksLikeCardNumber("A378282246310005 12345")).toBe(false);
  });

  it("treats only ASCII letters as shielding", () => {
    expect(looksLikeCardNumber(`é${a}`)).toBe(true);
    expect(looksLikeCardNumber(`${a}é`)).toBe(true);
  });

  it("drops the field in a body and warns", () => {
    const g = guardAccount({
      context: { customer_risk_hints: [{ type: "resale", level: "low", note: `${a}-${b}` }] },
    });
    expect(g.account?.context?.customer_risk_hints).toEqual([{ type: "resale", level: "low" }]);
    expect(g.warnings).toEqual([
      { field: "account.context.customer_risk_hints[0].note", reason: "possible_card_number" },
    ]);
  });

  it("still passes timestamps, Adyen aliases and an unseparated long run", () => {
    expect(looksLikeCardNumber("1733400000000 1733400000001")).toBe(false);
    expect(looksLikeCardNumber("A411111111111111 A411111111111111")).toBe(false);
    expect(looksLikeCardNumber(a + a)).toBe(false);
  });
});

describe("hostile shapes", () => {
  const RAW = "4242424242424242";
  const REDACTED = "[removed: possible_card_number]";
  const asAcct = (a: unknown) => a as AccountBlock;

  it("drops an object member whose key is a card number, and never spells the key in the path", () => {
    const g = guardAccount(asAcct({ context: { cards: { [RAW]: { exp: "12/29" } } } }));
    expect(g.account?.context).toEqual({ cards: {} });
    expect(g.warnings).toEqual([
      { field: `account.context.cards.${REDACTED}`, reason: "possible_card_number" },
    ]);
    expect(JSON.stringify(g)).not.toContain(RAW);
  });

  it("drops a flagged top-level context key and a flagged key beside a flagged value", () => {
    const g = guardAccount(asAcct({ context: { [RAW]: RAW, ok: true } }));
    expect(g.account?.context).toEqual({ ok: true });
    expect(g.warnings).toHaveLength(1);
    expect(JSON.stringify(g.warnings)).not.toContain(RAW);
  });

  it("drops a flagged key in a bare context, with the redaction as the whole path", () => {
    const g = guardContext({ [RAW]: true } as unknown as AccountContextBlock, "");
    expect(g.context).toEqual({});
    expect(g.warnings).toEqual([{ field: REDACTED, reason: "possible_card_number" }]);
  });

  it("scans a string context as a value instead of spreading it into digits", () => {
    const g = guardAccount(asAcct({ context: RAW }));
    expect(g.account && "context" in g.account).toBe(false);
    expect(g.warnings).toEqual([{ field: "account.context", reason: "possible_card_number" }]);
    const clean = guardAccount(asAcct({ context: "hello" }));
    expect(clean.account?.context).toBe("hello");
  });

  it("walks an array context with server-style paths", () => {
    const g = guardAccount(asAcct({ context: [{ note: RAW }, "ok"] }));
    expect(g.account?.context).toEqual([{}, "ok"]);
    expect(g.warnings).toEqual([{ field: "account.context[0].note", reason: "possible_card_number" }]);
  });

  it("scans subscription_tier whatever its type", () => {
    for (const tier of [[RAW], { n: RAW }]) {
      const g = guardAccount(asAcct({ subscription_tier: tier }));
      expect(JSON.stringify(g.account)).not.toContain(RAW);
      expect(g.warnings).toHaveLength(1);
    }
  });

  it("sends context null unchanged and does not throw", () => {
    const g = guardAccount(asAcct({ context: null }));
    expect(g.account).toEqual({ context: null });
    expect(g.warnings).toEqual([]);
    expect(guardContext(null as unknown as AccountContextBlock, "context").context).toBeNull();
  });

  it("walks arrays inside a generic context field", () => {
    const g = guardAccount(asAcct({ context: { trust_label: ["fine", RAW, ["x", RAW]] } }));
    expect(g.account?.context).toEqual({ trust_label: ["fine", ["x"]] });
    expect(g.warnings.map((w) => w.field)).toEqual([
      "account.context.trust_label[1]",
      "account.context.trust_label[2][1]",
    ]);
  });
});

describe("what JSON.stringify sends", () => {
  const RAW = "4242424242424242";
  const wireOf = (x: unknown) => JSON.stringify(x);
  const guard = (a: unknown) => guardAccount(a as AccountBlock);

  it("J1 a boxed String is scanned as the string it sends", () => {
    const g = guard({ context: { plan_type: new String(RAW) } });
    expect(wireOf(g.account)).not.toContain("4242");
    expect(g.warnings).toEqual([{ field: "account.context.plan_type", reason: "possible_card_number" }]);
  });

  it("J2 an object with toJSON is scanned by what it returns", () => {
    const g = guard({ context: { note: { toJSON: () => RAW } } });
    expect(wireOf(g.account)).not.toContain(RAW);
    expect(g.warnings.map((w) => w.field)).toEqual(["account.context.note"]);
  });

  it("J3 a class instance with a private field sends what JSON sends", () => {
    class Card {
      #pan = RAW;
      toJSON() { return {}; }
    }
    const g = guard({ context: { card: new Card() } });
    expect(wireOf(g.account)).not.toContain(RAW);
    expect(g.warnings).toEqual([]);
  });

  it("J4 a boxed String subscription_tier is scanned", () => {
    const g = guard({ subscription_tier: new String(RAW) });
    expect(wireOf(g.account)).not.toContain("4242");
    expect(g.warnings).toEqual([{ field: "account.subscription_tier", reason: "possible_card_number" }]);
  });

  it("J5 a context with toJSON is scanned by what it returns", () => {
    const g = guard({ context: { toJSON: () => ({ note: RAW }) } });
    expect(wireOf(g.account)).not.toContain(RAW);
    expect(g.warnings.map((w) => w.field)).toEqual(["account.context.note"]);
  });

  it("guardContext scans the wire form too", () => {
    const g = guardContext({ note: { toJSON: () => RAW } } as unknown as AccountContextBlock, "");
    expect(wireOf(g.context)).not.toContain(RAW);
    expect(g.warnings).toEqual([{ field: "note", reason: "possible_card_number" }]);
  });

  it("keeps a __proto__ key as data", () => {
    const g = guard(JSON.parse('{"context":{"__proto__":{"a":1},"ok":true}}'));
    expect(Object.keys(g.account!.context as object).sort()).toEqual(["__proto__", "ok"]);
    expect(Object.getPrototypeOf(g.account!.context)).toBe(Object.prototype);
  });

  it("does not change what a plain object sends", () => {
    const account = { subscription_tier: "pro", context: { plan_type: "trial", n: [1, { a: null }] } };
    expect(guard(account).account).toEqual(account);
  });
});
