// Shapes backend data for the three tabs of the admin page. Pure functions, so they are tested
// without Forge. resolver.ts fetches the data and calls these.

import { toAuditView } from '../ledger/audit';
import { FullVerify } from '../ledger/anchor';
import { LedgerRecord } from '../ledger/hash';
import { Policy } from '../policy/parser';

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
