// Admin page (UI Kit). Three tabs: Runs (the ledger), Pending approvals, Policy.
// It mostly displays data. Changes still go through the agent or Jira: "Request publish" only opens a
// Jira item that someone else must approve, and shadow mode never changes a decision.
// The one exception is "Anchor now", which adds the latest ledger hash to the anchors page.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Heading, Inline, Link, Lozenge, SectionMessage, Stack, Tab, TabList, TabPanel, Tabs, Text, Textfield,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

type LozengeLook = 'success' | 'information' | 'danger' | 'warning' | 'neutral';

const DECISION_LOOK: Record<string, LozengeLook> = {
  allowed: 'success', approved: 'success', pending_approval: 'information',
  rejected: 'danger', denied: 'danger', failed: 'warning',
};
const RISK_LOOK: Record<string, LozengeLook> = { LOW: 'success', HIGH: 'warning', BLOCK: 'danger' };

/** Calls a resolver function and keeps its result; reload() fetches again. */
function useResolver<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = () => {
    setError(null);
    // Without the metadata argument, invoke resolves to the plain return value of the resolver.
    invoke<T>(name).then((result) => setData(result as T)).catch((e) => setError(String(e?.message ?? e)));
  };
  useEffect(reload, []);
  return { data, error, reload };
}

const cell = (key: string, content: React.ReactNode | string) => ({ key, content });

const VERIFY_LOOK: Record<string, { appearance: 'success' | 'warning' | 'error'; title: string }> = {
  intact: { appearance: 'success', title: 'Audit trail intact' },
  warning: { appearance: 'warning', title: 'Audit trail: anchors not checked' },
  broken: { appearance: 'error', title: 'Audit trail broken' },
};

/** Development only: edit a record on purpose, to show that verification catches it. */
function DemoTools({ onDone }: { onDone: () => void }) {
  const [record, setRecord] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const run = (mode: 'tamper' | 'rewrite' | 'restore') => {
    setMessage('Working…');
    invoke<any>('tamperRecord', { record, mode })
      .then((result: any) => { setMessage(result.message); onDone(); })
      .catch((e) => setMessage(`Failed: ${String(e?.message ?? e)}`));
  };
  return (
    <SectionMessage appearance="information" title="Demo tools (development only)">
      <Stack space="space.100">
        <Text>These edit the ledger database on purpose, so you can see verification catch it. They are refused outside development.</Text>
        <Inline space="space.100" alignBlock="center">
          <Textfield name="record" placeholder="Record number" width={140} value={record} onChange={(e: any) => setRecord(e.target.value)} />
          <Button onClick={() => run('tamper')}>Edit without fixing hash</Button>
          <Button onClick={() => run('rewrite')}>Simulate full rewrite</Button>
          <Button onClick={() => run('restore')}>Restore</Button>
        </Inline>
        {message && <Text>{message}</Text>}
      </Stack>
    </SectionMessage>
  );
}

function RunsTab() {
  const { data, error, reload } = useResolver<any>('getRuns');
  const [anchorMessage, setAnchorMessage] = useState<string | null>(null);
  const anchor = () => {
    setAnchorMessage('Anchoring…');
    invoke<any>('anchorNow')
      .then((result: any) => { setAnchorMessage(result.message); reload(); })
      .catch((e) => setAnchorMessage(`Anchoring failed: ${String(e?.message ?? e)}`));
  };
  if (error) return <SectionMessage appearance="error" title="Could not load the ledger"><Text>{error}</Text></SectionMessage>;
  const look = data ? VERIFY_LOOK[data.level] ?? VERIFY_LOOK.broken : null;
  return (
    <Stack space="space.200">
      {data && look && (
        <SectionMessage appearance={look.appearance} title={look.title}>
          <Text>{data.message}</Text>
        </SectionMessage>
      )}
      <Inline space="space.100" alignBlock="center">
        <Button onClick={reload}>Refresh and re-verify</Button>
        <Button onClick={anchor}>Anchor now</Button>
        {data?.anchorsUrl && <Link href={data.anchorsUrl} openNewTab>Open the anchors page</Link>}
      </Inline>
      {anchorMessage && <Text>{anchorMessage}</Text>}
      {data?.devTools && <DemoTools onDone={() => { setAnchorMessage(null); reload(); }} />}
      <DynamicTable
        isLoading={!data}
        emptyView={<Text>No agent actions yet.</Text>}
        head={{ cells: [
          cell('record', 'Record'), cell('time', 'Time (UTC)'), cell('platform', 'Platform'), cell('agent', 'Agent'),
          cell('action', 'Action'), cell('decision', 'Decision'), cell('outcome', 'Outcome'), cell('jira', 'Jira'),
        ] }}
        rows={(data?.runs ?? []).map((r: any) => ({
          key: r.record,
          isHighlighted: !r.trusted,
          cells: [
            cell('record', r.trusted ? r.record : `${r.record} (untrusted)`),
            cell('time', r.timestamp.replace('T', ' ').slice(0, 19)),
            cell('platform', r.platform === 'rovo' ? 'Rovo' : r.platform === 'admin' ? 'Admin page' : 'MCP'),
            // Shorten "Rovo agent <long id>" for display; the ledger keeps the full id.
            cell('agent', r.agent.replace(/^(Rovo agent [0-9a-f]{8})[0-9a-f-]+$/, '$1…')),
            cell('action', r.action),
            cell('decision', <Lozenge appearance={DECISION_LOOK[r.decision] ?? 'neutral'}>{r.decision}</Lozenge>),
            cell('outcome', r.outcome),
            cell('jira', r.jira_key),
          ],
        }))}
      />
    </Stack>
  );
}

function PendingTab({ siteUrl }: { siteUrl?: string }) {
  const { data, error, reload } = useResolver<any>('getPending');
  if (error) return <SectionMessage appearance="error" title="Could not load approvals"><Text>{error}</Text></SectionMessage>;
  return (
    <Stack space="space.200">
      <Text>Approve or reject in Jira by moving the item to Approved or Rejected. The stored action then runs once, or not at all.</Text>
      <Box><Button onClick={reload}>Refresh</Button></Box>
      <DynamicTable
        isLoading={!data}
        emptyView={<Text>Nothing is waiting for approval.</Text>}
        head={{ cells: [cell('key', 'Jira item'), cell('action', 'Action'), cell('approver', 'Approver role'), cell('created', 'Requested (UTC)')] }}
        rows={(data?.pending ?? []).map((p: any) => ({
          key: p.jiraKey,
          cells: [
            cell('key', siteUrl ? <Link href={`${siteUrl}/browse/${p.jiraKey}`} openNewTab>{p.jiraKey}</Link> : p.jiraKey),
            cell('action', p.action),
            cell('approver', p.approverRole),
            cell('created', p.createdAt.replace('T', ' ').slice(0, 19)),
          ],
        }))}
      />
    </Stack>
  );
}

const changesTable = (changed: any[]) => (
  <DynamicTable
    head={{ cells: [cell('record', 'Record'), cell('action', 'Action'), cell('what', 'Request'), cell('before', 'Was'), cell('after', 'Would be'), cell('rule', 'Because')] }}
    rows={changed.map((c: any) => ({
      key: String(c.record),
      cells: [
        cell('record', `#${c.record}`),
        cell('action', c.action),
        cell('what', c.summary),
        cell('before', <Lozenge appearance={RISK_LOOK[c.before] ?? 'neutral'}>{c.before}</Lozenge>),
        cell('after', <Lozenge appearance={RISK_LOOK[c.after] ?? 'neutral'}>{c.after}</Lozenge>),
        cell('rule', c.rule),
      ],
    }))}
  />
);

/** The draft: dry run against past decisions, then request a publish (approved by someone else in Jira). */
function DraftSection({ data, siteUrl, onChange }: { data: any; siteUrl?: string; onChange: () => void }) {
  const [result, setResult] = useState<any>(null);
  const [message, setMessage] = useState<string | null>(null);
  const call = (name: string, working: string, after?: () => void) => {
    setMessage(working);
    setResult(null);
    invoke<any>(name)
      .then((r: any) => {
        setMessage(r.ok ? r.summary ?? r.message : r.error);
        if (r.ok && r.changed) setResult(r);
        if (r.ok && after) after();
      })
      .catch((e) => setMessage(`Failed: ${String(e?.message ?? e)}`));
  };
  const jiraLink = (key: string) => (siteUrl ? <Link href={`${siteUrl}/browse/${key}`} openNewTab>{key}</Link> : <Text>{key}</Text>);
  return (
    <Stack space="space.100">
      <Heading size="small">Draft</Heading>
      <Text>Edit the draft page to propose changes. Nothing in it is in force until it is published, and someone who did not edit it must approve the publish in Jira.</Text>
      <Inline space="space.100" alignBlock="center">
        <Link href={data.draft.pageUrl} openNewTab>Open the draft page</Link>
        <Text>{data.draft.sameAsLive ? 'The draft is the same as the live policy.' : `The draft differs from the live policy (draft hash ${data.draft.hash}).`}</Text>
      </Inline>
      {data.draft.errors.length > 0 && (
        <SectionMessage appearance="warning" title="Some draft rows could not be read">
          <Stack space="space.050">
            {data.draft.errors.map((e: any) => <Text key={e.row}>{`Row ${e.row}: ${e.reason}.`}</Text>)}
          </Stack>
        </SectionMessage>
      )}
      {data.pending && (
        <SectionMessage appearance="information" title="A publish is waiting for approval">
          <Inline space="space.100">{jiraLink(data.pending.jiraKey)}<Text>{`requested by ${data.pending.requestedBy}. Dry run: ${data.pending.dryRun}`}</Text></Inline>
        </SectionMessage>
      )}
      <Inline space="space.100">
        <Button onClick={() => call('dryRunDraft', 'Running the draft against past decisions…')}>Dry run the draft against past decisions</Button>
        <Button appearance="primary" isDisabled={data.draft.sameAsLive || !!data.pending} onClick={() => call('requestPublish', 'Requesting a publish…', onChange)}>Request publish</Button>
      </Inline>
      {message && <Text>{message}</Text>}
      {result?.changed?.length > 0 && changesTable(result.changed)}
    </Stack>
  );
}

/** Shadow mode: the draft decides alongside the live policy; the ledger notes every disagreement. */
function ShadowSection({ data, onChange }: { data: any; onChange: () => void }) {
  const [message, setMessage] = useState<string | null>(null);
  const call = (name: string) => {
    invoke<any>(name)
      .then((r: any) => { setMessage(r.ok ? r.message : r.error); onChange(); })
      .catch((e) => setMessage(`Failed: ${String(e?.message ?? e)}`));
  };
  const shadow = data.shadow;
  return (
    <Stack space="space.100">
      <Heading size="small">Shadow mode</Heading>
      <Text>{shadow
        ? `On until ${shadow.endsAt.replace('T', ' ').slice(0, 16)} UTC with draft ${shadow.hash}. The live policy still decides; ${shadow.disagreements.length} call(s) so far where the draft would have decided differently.`
        : 'Off. Turn it on to evaluate the draft next to the live policy on real calls for 24 hours, without changing any decision.'}</Text>
      <Box>{shadow
        ? <Button onClick={() => call('stopShadow')}>Stop shadow mode</Button>
        : <Button isDisabled={data.draft.sameAsLive} onClick={() => call('startShadow')}>Start shadow mode for 24 hours</Button>}</Box>
      {message && <Text>{message}</Text>}
      {shadow?.disagreements?.length > 0 && (
        <DynamicTable
          head={{ cells: [cell('record', 'Record'), cell('action', 'Action'), cell('decision', 'Live decision'), cell('shadow', 'Draft would')] }}
          rows={shadow.disagreements.map((d: any) => ({
            key: d.record,
            cells: [cell('record', d.record), cell('action', d.action), cell('decision', d.decision), cell('shadow', d.shadow)],
          }))}
        />
      )}
    </Stack>
  );
}

function PolicyTab({ siteUrl }: { siteUrl?: string }) {
  const { data, error, reload } = useResolver<any>('getPolicy');
  if (error || (data && !data.ok)) {
    return (
      <SectionMessage appearance="error" title="Policy could not be read">
        <Text>{error ?? data.error}. Until it can be read, every action needs approval (fail-safe HIGH).</Text>
      </SectionMessage>
    );
  }
  if (!data) return <Text>Loading…</Text>;
  const live = data.live;
  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading size="small">{`Live policy: version ${live.version}`}</Heading>
        <Text>{`Hash ${live.hash}. ${live.jiraKey === '-'
          ? `Imported ${live.publishedAt} UTC from the policy page when versions were introduced.`
          : `Published ${live.publishedAt} UTC, requested by ${live.requestedBy}, approved by ${live.approvedBy} (${live.jiraKey}).`} Every ledger record names the version that decided it. The first matching row wins.`}</Text>
        <Inline space="space.100">
          <Link href={live.pageUrl} openNewTab>Open the policy page (a read-only copy)</Link>
          <Button onClick={reload}>Reload</Button>
        </Inline>
        {live.errors.length > 0 && (
          <SectionMessage appearance="warning" title="Some rows could not be read">
            <Stack space="space.050">
              {live.errors.map((e: any) => <Text key={e.row}>{`Row ${e.row}: ${e.reason}. Calls to that action need approval until it is fixed.`}</Text>)}
            </Stack>
          </SectionMessage>
        )}
        <DynamicTable
          emptyView={<Text>The policy has no rules; every action needs approval.</Text>}
          head={{ cells: [cell('row', 'Row'), cell('action', 'Action'), cell('condition', 'Condition'), cell('risk', 'Risk'), cell('approver', 'Approver')] }}
          rows={live.rules.map((r: any) => ({
            key: String(r.row),
            cells: [
              cell('row', String(r.row)),
              cell('action', r.action),
              cell('condition', r.condition),
              cell('risk', <Lozenge appearance={RISK_LOOK[r.risk] ?? 'neutral'}>{r.risk}</Lozenge>),
              cell('approver', r.approver),
            ],
          }))}
        />
      </Stack>
      <DraftSection data={data} siteUrl={siteUrl} onChange={reload} />
      <ShadowSection data={data} onChange={reload} />
      <Stack space="space.100">
        <Heading size="small">Published versions</Heading>
        <DynamicTable
          head={{ cells: [cell('v', 'Version'), cell('hash', 'Hash'), cell('at', 'Published (UTC)'), cell('req', 'Requested by'), cell('appr', 'Approved by'), cell('jira', 'Jira')] }}
          rows={data.versions.map((v: any) => ({
            key: String(v.version),
            cells: [cell('v', `v${v.version}`), cell('hash', v.hash), cell('at', v.publishedAt), cell('req', v.requestedBy), cell('appr', v.approvedBy), cell('jira', v.jiraKey)],
          }))}
        />
      </Stack>
    </Stack>
  );
}

function QuarantineTab() {
  const { data, error, reload } = useResolver<any>('getQuarantine');
  const [message, setMessage] = useState<string | null>(null);
  if (error) return <SectionMessage appearance="error" title="Could not load the quarantine list"><Text>{error}</Text></SectionMessage>;
  const r = data?.rules;
  const release = async (identity: string) => {
    const result: any = await invoke('releaseQuarantine', { identity });
    setMessage(result.ok ? result.message : result.error);
    reload();
  };
  return (
    <Stack space="space.200">
      {r && (
        <Text>{`Behaviour checks (fixed rules, no AI) make a call HIGH when: the agent made more than ${r.ratePerMinute} calls in a minute; ` +
          `it pays a vendor it created in the last ${r.newVendorMinutes} minutes; or it repeats spends within ${r.nearLimitPercent}% under the spend limit. ` +
          `After ${r.denials} denied or rejected calls within ${r.windowMinutes} minutes, the agent (platform + account) is quarantined: ` +
          `every call needs approval until an admin releases it here.`}</Text>
      )}
      <Box><Button onClick={reload}>Refresh</Button></Box>
      {message && <SectionMessage appearance="information"><Text>{message}</Text></SectionMessage>}
      <DynamicTable
        isLoading={!data}
        emptyView={<Text>No agent has been quarantined.</Text>}
        head={{ cells: [cell('who', 'Platform : account'), cell('agent', 'Agent (as reported)'), cell('reason', 'Why'), cell('since', 'Since (UTC)'), cell('state', 'State')] }}
        rows={(data?.quarantined ?? []).map((q: any) => ({
          key: q.identity,
          cells: [
            cell('who', q.identity),
            cell('agent', q.agent),
            cell('reason', q.reason),
            cell('since', q.startedAt.replace('T', ' ').slice(0, 16)),
            cell('state', q.releasedAt
              ? <Text>{`Released ${q.releasedAt.replace('T', ' ').slice(0, 16)} by ${q.releasedBy}`}</Text>
              : <Button appearance="warning" onClick={() => release(q.identity)}>Release</Button>),
          ],
        }))}
      />
    </Stack>
  );
}

function App() {
  const context = useProductContext();
  return (
    <Tabs id="agentgate-tabs">
      <TabList>
        <Tab>Runs</Tab>
        <Tab>Pending approvals</Tab>
        <Tab>Policy</Tab>
        <Tab>Quarantine</Tab>
      </TabList>
      <TabPanel><Box padding="space.200"><RunsTab /></Box></TabPanel>
      <TabPanel><Box padding="space.200"><PendingTab siteUrl={context?.siteUrl} /></Box></TabPanel>
      <TabPanel><Box padding="space.200"><PolicyTab siteUrl={context?.siteUrl} /></Box></TabPanel>
      <TabPanel><Box padding="space.200"><QuarantineTab /></Box></TabPanel>
    </Tabs>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
