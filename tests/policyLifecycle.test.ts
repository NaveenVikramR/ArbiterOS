import { describe, expect, it, vi } from 'vitest';
import { ACTION_NAMES } from '../src/actions/definitions';
import type { PublishRequest } from '../src/db/policyStore';
import { governedExecute, GovernedDeps, LedgerEntry } from '../src/governed';
import { buildRecord, computeHash, LedgerRecord, verifyChain } from '../src/ledger/hash';
import { policyHash, PolicyVersion, summarizeDryRun, twoPersonRefusal } from '../src/policy/lifecycle';
import { parsePolicy } from '../src/policy/parser';
import { handlePublishStatusChange, PublishDecisionDeps, requestPublish, RequestPublishDeps } from '../src/policy/publishFlow';
import { ReplayChange } from '../src/policy/replay';

const LIVE_ROWS = [
  ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
  ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
  ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
];
const DRAFT_ROWS = [['approve_spend', 'amount_inr > 50000', 'HIGH', 'finance-lead'], ...LIVE_ROWS.slice(1)];
const parse = (rows: string[][]) => parsePolicy(rows, [...ACTION_NAMES]);
const LIVE: PolicyVersion = {
  version: 7, rows: LIVE_ROWS, hash: policyHash(LIVE_ROWS), publishedAt: '2026-12-01T10:00:00Z',
  requestedBy: 'Asha', approvedBy: 'Ravi', jiraKey: 'AGENTGATE-2', draftVersion: 5,
};
const caller = { platform: 'mcp' as const, agent: 'Claude (self-reported)', user: 'user-1' };
const spend = (amount: number) => ({ vendor: 'Acme Cloud', amount_inr: amount, purpose: 'plan' });

describe('policyHash', () => {
  it('ignores spacing and empty rows, but not a changed cell', () => {
    const spaced = [...LIVE_ROWS.map((r) => r.map((c) => ` ${c} `)), ['', '', '', '']];
    expect(policyHash(spaced)).toBe(policyHash(LIVE_ROWS));
    expect(policyHash(DRAFT_ROWS)).not.toBe(policyHash(LIVE_ROWS));
  });
});

describe('summarizeDryRun', () => {
  const change = (action: string, after: 'LOW' | 'HIGH' | 'BLOCK'): ReplayChange =>
    ({ record: 1, timestamp: '', action, summary: '', before: 'HIGH', after, rule: '' });
  it('groups the changes into one sentence', () => {
    const changes = [change('approve_spend', 'LOW'), change('approve_spend', 'LOW'), change('approve_spend', 'LOW'), change('grant_system_access', 'BLOCK')];
    expect(summarizeDryRun(20, changes)).toBe(
      '3 past spends would now run without approval, 1 past access grant would now be blocked (4 of 20 past decisions change).'
    );
    expect(summarizeDryRun(20, [])).toBe('No change: all 20 past decisions come out the same under the draft.');
  });
});

describe('twoPersonRefusal', () => {
  it('excludes the requester and every draft editor', () => {
    expect(twoPersonRefusal('asha', 'asha', [])).toBe('they requested this publish');
    expect(twoPersonRefusal('ravi', 'asha', ['ravi', 'meena'])).toBe('they edited the draft');
    expect(twoPersonRefusal('priya', 'asha', ['ravi'])).toBeNull();
  });
});

describe('ledger records with a policy version', () => {
  const base = {
    timestamp: '2026-12-09T10:00:00Z', platform: 'mcp', agent: 'a', user: 'u', action: 'approve_spend', input: '{}',
    matched_rule: 'row 2', decision: 'allowed', approver: '-', outcome: 'ok', jira_key: '-',
  };
  it('records written before versions hash exactly as before, and the chain still verifies', () => {
    const old = buildRecord({ ...base, policy_version: undefined, policy_hash: undefined });
    expect(old.hash).toBe(computeHash({ ...base, seq: 1, prev_hash: 'GENESIS' })); // same as without the fields
    const next = buildRecord({ ...base, policy_version: 7, policy_hash: LIVE.hash }, old);
    expect(verifyChain([old, next])).toEqual({ ok: true, count: 2 });
    const changed: LedgerRecord = { ...next, policy_version: 8 }; // claiming another version breaks the chain
    expect(verifyChain([old, changed]).ok).toBe(false);
  });
});

describe('the gate with versions and shadow mode', () => {
  function deps(overrides: Partial<GovernedDeps> = {}) {
    const ledger: LedgerEntry[] = [];
    const d: GovernedDeps = {
      loadPolicy: async () => ({ ...parse(LIVE_ROWS), version: 7, hash: LIVE.hash }),
      execute: async () => 'spend recorded',
      createApproval: async () => ({ jiraKey: 'AGENTGATE-20' }),
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      ...overrides,
    };
    return { d, ledger };
  }

  it('stamps every record with the version and hash that decided it', async () => {
    const { d, ledger } = deps();
    await governedExecute('approve_spend', spend(5000), caller, d);
    await governedExecute('approve_spend', spend(500000), caller, d);
    expect(ledger.map((e) => e.policy_version)).toEqual([7, 7]);
    expect(ledger[0].policy_hash).toBe(LIVE.hash);
  });

  it('shadow mode notes a disagreement but never changes the decision', async () => {
    const draftHash = policyHash(DRAFT_ROWS);
    const { d, ledger } = deps({ loadShadow: async () => ({ policy: parse(DRAFT_ROWS), hash: draftHash }) });
    const result = await governedExecute('approve_spend', spend(70000), caller, d); // live LOW, draft HIGH
    expect(result.status).toBe('done');
    expect(ledger[0].matched_rule).toContain(`· shadow: the draft (${draftHash.slice(0, 12)}) would decide HIGH by row 1`);
    await governedExecute('approve_spend', spend(5000), caller, d); // both LOW: no note
    expect(ledger[1].matched_rule).not.toContain('shadow');
  });

  it('ignores shadow mode if the draft cannot be loaded', async () => {
    const { d, ledger } = deps({ loadShadow: async () => { throw new Error('db down'); } });
    expect((await governedExecute('approve_spend', spend(5000), caller, d)).status).toBe('done');
    expect(ledger[0].matched_rule).not.toContain('shadow');
  });
});

describe('requesting a publish', () => {
  function deps(overrides: Partial<RequestPublishDeps> = {}) {
    const ledger: LedgerEntry[] = [];
    const saved: any[] = [];
    const d: RequestPublishDeps = {
      loadDraft: async () => ({ rows: DRAFT_ROWS, policy: parse(DRAFT_ROWS), hash: policyHash(DRAFT_ROWS), pageId: 'p1', pageVersion: 9 }),
      loadLiveVersion: async () => LIVE,
      pendingPublish: async () => null,
      readLedger: async () => [],
      editorsSince: vi.fn(async () => ['ravi']),
      displayName: async () => 'Asha',
      createPublishItem: vi.fn(async () => ({ jiraKey: 'AGENTGATE-21' })),
      savePublishRequest: async (r) => { saved.push(r); },
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      ...overrides,
    };
    return { d, ledger, saved };
  }

  it('opens a Jira item, snapshots the draft and records who edited it', async () => {
    const { d, ledger, saved } = deps();
    const result = await requestPublish(d, 'asha');
    expect(result).toMatchObject({ ok: true, jiraKey: 'AGENTGATE-21' });
    expect(d.editorsSince).toHaveBeenCalledWith('p1', 5); // edits after the version last published
    expect(saved[0]).toMatchObject({ rows: DRAFT_ROWS, editors: ['ravi'], requestedById: 'asha', draftVersion: 9 });
    expect(ledger[0]).toMatchObject({ action: 'publish_policy', decision: 'pending_approval', jira_key: 'AGENTGATE-21', policy_version: 7 });
    expect(d.createPublishItem).toHaveBeenCalledWith(expect.objectContaining({ nextVersion: 8 }));
  });

  it('takes every editor when the draft page is older than the last publish (recreated)', async () => {
    const { d } = deps({ loadDraft: async () => ({ rows: DRAFT_ROWS, policy: parse(DRAFT_ROWS), hash: policyHash(DRAFT_ROWS), pageId: 'p2', pageVersion: 2 }) });
    await requestPublish(d, 'asha');
    expect(d.editorsSince).toHaveBeenCalledWith('p2', 0);
  });

  it('refuses when a publish is pending, the draft has bad rows, or nothing changed', async () => {
    const pending = deps({ pendingPublish: async () => ({ jiraKey: 'AGENTGATE-19' } as PublishRequest) });
    expect(await requestPublish(pending.d, 'asha')).toMatchObject({ ok: false, error: expect.stringContaining('AGENTGATE-19') });
    const bad = [['approve_spend', 'amount_inr >> 5', 'LOW', '-']];
    const broken = deps({ loadDraft: async () => ({ rows: bad, policy: parse(bad), hash: policyHash(bad), pageId: 'p1', pageVersion: 9 }) });
    expect(await requestPublish(broken.d, 'asha')).toMatchObject({ ok: false, error: expect.stringContaining("can't be read") });
    const same = deps({ loadDraft: async () => ({ rows: LIVE_ROWS, policy: parse(LIVE_ROWS), hash: LIVE.hash, pageId: 'p1', pageVersion: 9 }) });
    expect(await requestPublish(same.d, 'asha')).toMatchObject({ ok: false, error: expect.stringContaining('same as the live policy') });
    expect(same.d.createPublishItem).not.toHaveBeenCalled();
  });
});

describe('deciding a publish in Jira', () => {
  const REQUEST: PublishRequest = {
    jiraKey: 'AGENTGATE-21', rows: DRAFT_ROWS, contentHash: policyHash(DRAFT_ROWS), draftVersion: 9,
    requestedById: 'asha', requestedByName: 'Asha', editors: ['ravi'], dryRun: '1 past spend would now need approval',
    status: 'pending', createdAt: '2026-12-09T10:00:00Z',
  };
  function deps(request: PublishRequest | null = REQUEST) {
    const ledger: LedgerEntry[] = [];
    const comments: string[] = [];
    let status = request?.status;
    const d: PublishDecisionDeps = {
      getPublishRequest: async () => (request ? { ...request, status: status! } : null),
      claimPublish: vi.fn(async () => { if (status !== 'pending') return false; status = 'processing'; return true; }),
      finishPublish: vi.fn(async (_k, s) => { status = s; }),
      insertVersion: vi.fn(async (entry) => ({ ...entry, version: 8 })),
      writeLivePage: vi.fn(async () => {}),
      clearPolicyCache: vi.fn(),
      appendLedger: async (e) => { ledger.push(e); return { seq: 40 + ledger.length }; },
      addComment: async (_k, text) => { comments.push(text); },
      latestComment: async () => 'Too strict for Q1',
      displayName: async (id) => ({ asha: 'Asha', ravi: 'Ravi', priya: 'Priya' } as Record<string, string>)[id] ?? id,
    };
    return { d, ledger, comments, status: () => status };
  }
  const move = (toStatus: string, actor: string) => ({ issueKey: 'AGENTGATE-21', projectKey: 'AGENTGATE', toStatus, actorAccountId: actor });

  it('leaves items that are not policy publishes to the action approval flow', async () => {
    const { d } = deps(null);
    expect(await handlePublishStatusChange(move('Approved', 'priya'), d)).toEqual({ handled: false });
  });

  it('refuses approval by a draft editor or the requester, and keeps the request pending', async () => {
    for (const actor of ['ravi', 'asha']) {
      const { d, ledger, comments, status } = deps();
      const outcome = await handlePublishStatusChange(move('Approved', actor), d);
      expect(outcome).toMatchObject({ handled: true, result: 'refused' });
      expect(d.claimPublish).not.toHaveBeenCalled();
      expect(d.insertVersion).not.toHaveBeenCalled();
      expect(status()).toBe('pending');
      expect(ledger[0].decision).toBe('denied');
      expect(comments[0]).toContain("can't approve this publish");
    }
  });

  it('publishes the snapshot as the next version when someone else approves', async () => {
    const { d, ledger, comments, status } = deps();
    const outcome = await handlePublishStatusChange(move('Approved', 'priya'), d);
    expect(outcome).toMatchObject({ handled: true, result: 'published' });
    expect(d.insertVersion).toHaveBeenCalledWith(expect.objectContaining({ rows: DRAFT_ROWS, approvedBy: 'Priya', requestedBy: 'Asha', jiraKey: 'AGENTGATE-21' }));
    expect(d.clearPolicyCache).toHaveBeenCalled();
    expect(d.writeLivePage).toHaveBeenCalled();
    expect(ledger[0]).toMatchObject({ decision: 'approved', policy_version: 8, policy_hash: REQUEST.contentHash });
    expect(comments[0]).toContain('now the live policy, version 8');
    expect(status()).toBe('published');
    // A second delivery of the same event does nothing.
    expect(await handlePublishStatusChange(move('Approved', 'priya'), d)).toMatchObject({ result: 'already decided' });
  });

  it('rejects, keeping the reason, and the live policy is unchanged', async () => {
    const { d, ledger } = deps();
    expect(await handlePublishStatusChange(move('Rejected', 'priya'), d)).toMatchObject({ result: 'rejected' });
    expect(d.insertVersion).not.toHaveBeenCalled();
    expect(ledger[0].outcome).toContain('Too strict for Q1');
  });

  it('refuses to publish a snapshot that was changed in the database', async () => {
    const { d, ledger } = deps({ ...REQUEST, rows: LIVE_ROWS }); // rows no longer match the stored hash
    expect(await handlePublishStatusChange(move('Approved', 'priya'), d)).toMatchObject({ result: 'failed' });
    expect(d.insertVersion).not.toHaveBeenCalled();
    expect(ledger[0].outcome).toContain('stored draft changed');
  });
});
