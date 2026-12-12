// Types shared by both scoring endpoints for the Action Policy: why an
// `action` was chosen. The actions themselves differ per endpoint and are
// declared next to it (`RegistrationAction`, `ScoreAction`).

/**
 * Why `action` was chosen, as a hint for autocomplete.
 *
 * **An open set.** New reasons can appear without an SDK release or a new API
 * version, which is what the `(string & {})` member is for: an unlisted value
 * type-checks. Log it; do not write an exhaustive `switch` over it.
 */
export type ActionReason =
  | "score_threshold"
  | "auto_block_off"
  | "threshold_version_mismatch"
  | "enforcement"
  | "shadow"
  | "policy_floor"
  | "domain_rule"
  | "sanctions_embargo"
  | "sanctions_match"
  | "account_flagged"
  | "account_watch"
  | (string & {});
