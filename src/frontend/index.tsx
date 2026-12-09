// Admin page (UI Kit). Three tabs: Runs (the ledger), Pending approvals, Policy.
// It only displays data; every change still goes through the agent, Jira or the policy page.
// Policy replay only reads the ledger.
// The one exception is "Anchor now", which adds the latest ledger hash to the anchors page.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Inline, Link, Lozenge, SectionMessage, Stack, Tab, TabList, TabPanel, Tabs, Text, Textfield,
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
            cell('platform', r.platform === 'rovo' ? 'Rovo' : 'MCP'),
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

/** Runs every past decision through the current policy and lists the ones that would change. Read-only. */
function PolicyReplay() {
  const [result, setResult] = useState<any>(null);
  const [message, setMessage] = useState<string | null>(null);
  const run = () => {
    setMessage('Replaying…');
    setResult(null);
    invoke<any>('replayPolicy')
      .then((r: any) => { setMessage(r.ok ? r.message : `Replay failed: ${r.error}`); setResult(r.ok ? r : null); })
      .catch((e) => setMessage(`Replay failed: ${String(e?.message ?? e)}`));
  };
  return (
    <Stack space="space.100">
      <Text>After changing the table, check which past decisions it would have decided differently (including the split-spend check). This reads the ledger and changes nothing.</Text>
      <Box><Button onClick={run}>Replay the policy against past decisions</Button></Box>
      {message && <Text>{message}</Text>}
      {result?.changed?.length > 0 && (
        <DynamicTable
          head={{ cells: [cell('record', 'Record'), cell('action', 'Action'), cell('what', 'Request'), cell('before', 'Was'), cell('after', 'Would be'), cell('rule', 'Because')] }}
          rows={result.changed.map((c: any) => ({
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
      )}
    </Stack>
  );
}

function PolicyTab() {
  const { data, error, reload } = useResolver<any>('getPolicy');
  if (error || (data && !data.ok)) {
    return (
      <SectionMessage appearance="error" title="Policy page could not be read">
        <Text>{error ?? data.error}. Until it can be read, every action needs approval (fail-safe HIGH).</Text>
      </SectionMessage>
    );
  }
  return (
    <Stack space="space.200">
      <Text>Rules come from the Confluence page; edit the table there. The first matching row wins.</Text>
      {data && <Box><Link href={data.pageUrl} openNewTab>Open the policy page</Link></Box>}
      {data?.errors?.length > 0 && (
        <SectionMessage appearance="warning" title="Some rows could not be read">
          <Stack space="space.050">
            {data.errors.map((e: any) => <Text key={e.row}>{`Row ${e.row}: ${e.reason}. Calls to that action need approval until it is fixed.`}</Text>)}
          </Stack>
        </SectionMessage>
      )}
      <Box><Button onClick={reload}>Reload policy</Button></Box>
      <DynamicTable
        isLoading={!data}
        emptyView={<Text>The policy has no rules; every action needs approval.</Text>}
        head={{ cells: [cell('row', 'Row'), cell('action', 'Action'), cell('condition', 'Condition'), cell('risk', 'Risk'), cell('approver', 'Approver')] }}
        rows={(data?.rules ?? []).map((r: any) => ({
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
      <PolicyReplay />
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
      </TabList>
      <TabPanel><Box padding="space.200"><RunsTab /></Box></TabPanel>
      <TabPanel><Box padding="space.200"><PendingTab siteUrl={context?.siteUrl} /></Box></TabPanel>
      <TabPanel><Box padding="space.200"><PolicyTab /></Box></TabPanel>
    </Tabs>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
