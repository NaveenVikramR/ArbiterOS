// What the auditor agent sees: filtering ledger records and the dev-only tamper helpers.
// Pure functions only, so they are easy to test. Database access stays in store.ts.

import { LedgerRecord, VerifyResult } from './hash';

export interface LedgerFilter {
  action?: string;
  decision?: string;
  text?: string; // free text, e.g. a vendor name or a Jira key
  limit?: number;
}

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;

/** Newest first, at most `limit` records. Empty filter fields are ignored. */
export function filterRecords(records: LedgerRecord[], filter: LedgerFilter): LedgerRecord[] {
  const action = filter.action?.trim().toLowerCase();
  const decision = filter.decision?.trim().toLowerCase();
  const text = filter.text?.trim().toLowerCase();
  const limit = Math.min(Math.max(Math.floor(Number(filter.limit) || DEFAULT_LIMIT), 1), MAX_LIMIT);

  return records
    .filter((r) => !action || r.action.toLowerCase() === action)
    .filter((r) => !decision || r.decision.toLowerCase() === decision)
    .filter((r) => !text || [r.input, r.outcome, r.agent, r.approver, r.jira_key, r.action].join(' ').toLowerCase().includes(text))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, limit);
}

/** One record as the agent reads it. "record" is the ID the agent must cite, e.g. "#7". */
export function toAuditView(r: LedgerRecord) {
  return {
    record: `#${r.seq}`,
    timestamp: r.timestamp,
    platform: r.platform,
    agent: r.agent,
    user: r.user,
    action: r.action,
    input: r.input,
    matched_rule: r.matched_rule,
    // "v7 (1a2b3c4d5e6f)": the published policy version that decided it; "-" for records from before versions.
    policy: r.policy_version ? `v${r.policy_version} (${(r.policy_hash ?? '').slice(0, 12)})` : '-',
    decision: r.decision,
    approver: r.approver || '-',
    outcome: r.outcome,
    jira_key: r.jira_key || '-',
    hash: r.hash.slice(0, 12),
  };
}

export function describeVerify(result: VerifyResult): string {
  if (result.ok) {
    return result.count === 0
      ? 'The ledger is empty: nothing to verify yet.'
      : `Ledger intact: all ${result.count} records verified (hash chain #1 to #${result.count}).`;
  }
  return `Ledger BROKEN at record #${result.brokenAt}: ${result.reason}. ` +
    `Records #${result.brokenAt} to #${result.count} can no longer be trusted.`;
}

// --- Dev-only tamper demo ---
// Changes one record's outcome WITHOUT recomputing its hash, so verify_ledger catches it.
// "restore" removes the marker again, which makes the hash match again.
export const TAMPER_MARKER = ' (edited directly in the database)';

export function tamperedOutcome(outcome: string): string {
  return outcome.endsWith(TAMPER_MARKER) ? outcome : outcome + TAMPER_MARKER;
}

export function restoredOutcome(outcome: string): string {
  return outcome.endsWith(TAMPER_MARKER) ? outcome.slice(0, -TAMPER_MARKER.length) : outcome;
}

/** Tampering is only allowed in the development environment. Anything else, or unknown, is refused. */
export function tamperAllowed(environmentType: string | undefined): boolean {
  return environmentType === 'DEVELOPMENT';
}
