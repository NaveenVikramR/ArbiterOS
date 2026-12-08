# Devpost submission text (draft)

> Placeholder name "AgentGate"; swap in the final name. Categories: **Apps for Business Teams**,
> **Best app with Atlassian MCP**, **Best Agents (Rovo)**.

**Tagline:** One policy gate, human approvals and a tamper-evident audit trail for every AI agent action in Jira and Confluence.

---

## Inspiration
Agents can now *do* things in Atlassian: create records, approve spend, grant access. Many come from
outside, too: Claude, Cursor and others connect through Atlassian's MCP server. Teams want that speed, but
they need three answers before they let an agent touch real work: *What is it allowed to do? Who signs off
on the risky things? Can we prove what happened afterwards?* We wanted those answers to live where teams
already work: a Confluence page for the rules, a Jira item for the sign-off.

## What it does
AgentGate puts one gate in front of agent actions. The demo is vendor onboarding (fictional vendors, amounts
in rupees) with four actions: create a vendor, approve spend, grant system access, publish a vendor page.

- **Policy is a Confluence table** (`Action | Condition | Risk | Approver`). LOW runs immediately, HIGH waits
  for a person, BLOCK is refused. Edits apply on the next call, with no deploy. A row the parser can't read
  makes that action HIGH, never silently allowed.
- **HIGH means a Jira approval item.** The agent is told plainly that nothing has happened yet and gets the
  key. When the approver moves the item to *Approved*, the stored request runs **exactly once** and the
  result is commented back. *Rejected* keeps the approver's comment as the reason.
- **Rovo and MCP share the same gate.** Each action is defined once and exposed both to the Rovo agent and as
  an MCP tool, so an outside agent can't bypass the policy.
- **Every decision is recorded in a hash-chained ledger.** The same agent can audit it ("Is the trail intact?
  What happened to the Acme spend?") and cites record numbers. If a record is edited in the database,
  verification names the record where the chain breaks.
- **An admin page in Jira** shows runs, pending approvals and the policy as the app parsed it.

## How we built it
- **Forge**, with one app installed across Jira and Confluence using multi-product compatibility, so both
  share one database, one set of triggers and one MCP switch.
- **Rovo agent** (`rovo:agent`) and **Forge MCP** (`rovo:mcp`) pointing at the same `action` modules.
- **Forge SQL** for the ledger and pending approvals; **Jira trigger** (`avi:jira:updated:issue`) for decisions;
  **UI Kit** for the admin page.
- **TypeScript** in small modules: policy parser, matcher, gate, approvals, ledger. The logic takes its
  dependencies as parameters, so 59 unit tests run without Forge.
- No AI in the decision path: the policy parser is deterministic, and SHA-256 comes from Node's `crypto`.
  The app makes no external calls and qualifies for **Runs on Atlassian**.

## Challenges we ran into
- **Two installs, two databases.** Installing in Jira and Confluence first gave us two separate
  installations with different data, and MCP calls went to the "wrong" one. Declaring Jira required and
  Confluence optional (`app.compatibility`) made it one installation.
- **Running an approval exactly once.** Triggers can be delivered more than once, and a person can move a
  ticket back and forth. A single conditional update claims the request (`pending → processing`), and only
  the call that changed exactly one row goes on.
- **Being honest about identity.** MCP calls don't say which client sent them, so the client's name is
  recorded as *self-reported*, never as verified.
- **A parser bug caught by tests:** `amount_inr >> 5` used to parse as a rule that never matched. Now it is
  rejected and the action falls back to HIGH.
- **Platform limits:** a second Rovo agent was rejected for this app, so one agent handles onboarding and
  auditing.

## Accomplishments that we're proud of
<!-- TODO: after the MCP check passes, change "a Rovo request" to "a Rovo or MCP request". -->
- The whole loop works live: a Rovo request, the policy decision, a Jira approval, the action running
  exactly once, a Confluence page, and a ledger the agent can audit.
- The agent never says an action ran when it is pending or denied.
- Least privilege: six scopes, each with a written reason.

## What we learned
Governance features only get used if they live in the tools people already use. A Confluence table and a
Jira status change are things every business team already understands. We also learned how much honest
status messages matter for agents: "not done yet, waiting for finance" is a feature.

## What's next
Anchoring the ledger's latest hash outside the database (today it is tamper-evident, not tamper-proof),
discovering which agents are active, alerts, multiple approval workflows, and SSO-aware approver roles.

## Built with
forge, rovo-agents, forge-mcp, forge-sql, ui-kit, jira, confluence, typescript, node.js

## Try it
Install link: *(added after the production deploy)*. Setup steps are in the README.
