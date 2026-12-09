// Backend for the admin page. The page calls these by name with invoke() from @forge/bridge.
// All are read-only (replayPolicy included: it only reads the ledger) except anchorNow, which only adds a row to the anchors page (never changes the ledger),
// and the dev-only demo tools, which ledger/tamper.ts refuses outside the development environment.

import Resolver from '@forge/resolver';
import { listPending } from '../approvals/pending';
import { anchorNow, verifyAll } from '../ledger/anchorPage';
import { devToolsEnabled, runTamper } from '../ledger/tamper';
import { readLedger } from '../ledger/store';
import { replayLedger } from '../policy/replay';
import { loadPolicyWithPage } from '../policy/source';
import { policyView, runsView } from './data';

const resolver = new Resolver();

resolver.define('getRuns', async () => {
  const verify = await verifyAll(); // also returns the records it checked, so the table shows the same rows
  return { ...runsView(verify.records, verify), devTools: devToolsEnabled() };
});

resolver.define('anchorNow', async () => anchorNow());

resolver.define('tamperRecord', async ({ payload }) => runTamper(payload?.record, payload?.mode));

resolver.define('getPending', async () => ({ pending: await listPending() }));

resolver.define('getPolicy', async () => {
  try {
    const { policy, page } = await loadPolicyWithPage();
    return { ok: true, ...policyView(policy, page.url) };
  } catch (error) {
    // Same fail-safe as the gate: if the page cannot be read, every action is treated as HIGH.
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

// "Which past decisions would the current policy change?" Reads the ledger, writes nothing.
resolver.define('replayPolicy', async () => {
  try {
    const { policy } = await loadPolicyWithPage();
    return { ok: true, ...replayLedger(policy, await readLedger()) };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

export const handler = resolver.getDefinitions();
