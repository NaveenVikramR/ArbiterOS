// Backend for the admin page. The page calls these by name with invoke() from @forge/bridge.
// All three are read-only.

import Resolver from '@forge/resolver';
import { listPending } from '../approvals/pending';
import { readLedger, verifyLedger } from '../ledger/store';
import { loadPolicyWithPage } from '../policy/source';
import { policyView, runsView } from './data';

const resolver = new Resolver();

resolver.define('getRuns', async () => runsView(await readLedger(), await verifyLedger()));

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

export const handler = resolver.getDefinitions();
