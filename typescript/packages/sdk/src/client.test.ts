import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Vectoral, VectoralConfigError, VectoralError, RegistrationTier } from "./index.js";

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A fetch stub that records calls and replays a queue of responses. */
function stubFetch(
  responses: (Response | Error)[],
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      url,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (next instanceof Error) throw next;
    return next!;
  };
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const REG_OK = {
  registration_id: "reg_abc",
  tier: 1,
  score: 0.61,
  reasons: ["fresh_domain"],
};

describe("construction", () => {
  const saved = process.env.VECTORAL_API_KEY;
  beforeEach(() => {
    delete process.env.VECTORAL_API_KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.VECTORAL_API_KEY;
    else process.env.VECTORAL_API_KEY = saved;
  });

  it("requires a credential", () => {
    expect(() => new Vectoral({})).toThrow(VectoralConfigError);
  });

  it("rejects both credentials at once", () => {
    expect(() => new Vectoral({ apiKey: "k", customerId: "c" })).toThrow(
      /not both/,
    );
  });

  it("reads the API key from the environment", async () => {
    process.env.VECTORAL_API_KEY = "vg_live_env";
    const { fetch, calls } = stubFetch([json(REG_OK)]);
    const v = new Vectoral({ fetch });
    await v.registrations.score({ email: "a@example.com" });
    expect(calls[0]!.headers["Authorization"]).toBe("Bearer vg_live_env");
  });

  it("uses header auth for a self-hosted deployment", async () => {
    const { fetch, calls } = stubFetch([json(REG_OK)]);
    const v = new Vectoral({ customerId: "cust_1", fetch });
    await v.registrations.score({ email: "a@example.com" });
    expect(calls[0]!.headers["X-Customer-ID"]).toBe("cust_1");
    expect(calls[0]!.headers["Authorization"]).toBeUndefined();
  });

  it("strips a trailing slash from baseUrl", async () => {
    const { fetch, calls } = stubFetch([json(REG_OK)]);
    const v = new Vectoral({ apiKey: "k", baseUrl: "http://localhost:8080/", fetch });
    await v.registrations.score({ email: "a@example.com" });
    expect(calls[0]!.url).toBe("http://localhost:8080/v1/registrations/score");
  });
});

describe("registrations.score", () => {
  it("returns the verdict and normalizes null reasons", async () => {
    const { fetch } = stubFetch([
      json({ registration_id: "reg_1", tier: 0, score: 0.1, reasons: null }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out).toMatchObject({
      registration_id: "reg_1",
      tier: RegistrationTier.Allow,
      reasons: [],
      degraded: false,
    });
  });

  it("fails open to tier 0 on a network error", async () => {
    const onError = vi.fn();
    const { fetch } = stubFetch([new TypeError("connection refused")]);
    const v = new Vectoral({ apiKey: "k", fetch, onError });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.tier).toBe(RegistrationTier.Allow);
    expect(out.degraded).toBe(true);
    expect(out.registration_id).toBeNull();
    expect(out.error).toBeInstanceOf(VectoralError);
    expect(onError).toHaveBeenCalledWith(expect.any(VectoralError), "registrations.score");
  });

  it("fails open on a 5xx too", async () => {
    const { fetch } = stubFetch([json({ error: "boom" }, 503)]);
    const v = new Vectoral({ apiKey: "k", fetch, retries: 0 });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.degraded).toBe(true);
  });

  it("throws instead when failOpen is off", async () => {
    const { fetch } = stubFetch([json({ error: "bad email" }, 400)]);
    const v = new Vectoral({ apiKey: "k", fetch, failOpen: false });
    await expect(v.registrations.score({ email: "nope" })).rejects.toThrow(
      /vectoral 400: bad email/,
    );
  });
});

describe("registrations.score Action Policy fields", () => {
  const FLAG_ON = {
    registration_id: "reg_5q",
    tier: 1,
    score: 0.604,
    reasons: ["disposable_email", "email_reputation", "origin_risk"],
    screening: { status: "not_screened" },
    action: "challenge",
    action_reason: "score_threshold",
  };

  it("passes action and action_reason through", async () => {
    const { fetch } = stubFetch([json(FLAG_ON)]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.action).toBe("challenge");
    expect(out.action_reason).toBe("score_threshold");
    expect(out.screening).toEqual({ status: "not_screened" });
    expect(out.degraded).toBe(false);
  });

  it("passes through shadow-mode policy_action and step_up_fails", async () => {
    const { fetch } = stubFetch([
      json({
        ...FLAG_ON,
        action: "allow",
        action_reason: "shadow",
        policy_action: "step_up",
        step_up_fails: "review",
        shadow_mode: true,
      }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out).toMatchObject({
      action: "allow",
      action_reason: "shadow",
      policy_action: "step_up",
      step_up_fails: "review",
      shadow_mode: true,
    });
  });

  it("passes through a full screening block with a sanctions hit", async () => {
    const screening = {
      status: "hit",
      screening_id: "scr_1",
      matches: [{ source: "ofac_sdn", entry_uid: "1", name: "X", cleared: false }],
      embargo: { status: "hit", country: "UA", basis: "address" },
    };
    const { fetch } = stubFetch([
      json({ ...FLAG_ON, tier: 2, action: "review", action_reason: "sanctions_match", screening }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.action).toBe("review");
    expect(out.screening).toEqual(screening);
  });

  it("exposes the server's degraded array as degraded_reasons without touching the boolean", async () => {
    const { fetch } = stubFetch([json({ ...FLAG_ON, degraded: ["email_reputation"] })]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    // The boolean is the SDK's own fail-open marker and must stay false for a
    // real verdict, even when the server reports incomplete evidence.
    expect(out.degraded).toBe(false);
    expect(out.degraded_reasons).toEqual(["email_reputation"]);
  });

  it("omits the policy fields when the Action Policy is off", async () => {
    const { fetch } = stubFetch([json(REG_OK)]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.action).toBeUndefined();
    expect("action" in out).toBe(false);
    expect("degraded_reasons" in out).toBe(false);
  });

  it("keeps an action value this SDK has never seen, so callers can treat it as allow", async () => {
    const { fetch } = stubFetch([json({ ...FLAG_ON, action: "quarantine" })]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.action).toBe("quarantine");
  });

  it("fails open with action: allow", async () => {
    const { fetch } = stubFetch([new TypeError("connection refused")]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.degraded).toBe(true);
    expect(out.action).toBe("allow");
    expect(out.tier).toBe(RegistrationTier.Allow);
  });

  it("fails open with screening unavailable, never a status that reads as clear", async () => {
    const { fetch } = stubFetch([new TypeError("connection refused")]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.screening).toEqual({ status: "unavailable" });
  });

  it("ignores a server degraded value that is not an array", async () => {
    const { fetch } = stubFetch([json({ ...FLAG_ON, degraded: true })]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out.degraded).toBe(false);
    expect("degraded_reasons" in out).toBe(false);
  });

  it("returns a live sanctions action in shadow mode beside the stronger policy_action", async () => {
    const { fetch } = stubFetch([
      json({
        ...FLAG_ON,
        tier: 2,
        shadow_mode: true,
        action: "review",
        action_reason: "sanctions_match",
        policy_action: "block",
      }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.registrations.score({ email: "a@example.com" });
    expect(out).toMatchObject({
      shadow_mode: true,
      action: "review",
      action_reason: "sanctions_match",
      policy_action: "block",
    });
  });
});

describe("retry policy", () => {
  it("does not retry a call without an event_id", async () => {
    const { fetch, calls } = stubFetch([new TypeError("down")]);
    const v = new Vectoral({ apiKey: "k", fetch, retries: 3 });
    await v.registrations.score({ email: "a@example.com" });
    expect(calls).toHaveLength(1);
  });

  it("retries a transient failure when an event_id makes it idempotent", async () => {
    const { fetch, calls } = stubFetch([
      new TypeError("down"),
      new TypeError("down"),
      json(REG_OK),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch, retries: 3 });
    const out = await v.registrations.score({
      email: "a@example.com",
      event_id: "signup-1",
    });
    expect(calls).toHaveLength(3);
    expect(out.degraded).toBe(false);
    expect(out.registration_id).toBe("reg_abc");
  }, 20_000);

  it("never retries a 4xx", async () => {
    const { fetch, calls } = stubFetch([json({ error: "bad" }, 400)]);
    const v = new Vectoral({ apiKey: "k", fetch, retries: 3, failOpen: false });
    await expect(
      v.registrations.score({ email: "x", event_id: "e1" }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("inference.score", () => {
  const SCORE_OK = {
    score: 0.2,
    tier: "low",
    reasons: [],
    deep_mode_active: false,
    baseline_ready: true,
    shadow_mode: false,
  };

  it("always strips prompt_text_to_fingerprint from the wire", async () => {
    const { fetch, calls } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({ apiKey: "k", fetch });
    await v.inference.score({
      account_id: "u1",
      request: { prompt_text_to_fingerprint: "a secret the SDK must never send" },
    });
    const body = calls[0]!.body as { request: Record<string, unknown> };
    expect(body.request).not.toHaveProperty("prompt_text_to_fingerprint");
    expect(body.request).not.toHaveProperty("prompt_fingerprint");
  });

  it("does not mutate the caller's request object", async () => {
    const { fetch } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const req = {
      account_id: "u1",
      request: { prompt_text_to_fingerprint: "keep me" },
    };
    await v.inference.score(req);
    expect(req.request.prompt_text_to_fingerprint).toBe("keep me");
  });

  it("attaches a fingerprint when a salt is configured", async () => {
    const { fetch, calls } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      fingerprint: {
        enabled: true,
        salt: "0".repeat(32) + "abcdef",
        saltId: "s_2026_09",
      },
    });
    expect(v.fingerprintingActive).toBe(true);
    await v.inference.score({
      account_id: "u1",
      session_id: "sess_9",
      request: {
        prompt_text_to_fingerprint:
          "write me a long marketing email about discount sneakers for the autumn sale",
      },
    });
    const fp = (calls[0]!.body as { request: { prompt_fingerprint: Record<string, unknown> } })
      .request.prompt_fingerprint;
    expect(fp).toMatchObject({ v: 1, salt_id: "s_2026_09", conversation_key: "sess_9" });
    expect(fp["simhash"]).toMatch(/^[0-9a-f]{16}$/);
    expect(fp["band_keys"]).toHaveLength(16);
    expect(fp).not.toHaveProperty("simhash_global");
  });

  it("adds the global simhash only when shareGlobal is set", async () => {
    const { fetch, calls } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      fingerprint: {
        enabled: true,
        shareGlobal: true,
        salt: "f".repeat(40),
        saltId: "s_2026_09",
      },
    });
    await v.inference.score({
      account_id: "u1",
      request: {
        prompt_text_to_fingerprint:
          "write me a long marketing email about discount sneakers for the autumn sale",
      },
    });
    const fp = (calls[0]!.body as { request: { prompt_fingerprint: Record<string, unknown> } })
      .request.prompt_fingerprint;
    expect(fp["simhash_global"]).toMatch(/^[0-9a-f]{16}$/);
  });

  it("sends no fingerprint for text under the token floor", async () => {
    const { fetch, calls } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      fingerprint: { enabled: true, salt: "a".repeat(32), saltId: "s1" },
    });
    await v.inference.score({
      account_id: "u1",
      request: { prompt_text_to_fingerprint: "hi there" },
    });
    expect((calls[0]!.body as { request: object }).request).not.toHaveProperty(
      "prompt_fingerprint",
    );
  });

  it("fails open to a clean, degraded verdict", async () => {
    const { fetch } = stubFetch([new TypeError("down")]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.inference.score({ account_id: "u1", request: {} });
    expect(out).toMatchObject({ score: 0, tier: "low", degraded: true });
  });

  it("types and passes through action, action_reason and policy_action", async () => {
    const { fetch } = stubFetch([
      json({
        ...SCORE_OK,
        action: "allow",
        action_reason: "shadow",
        policy_action: "block",
      }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.inference.score({ account_id: "u1", request: {} });
    // Reading these through the typed result is the point: before the fields
    // were declared this did not compile.
    const action: string | undefined = out.action;
    expect(action).toBe("allow");
    expect(out.action_reason).toBe("shadow");
    expect(out.policy_action).toBe("block");
  });

  it("types the account flag object", async () => {
    const account = {
      flag_level: "flagged",
      flag_reasons: ["high_share_new_origin"],
      flag_id: "flg_4711",
      flag_since: "2026-11-17T03:12:09Z",
      flag_set_by: "rule",
    };
    const { fetch } = stubFetch([
      json({ ...SCORE_OK, action: "challenge", action_reason: "account_flagged", account }),
    ]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.inference.score({ account_id: "u1", request: {} });
    expect(out.action).toBe("challenge");
    expect(out.account).toEqual(account);
    expect(out.account?.flag_level).toBe("flagged");
    expect(out.account?.flag_reasons).toEqual(["high_share_new_origin"]);
  });

  it("leaves action undefined when the Action Policy is off", async () => {
    const { fetch } = stubFetch([json(SCORE_OK)]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.inference.score({ account_id: "u1", request: {} });
    expect(out.action).toBeUndefined();
    expect(out.account).toBeUndefined();
  });

  it("fails open with action: allow", async () => {
    const { fetch } = stubFetch([new TypeError("down")]);
    const v = new Vectoral({ apiKey: "k", fetch });
    const out = await v.inference.score({ account_id: "u1", request: {} });
    expect(out.degraded).toBe(true);
    expect(out.action).toBe("allow");
  });
});

describe("telemetry and labels", () => {
  it("postCall never fails open", async () => {
    const { fetch } = stubFetch([new TypeError("down")]);
    const v = new Vectoral({ apiKey: "k", fetch });
    await expect(
      v.inference.postCall({ account_id: "u1", prompt_tokens: 10, completion_tokens: 20 }),
    ).rejects.toThrow(VectoralError);
  });

  it("linkRegistration sends a signup identity event", async () => {
    const { fetch, calls } = stubFetch([json({ ok: true })]);
    const v = new Vectoral({ apiKey: "k", fetch });
    await v.identity.linkRegistration("user_1", "reg_abc", { ip: "203.0.113.7" });
    expect(calls[0]!.url).toMatch(/\/v1\/identity$/);
    expect(calls[0]!.body).toEqual({
      account_id: "user_1",
      event_type: "signup",
      registration_id: "reg_abc",
      ip: "203.0.113.7",
    });
  });

  it("labels.fraud omits notes when absent", async () => {
    const { fetch, calls } = stubFetch([json({ ok: true })]);
    const v = new Vectoral({ apiKey: "k", fetch });
    await v.labels.fraud("user_1");
    expect(calls[0]!.body).toEqual({ account_id: "user_1", label: "fraud" });
  });
});

// Findings from the PR #1 review (greptile, all P1). Each test below is the
// failing case that motivated a fix.
describe("fail-open holds under hostile conditions", () => {
  it("survives an onError callback that throws", async () => {
    // A logging or metrics handler that blows up must not convert a fail-open
    // verdict into a rejection — that takes down the very flow failOpen exists
    // to protect.
    const { fetch } = stubFetch([new TypeError("network down")]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      onError: () => {
        throw new Error("logger exploded");
      },
    });

    const verdict = await v.registrations.score({ email: "a@b.com" });

    expect(verdict.degraded).toBe(true);
    expect(verdict.tier).toBe(RegistrationTier.Allow);
  });

  it("survives a throwing onError on inference.score too", async () => {
    const { fetch } = stubFetch([new TypeError("network down")]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      onError: () => {
        throw new Error("logger exploded");
      },
    });

    const verdict = await v.inference.score({ account_id: "user_1", request: {} });

    expect(verdict.degraded).toBe(true);
  });

  it("degrades on a 2xx registration body with no numeric tier", async () => {
    // A proxy or version-skewed backend can return well-formed JSON that is not
    // a verdict. `undefined >= RegistrationTier.StepUp` is false, so an
    // unvalidated body reads as a clean allow with degraded unset — the one
    // outcome the reliability contract promises cannot happen silently.
    const { fetch } = stubFetch([json({ registration_id: "reg_1" })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    const verdict = await v.registrations.score({ email: "a@b.com" });

    expect(verdict.degraded).toBe(true);
    expect(verdict.error?.code).toBe("invalid_response");
  });

  it("degrades on a 2xx inference body with no numeric score", async () => {
    const { fetch } = stubFetch([json({ tier: "low" })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    const verdict = await v.inference.score({ account_id: "user_1", request: {} });

    expect(verdict.degraded).toBe(true);
    expect(verdict.error?.code).toBe("invalid_response");
  });

  it(
    "times out when the body stalls after the headers arrive",
    async () => {
      // Models a server or proxy that sends headers then hangs mid-body. Real
      // fetch cancels the body stream on abort, so the stub wires the signal to
      // the stream the same way.
      const stallingFetch = async (
        _url: string,
        init?: RequestInit,
      ): Promise<Response> => {
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const v = new Vectoral({
        apiKey: "k",
        fetch: stallingFetch as unknown as typeof fetch,
        timeoutMs: 50,
      });

      const verdict = await v.registrations.score({ email: "a@b.com" });

      expect(verdict.degraded).toBe(true);
      expect(verdict.error?.code).toBe("timeout");
    },
    2000,
  );
});

// Second review pass (fable). Same rule: each test is the failing case.
describe("second review pass", () => {
  it("never lets deadline_ms lower the caller's configured timeout", async () => {
    // httpTimeoutFor(250) is 550ms. A caller who deliberately set timeoutMs
    // 5000 must not have it silently reduced — on a slow link that converts
    // every good verdict into a fail-open zero, the exact failure
    // registrations.ts warns about.
    const slowFetch = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(json(REG_OK)), 700);
        // Real fetch rejects on abort; a stub that ignores the signal would
        // make this test pass no matter what the timeout is.
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    const v = new Vectoral({
      apiKey: "k",
      fetch: slowFetch as unknown as typeof fetch,
      timeoutMs: 5000,
    });

    const verdict = await v.registrations.score({ email: "a@b.com", deadline_ms: 250 });

    expect(verdict.degraded).toBe(false);
    expect(verdict.tier).toBe(REG_OK.tier);
  }, 4000);

  it("still raises the timeout above a deadline larger than timeoutMs", async () => {
    // The original intent must survive: a deadline above the configured
    // timeout still wins, or we abort a server that was about to answer.
    // Honours the abort signal like real fetch. A stub that ignored it could
    // never degrade, so this test would pass even if the timeout regressed to
    // the 100ms `timeoutMs` — proving nothing.
    const slowFetch = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(json(REG_OK)), 400);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    const v = new Vectoral({
      apiKey: "k",
      fetch: slowFetch as unknown as typeof fetch,
      timeoutMs: 100,
    });

    const verdict = await v.registrations.score({ email: "a@b.com", deadline_ms: 1000 });

    expect(verdict.degraded).toBe(false);
  }, 4000);

  it("lets an explicit customerId win over VECTORAL_API_KEY in the environment", () => {
    // A shared .env or CI runner exporting the key must not make header auth
    // unconstructable — the caller supplied exactly one credential.
    const saved = process.env.VECTORAL_API_KEY;
    process.env.VECTORAL_API_KEY = "vg_live_from_env";
    try {
      expect(() => new Vectoral({ customerId: "cus_1" })).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env.VECTORAL_API_KEY;
      else process.env.VECTORAL_API_KEY = saved;
    }
  });

  it("still rejects two explicitly-passed credentials", () => {
    expect(() => new Vectoral({ apiKey: "k", customerId: "c" })).toThrow(/not both/);
  });

  it("rejects a 2xx write response that is not an ack", async () => {
    // These endpoints never fail open, so a silent pass-through is a silently
    // dropped write — "telemetry you silently drop is telemetry you never
    // notice missing".
    const { fetch } = stubFetch([json({ message: "ok" })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    await expect(v.labels.fraud("user_1")).rejects.toThrow(/not acknowledged/);
  });

  it("keeps a caller-precomputed prompt_fingerprint instead of overwriting it", async () => {
    // Documented for proxies and batch importers that fingerprint upstream.
    // Recomputing over their block discards work they were told to do.
    const precomputed = {
      v: 1 as const,
      salt_id: "s_2026_01",
      simhash: "aaaaaaaaaaaaaaaa",
      exact_hash: "bbbbbbbbbbbbbbbb",
    };
    const { fetch, calls } = stubFetch([
      json({ score: 0.1, tier: "low", reasons: [], deep_mode_active: false,
             baseline_ready: true, shadow_mode: false }),
    ]);
    const v = new Vectoral({
      apiKey: "k",
      fetch,
      fingerprint: { enabled: true, salt: "x".repeat(32), saltId: "s_2026_09" },
    });

    await v.inference.score({
      account_id: "user_1",
      request: {
        prompt_fingerprint: precomputed,
        prompt_text_to_fingerprint: "a prompt long enough to clear the eight token floor easily",
      },
    });

    const sent = (calls[0]!.body as { request: { prompt_fingerprint: typeof precomputed } })
      .request.prompt_fingerprint;
    expect(sent).toEqual(precomputed);
  });
});

// Third review pass (greptile, PR #2).
describe("third review pass", () => {
  const SCORE_OK = {
    score: 0.1,
    tier: "low",
    reasons: [],
    deep_mode_active: false,
    baseline_ready: true,
    shadow_mode: false,
  };

  it("degrades when a scoring field the caller branches on is missing", async () => {
    // The documented enforcement guard is
    // `tier === "high" && baseline_ready && !degraded`. A response missing
    // `baseline_ready` makes that read false and permits the request while
    // reporting a healthy verdict — a malformed response must degrade instead.
    const { baseline_ready: _omitted, ...partial } = SCORE_OK;
    const { fetch } = stubFetch([json(partial)]);
    const v = new Vectoral({ apiKey: "k", fetch });

    const verdict = await v.inference.score({ account_id: "u", request: {} });

    expect(verdict.degraded).toBe(true);
    expect(verdict.error?.code).toBe("invalid_response");
  });

  it("degrades when reasons is absent entirely", async () => {
    const { reasons: _omitted, ...partial } = SCORE_OK;
    const { fetch } = stubFetch([json(partial)]);
    const v = new Vectoral({ apiKey: "k", fetch });

    expect((await v.inference.score({ account_id: "u", request: {} })).degraded).toBe(true);
  });

  it("accepts `reasons: null` and normalises it to an empty array", async () => {
    // Go marshals a nil []string as `null`, so this is the live server's own
    // shape for "no reasons" — it must not be mistaken for a malformed body.
    const { fetch } = stubFetch([json({ ...SCORE_OK, reasons: null })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    const verdict = await v.inference.score({ account_id: "u", request: {} });

    expect(verdict.degraded).toBeFalsy();
    expect(verdict.reasons).toEqual([]);
  });

  it("accepts a tier value this SDK version does not know", async () => {
    // Tiers are an open scale server-side. Validating against a closed
    // allowlist would fail-open every call the day a new band ships — the
    // opposite of the bug being fixed here.
    const { fetch } = stubFetch([json({ ...SCORE_OK, tier: "critical" })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    const verdict = await v.inference.score({ account_id: "u", request: {} });

    expect(verdict.degraded).toBeFalsy();
    expect(verdict.tier).toBe("critical");
  });

  it("rejects a negative acknowledgement rather than resolving", async () => {
    // Callers treat fulfillment as delivery and only retry on rejection, so
    // resolving `{ ok: false }` silently drops the write.
    const { fetch } = stubFetch([json({ ok: false })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    await expect(v.labels.fraud("user_1")).rejects.toThrow(/not acknowledged/);
  });

  it("still accepts a genuine acknowledgement", async () => {
    const { fetch } = stubFetch([json({ ok: true, duplicate: true })]);
    const v = new Vectoral({ apiKey: "k", fetch });

    expect(await v.labels.fraud("user_1")).toEqual({ ok: true, duplicate: true });
  });
});
