// Backend for the admin page. The page calls these by name with invoke() from @forge/bridge.
// Read-only except: anchorNow (adds a row to the anchors page), requestPublish (opens a Jira item; nothing
// changes until someone else approves it), start/stopShadow (shadow mode never changes a decision), and the
// dev-only demo tools, which ledger/tamper.ts refuses outside the development environment.

import Resolver from '@forge/resolver';
import { listPending } from '../approvals/pending';
import { anchorNow, verifyAll } from '../ledger/anchorPage';
import { devToolsEnabled, runTamper } from '../ledger/tamper';
import { appendLedger, readLedger } from '../ledger/store';
import { createPublishItem, displayName } from '../approvals/jira';
import { pageEditorsSince } from '../confluence';
import { clearShadow, getShadow, pendingPublish, recentVersions, savePublishRequest, setShadow } from '../db/policyStore';
import { shortPolicyHash } from '../policy/lifecycle';
import { dryRun, requestPublish } from '../policy/publishFlow';
import { clearPolicyCache, getPolicyPage, loadDraft, LoadedDraft, loadLiveVersion, parseRows } from '../policy/source';
import { policyView, runsView, shadowDisagreements, versionView } from './data';

const SHADOW_HOURS = 24;

const snapshot = (draft: LoadedDraft) => ({
  rows: draft.rows, policy: draft.policy, hash: draft.hash, pageId: draft.page.id, pageVersion: draft.page.version,
});

const resolver = new Resolver();

resolver.define('getRuns', async () => {
  const verify = await verifyAll(); // also returns the records it checked, so the table shows the same rows
  return { ...runsView(verify.records, verify), devTools: devToolsEnabled() };
});

resolver.define('anchorNow', async () => anchorNow());

resolver.define('tamperRecord', async ({ payload }) => runTamper(payload?.record, payload?.mode));

resolver.define('getPending', async () => ({ pending: await listPending() }));

// Policy tab: the live version, the draft, any publish waiting in Jira, shadow mode and recent versions.
resolver.define('getPolicy', async () => {
  try {
    const live = await loadLiveVersion();
    const [draft, pending, shadow, versions, page] = await Promise.all([
      loadDraft(), pendingPublish(), getShadow(), recentVersions(10), getPolicyPage(),
    ]);
    const shadowOn = shadow && shadow.endsAt > Date.now() ? shadow : null;
    return {
      ok: true,
      live: { ...policyView(parseRows(live.rows), page.url), ...versionView(live) },
      draft: {
        pageUrl: draft.page.url,
        sameAsLive: draft.hash === live.hash,
        hash: shortPolicyHash(draft.hash),
        errors: draft.policy.errors.map((e) => ({ row: e.row, reason: e.reason })),
      },
      pending: pending && { jiraKey: pending.jiraKey, requestedBy: pending.requestedByName, dryRun: pending.dryRun },
      shadow: shadowOn && {
        hash: shortPolicyHash(shadowOn.hash),
        endsAt: new Date(shadowOn.endsAt).toISOString(),
        disagreements: shadowDisagreements(await readLedger(), shadowOn.startedAt),
      },
      versions: versions.map(versionView),
    };
  } catch (error) {
    // Same fail-safe as the gate: if the policy cannot be read, every action is treated as HIGH.
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

// Dry run: which past decisions would the DRAFT decide differently? Reads only.
resolver.define('dryRunDraft', async () => {
  try {
    const [draft, live, records] = await Promise.all([loadDraft(), loadLiveVersion(), readLedger()]);
    return { ok: true, ...dryRun(snapshot(draft), live, records) };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

// Opens a Jira approval item for publishing the draft. Nothing changes until someone else approves it.
resolver.define('requestPublish', async ({ context }) => {
  try {
    return await requestPublish({
      loadDraft: async () => snapshot(await loadDraft()), loadLiveVersion, pendingPublish, readLedger,
      editorsSince: pageEditorsSince, displayName, createPublishItem, savePublishRequest, appendLedger,
    }, String(context?.accountId ?? 'unknown'));
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

// Shadow mode: evaluate the draft next to the live policy for a while. It never changes a decision.
resolver.define('startShadow', async ({ context }) => {
  try {
    const draft = await loadDraft();
    if (draft.policy.errors.length > 0) return { ok: false, error: 'The draft has rows that cannot be read; fix them first.' };
    const now = Date.now();
    await setShadow({ rows: draft.rows, hash: draft.hash, startedAt: now, endsAt: now + SHADOW_HOURS * 3600_000, startedBy: String(context?.accountId ?? 'unknown') });
    clearPolicyCache();
    return { ok: true, message: `Shadow mode on for ${SHADOW_HOURS} hours with draft ${shortPolicyHash(draft.hash)}. Disagreements are noted in the ledger.` };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
});

resolver.define('stopShadow', async () => {
  await clearShadow();
  clearPolicyCache();
  return { ok: true, message: 'Shadow mode off.' };
});

export const handler = resolver.getDefinitions();
