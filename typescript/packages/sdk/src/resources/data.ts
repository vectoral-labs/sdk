// POST /v1/import and GET /v1/import/{id} — load past events at their own
// timestamps — and the two readiness reports, GET /v1/data/status and
// GET /v1/integration/status.

import type { Transport } from "../http.js";
import { seg } from "../http.js";
import { canonicalKeys, describeWarning, guardRequest, wireRequest } from "../cardguard.js";
import type { Guarded } from "../cardguard.js";
import type { IdentityEvent } from "./identity.js";
import type { PostCallEvent, ScoreRequest } from "./inference.js";
import type { LabelRequest } from "./labels.js";

/**
 * One event to load. Set exactly the payload field that matches `type`; none,
 * or more than one, rejects the event.
 */
export interface ImportEvent {
  /** Required. Makes retrying a batch safe: a loaded id reports `duplicate`. */
  event_id: string;
  type: "score" | "post_call" | "identity" | "label";
  /**
   * RFC 3339. At least about an hour old and no older than 400 days. Becomes
   * the row's received time.
   */
  event_time: string;
  score?: ScoreRequest;
  post_call?: PostCallEvent;
  identity?: IdentityEvent;
  label?: LabelRequest;
}

export interface ImportBatch {
  /**
   * Groups every batch of one load into a single job for `imports.get()`.
   * Generated (`imp-<hex>`) when omitted, but a stable id is what makes the
   * status useful across batches.
   */
  import_id?: string;
  /** 1 to 1,000 events, body up to 8 MiB. Over either is a 400 for the batch. */
  events: ImportEvent[];
}

/**
 * Why an event was rejected. A versioned vocabulary: values are added, never
 * renamed or removed, so this is open to new ones.
 */
export type ImportRejectReason =
  | "missing_event_id"
  | "missing_event_time"
  | "event_time_in_future"
  | "event_time_too_recent"
  | "event_time_too_old"
  | "unknown_type"
  | "missing_payload"
  | "multiple_payloads"
  | "missing_account_id"
  | "invalid_label"
  | "unserializable_payload"
  | "store_error"
  | (string & {});

export interface ImportEventResult {
  event_id: string;
  status: "accepted" | "duplicate" | "rejected" | (string & {});
  /**
   * Why a `rejected` event was refused. Also appears on an `accepted` event
   * when part of it was dropped, e.g. `fingerprint_dropped:<why>`.
   */
  reason?: ImportRejectReason;
}

/** The result of one batch. Counts are for this batch only. */
export interface ImportResult {
  import_id: string;
  received: number;
  accepted: number;
  /** Already loaded — the normal result of retrying a batch. */
  duplicate: number;
  rejected: number;
  results: ImportEventResult[];
}

/** Totals across every batch sent under one `import_id`. */
export interface ImportStatus {
  import_id: string;
  created_at?: string;
  updated_at?: string;
  received: number;
  accepted: number;
  duplicate: number;
  rejected: number;
  first_event_time?: string | null;
  last_event_time?: string | null;
  /** Up to the first 100 rejections. */
  rejections: { event_id?: string; reason?: ImportRejectReason; at?: string }[];
  /** True when `rejections` is a sample of a larger set. */
  rejections_truncated: boolean;
}

/** How ready your imported history is. */
export interface DataStatus {
  /** Score requests stored, imported and live together. */
  rows: number;
  first_event_time: string | null;
  last_event_time: string | null;
  pending: number;
  stale: number;
  failed: number;
  featured: number;
  labels: { fraud: number; legitimate: number };
  /** Share of imported rows carrying each signal, and what it detects. */
  signal_coverage: { path: string; present: number; detects: string[] }[];
  detections_unavailable: string[];
  /**
   * Fingerprint volume per `salt_id`, highest first. Two sets of comparable
   * size means your export and live traffic used different salts.
   */
  fingerprint_coverage_by_salt: { salt_id: string; rows: number }[];
  /** True when counts came from a 1% sample (over 1,000,000 rows). */
  estimated: boolean;
}

export type IntegrationWindow = "1h" | "24h" | "7d" | "30d";

export interface IntegrationSignal {
  /** A dotted path into that endpoint's request body. */
  path: string;
  /** `required`, `high_yield` or `optional`: the order to do the work in. */
  tier: "required" | "high_yield" | "optional" | (string & {});
  /** Share of calls carrying it. `null` when there were no calls. */
  present: number | null;
  /** Detection identifiers. Stable to depend on; the set is open. */
  detects: string[];
  /** True if the signal transmits prompt content. */
  sends_prompt_content: boolean;
  /** For people. Don't parse. */
  description?: string;
  /** For people. Don't parse. */
  note?: string;
}

/** Which signals your live requests carry. */
export interface IntegrationStatus {
  window: IntegrationWindow | (string & {});
  estimated: boolean;
  detections_unavailable: string[];
  /** One entry per request endpoint; all three are always listed. */
  payloads: { endpoint: string; calls: number; signals: IntegrationSignal[] }[];
}

/** Most events in one import batch. */
const MAX_IMPORT_EVENTS = 1_000;

/**
 * Thrown by `imports.send()` for a batch the server would refuse as a whole,
 * before any request is made. Never carries a value from the batch.
 */
export class ImportValidationError extends Error {
  /** The batch member at fault: `batch` or `events`. */
  readonly field: string;

  constructor(field: string, detail: string) {
    super(`import batch: ${field}: ${detail}`);
    this.name = "ImportValidationError";
    this.field = field;
  }
}

/** The members of an import event, as the server names them. */
const EVENT_MEMBERS = ["event_id", "type", "event_time", "score", "post_call", "identity", "label"] as const;
/** Members Go leaves as they were on a `null`: the strings and the time. */
const EVENT_NULL_KEEPS = ["event_id", "type", "event_time"] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Batches can be large; give them longer than a scoring call. */
const IMPORT_TIMEOUT_FLOOR_MS = 30_000;

export class Imports {
  /**
   * `prepareScore` is `Inference.prepareGuarded`: it guards `account`, strips
   * the local-only `request.prompt_text_to_fingerprint` and fingerprints with
   * the client's salt, exactly as `inference.score()` does.
   */
  constructor(
    private readonly transport: Transport,
    private readonly prepareScore: (req: ScoreRequest) => Guarded<ScoreRequest>,
    private readonly onWarning?: (message: string) => void,
  ) {}

  /**
   * Load one batch of past events. A malformed event doesn't fail the batch:
   * check `rejected` and each `results[].reason`. Imported rows are inert —
   * never scored at ingest, never counted against spend caps.
   *
   * Each event goes through the same card-number guard as the live call it
   * stands for: a `score` event's `account` and an `identity` event's
   * `context` lose a value that looks like a card number, whatever the
   * event's `type` says. An import has no per-event response to carry
   * `warnings`, so each dropped field goes to `onWarning`, as
   * `events[i].<payload>.<path>`. A `score` event is also prepared the way
   * `inference.score()` prepares a request: `request.prompt_text_to_fingerprint`
   * is stripped, and turned into a `prompt_fingerprint` with your salt when
   * fingerprinting is on. Your batch object is not mutated.
   *
   * Every event requires an `event_id`, so a transient failure is retried
   * and a repeat reports `duplicate`. The HTTP timeout is at least 30 s, or
   * `timeoutMs` if you pass a larger one.
   */
  async send(batch: ImportBatch, opts: { timeoutMs?: number } = {}): Promise<ImportResult> {
    // Guard the wire form, so a `toJSON` can't swap a scrubbed payload back.
    const wired = wireRequest(batch) as unknown;
    if (!isPlainObject(wired)) throw new ImportValidationError("batch", "must be an object");
    // The server decodes `Events` as `events` and keeps the last such key, so
    // send exactly one, under its own name, and guard that.
    const c = canonicalKeys(wired, ["import_id", "events"], ["import_id"]);
    const events = c["events"];
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_IMPORT_EVENTS) {
      throw new ImportValidationError("events", `must be an array of 1 to ${MAX_IMPORT_EVENTS} events`);
    }
    const prepared = events.map((e: unknown, i) => this.prepareEvent(e, i));
    const body = { ...c, events: prepared } as unknown as ImportBatch;
    return this.transport.post<ImportResult>("/v1/import", body, {
      idempotent: prepared.every((e) => typeof e?.event_id === "string" && e.event_id !== ""),
      timeoutMs: Math.max(opts.timeoutMs ?? 0, IMPORT_TIMEOUT_FLOOR_MS),
    });
  }

  /**
   * Guards every payload an event carries. Mis-cased or repeated members are
   * collapsed as the server decodes them, last one winning, and a payload
   * that doesn't match `type` is guarded too: the server rejects that event,
   * but only once it has arrived.
   */
  private prepareEvent(e: unknown, i: number): ImportEvent {
    if (!isPlainObject(e)) return e as ImportEvent;
    const out = canonicalKeys(e, EVENT_MEMBERS, EVENT_NULL_KEEPS);
    for (const key of ["score", "identity"] as const) {
      const v = out[key];
      if (v === undefined || v === null) continue;
      const g: Guarded<unknown> =
        key === "score" && isPlainObject(v)
          ? this.prepareScore(v as unknown as ScoreRequest)
          : guardRequest(key, v);
      out[key] = g.body;
      for (const w of g.warnings) this.onWarning?.(describeWarning(w, `events[${i}].${key}.`));
    }
    return out as unknown as ImportEvent;
  }

  /** Combined status of every batch sent under `importId`. 404 if unknown. */
  async get(importId: string): Promise<ImportStatus> {
    return this.transport.get<ImportStatus>(`/v1/import/${seg(importId)}`);
  }
}

export class Data {
  constructor(private readonly transport: Transport) {}

  /**
   * How much imported history Vectoral holds, how much is processed, and
   * which signals it is missing. Score requests only.
   */
  status(): Promise<DataStatus> {
    return this.transport.get<DataStatus>("/v1/data/status");
  }

  /**
   * Which signals your live requests carry across `/v1/score`,
   * `/v1/events/post-call` and `/v1/identity`, and which detections that
   * leaves unavailable. Works before you have sent anything.
   */
  integrationStatus(params: { window?: IntegrationWindow } = {}): Promise<IntegrationStatus> {
    return this.transport.get<IntegrationStatus>("/v1/integration/status", { ...params });
  }
}
