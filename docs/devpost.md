# Devpost submission text (draft)

> Categories: **Apps for Business Teams**,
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
ArbiterOS puts one gate in front of agent actions. The demo is vendor onboarding (fictional vendors, amounts
in rupees) with four actions: create a vendor, approve spend, grant system access, publish a vendor page.

- **Policy is a Confluence table** (`Action | Condition | Risk | Approver`). LOW runs immediately, HIGH waits
  for a person, BLOCK is refused. A row the parser can't read makes that action HIGH, never silently allowed.
- **Policy changes need two people.** Rules are edited on a draft page and dry-run against every past
  decision ("1 past spend would now run without approval, 3 would now need approval"). Publishing opens a
  Jira item that the requester and the draft's editors cannot approve. Each published version is numbered
  and hashed, and every ledger record names the version that decided it. An optional shadow mode runs the
  draft next to the live policy for a day and notes every disagreement.
- **Behaviour checks and quarantine.** Fixed rules, no AI: more than 10 calls a minute, paying a vendor the
  agent created in the last hour, or repeating spends within 5% under the limit makes a call HIGH. Three
  denied or rejected calls in 10 minutes quarantine the agent (platform + account, so renaming itself doesn't
  help) until an admin releases it. The account an agent acts for can't approve that agent's requests.
- **Measured: false-allow rate 0 of 40.** A suite of 40 labelled attacks (prompt injection, split spends,
  self-approval, a tampered request, a policy edit mid-approval, retries, ledger edits) runs on every test run
  against the real gate code, plus 8 normal calls that must still go through (all 8 do).
- **HIGH means a Jira approval item.** The agent is told plainly that nothing has happened yet and gets the
  key. When the approver moves the item to *Approved*, the stored request runs **exactly once** and the
  result is commented back. *Rejected* keeps the approver's comment as the reason. The item shows a SHA-256
  fingerprint of the stored request; on approval the app checks it again, and re-checks the policy, before
  anything runs.
- **Exactly once, even after a crash.** Allowed actions write an intent before they run and are keyed by a
  request ID, so a recovery job can finish an interrupted run without doing it twice. MCP clients can send an
  `idempotency_key` and get the first result back on a retry.
- **Rovo and MCP share the same gate.** Each action is defined once and exposed both to the Rovo agent and as
  an MCP tool, so an outside agent can't bypass the policy.
- **Every decision is recorded in a hash-chained ledger.** The same agent can audit it ("Is the trail intact?
  What happened to the Acme spend?") and cites record numbers. If a record is edited in the database,
  verification names the record where the chain breaks.
- **Anchors catch a full rewrite.** Every hour the latest hash is copied to a Confluence page, outside the
  database. Someone who edits a record *and* recomputes every hash fools the chain, but not the anchors:
  verification reports the ledger as rewritten and narrows down where.
- **Split-spend check.** Two ₹99,000 spends to the same vendor within 24 hours add up to ₹1,98,000, so the
  second one goes for approval: the gate runs the combined amount through the same policy table. A short
  per-vendor lock means two spends sent at the same moment can't both slip through.
- **Policy replay.** After editing the table, the admin page shows which past decisions it would have decided
  differently, straight from the ledger.
- **An admin page in Jira** shows runs, pending approvals and the policy as the app parsed it.

## How we built it
- **Forge**, with one app installed across Jira and Confluence using multi-product compatibility, so both
  share one database, one set of triggers and one MCP switch.
- **Rovo agent** (`rovo:agent`) and **Forge MCP** (`rovo:mcp`) pointing at the same `action` modules.
- **Forge SQL** for the ledger and pending approvals; **Jira trigger** (`avi:jira:updated:issue`) for decisions;
  **UI Kit** for the admin page.
- **TypeScript** in small modules: policy parser, matcher, gate, approvals, ledger. The logic takes its
  dependencies as parameters, so 173 unit tests run without Forge.
- No AI in the decision path: the policy parser is deterministic, and SHA-256 comes from Node's `crypto`.
  The app makes no external calls and qualifies for **Runs on Atlassian**.

## Challenges we ran into
- **Two installs, two databases.** Installing in Jira and Confluence first gave us two separate
  installations with different data, and MCP calls went to the "wrong" one. Declaring Jira required and
  Confluence optional (`app.compatibility`) made it one installation.
- **Running an approval exactly once.** Triggers can be delivered more than once, and a person can move a
  ticket back and forth. A single conditional update claims the request (`pending → processing`), and only
  the call that changed exactly one row goes on.
- **Forge SQL hides duplicate keys.** A retry with an `idempotency_key` failed on the live site: a duplicate
  key comes back as a generic "Unknown SQL execution error", and `INSERT … ON DUPLICATE KEY UPDATE` reports one
  affected row for an existing key too. Five inserts relied on one or the other. Now a failed insert looks the
  key up: if the row is there, it was a duplicate; if not, the error is real.
- **Being honest about identity.** MCP calls don't say which client sent them, so the client's name is
  recorded as *self-reported*, never as verified.
- **A parser bug caught by tests:** `amount_inr >> 5` used to parse as a rule that never matched. Now it is
  rejected and the action falls back to HIGH.
- **Platform limits:** a second Rovo agent was rejected for this app, so one agent handles onboarding and
  auditing.
- **The gap in a hash chain.** A chain catches an edit, but not someone who recomputes every hash after it.
  We added anchors on a Confluence page, and made the app refuse to anchor a ledger that doesn't verify, so a
  tampered state can never be anchored as if it were trusted. Rovo's model (sensibly) declines to "rewrite an
  audit log", so the rewrite simulation for the demo lives on a development-only admin panel.

## Accomplishments that we're proud of
- The whole loop works live: a Rovo or MCP request, the policy decision, a Jira approval, the action running
  exactly once, a Confluence page, and a ledger the agent can audit.
- The agent never says an action ran when it is pending or denied.
- Least privilege: six scopes, each with a written reason.

## What we learned
Governance features only get used if they live in the tools people already use. A Confluence table and a
Jira status change are things every business team already understands. We also learned how much honest
status messages matter for agents: "not done yet, waiting for finance" is a feature.

## What's next
Locking the anchors page so only the app can edit it, discovering which agents are active, alerts, multiple approval workflows, and SSO-aware approver roles.

## Built with
forge, rovo-agents, forge-mcp, forge-sql, ui-kit, jira, confluence, typescript, node.js

## Try it
[Install link](https://developer.atlassian.com/console/install/e1c14e79-fc7a-4495-9a30-2ecf7d81f0e6?signature=AYABeIqsCkkH4eZU1nOUyqZ857wAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB3HadLqxYiIMfCGp6%2F%2Fed2QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDKKx6FhSqxOnb9%2FvyAIBEIA7TmEcMs1DoK%2BOZHgr7d7FI4TEU7jODZA6Pr7kDhS34fZ381CYOqTXRC99%2FdFfEtDx6uwjv6uJl7rOvMYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHXU7HytocmvZHYSAM3iovyAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMTy9yY1o%2BKZaDPAfkAgEQgDvXGICy3OVFrwK0rO0HKWz3oUa6N9UUvJXGX%2F3cPRJghRDfU2caMaGTErVizJ1%2F68s%2FnsmLvQMdOUmEOAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEASvhLn2%2Bnl5DuYpevUThhGYAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAylHfSADY8ytSxwzHICARCAO1oaluZmS9l2p1X1o9qli5%2FLdMLJIW3PowOeUreqlOslYK8UkB8hNtH79i73LonJeztVXoF%2BYXihE3HRAgAAAAAMAAAQAAAAAAAAAAAAAAAAABlKHiN%2FDhL1TnqXU1Gwgcj%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIKnG4Dr1m6iRWR9Sgbti26%2BY69FELxIV7KNpJfK3oP5en3%2Fco7n3P6vdmxyKuII7vUM2QlPFrB7Km9F8RFlel0a78%3D&product=jira&product=confluence) (production build). One-time setup (AGENTGATE space with Approved/Rejected statuses) is in the README.
