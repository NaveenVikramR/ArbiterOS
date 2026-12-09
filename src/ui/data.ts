// Shapes backend data for the three tabs of the admin page. Pure functions, so they are tested
// without Forge. resolver.ts fetches the data and calls these.

import { toAuditView } from '../ledger/audit';
import { FullVerify } from '../ledger/anchor';
import { LedgerRecord } from '../ledger/hash';
import { Policy } from '../policy/parser';
import { PolicyVersion, shortPolicyHash } from '../policy/lifecycle';

export const RUNS_SHOWN = 50;

/**
 * Runs tab: newest records first, each marked untrusted if it sits at or after the first record that can
 * no longer be trusted (a broken hash link, or a record that no longer matches its anchor).
 */
export function runsView(records: LedgerRecord[], verify: Pick<FullVerify, 'level' | 'message' | 'brokenAt'> & { anchorsUrl?: string | null }) {
  const { brokenAt } = verify;
  return {
    level: verify.level,
    message: verify.message,
    anchorsUrl: verify.anchorsUrl ?? null,
    total: records.length,
    runs: [...records]
      .sort((a, b) => b.seq - a.seq)
      .slice(0, RUNS_SHOWN)
      .map((r) => ({ ...toAuditView(r), trusted: brokenAt === null || r.seq < brokenAt })),
  };
}

/** Policy tab: the parsed rules plus any rows that could not be read (those make the action HIGH). */
export function policyView(policy: Policy, pageUrl: string) {
  return {
    pageUrl,
    rules: policy.rules.map((r) => ({
      row: r.row,
      action: r.action,
      condition: r.condition === 'catch-all' ? '(no other rule matched)' : r.condition === 'always' ? 'always' :
        `${r.condition.field} ${r.condition.op} ${r.condition.value}`,
      risk: r.risk,
      approver: r.approver ?? '-',
    })),
    errors: policy.errors.map((e) => ({ row: e.row, text: e.text, reason: e.reason })),
  };
}

/** One published version, as the Policy tab shows it. */
export function versionView(v: PolicyVersion) {
  return {
    version: v.version,
    hash: shortPolicyHash(v.hash),
    publishedAt: v.publishedAt.replace('T', ' ').slice(0, 16),
    requestedBy: v.requestedBy,
    approvedBy: v.approvedBy,
    jiraKey: v.jiraKey,
  };
}

/** Ledger records since shadow mode started where the draft would have decided differently (newest first). */
export function shadowDisagreements(records: LedgerRecord[], startedAt: number) {
  return records
    .filter((r) => Date.parse(r.timestamp) >= startedAt && r.matched_rule.includes(' · shadow: '))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 20)
    .map((r) => ({
      record: `#${r.seq}`,
      action: r.action,
      decision: r.decision,
      shadow: r.matched_rule.split(' · shadow: ')[1],
    }));
}
