// Shapes backend data for the three tabs of the admin page. Pure functions, so they are tested
// without Forge. resolver.ts fetches the data and calls these.

import { describeVerify, toAuditView } from '../ledger/audit';
import { LedgerRecord, VerifyResult } from '../ledger/hash';
import { Policy } from '../policy/parser';

export const RUNS_SHOWN = 50;

/** Runs tab: newest records first, each marked untrusted if it sits at or after a broken link. */
export function runsView(records: LedgerRecord[], verify: VerifyResult) {
  const brokenAt = verify.ok ? null : verify.brokenAt;
  return {
    intact: verify.ok,
    message: describeVerify(verify),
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
