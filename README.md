# ArbiterOS

**A policy gate, human approvals and a tamper-evident audit trail for AI agents working in Atlassian.**

AI agents can now act inside Jira and Confluence, both from Rovo and from outside clients such as Claude
over MCP. ArbiterOS puts one gate in front of those actions:

- **Policy as a Confluence page, changed under a two-person rule.** Rules live in a plain table that anyone can
  read. Changes are made on a draft page, dry-run against past decisions, and go live only when someone who
  didn't edit them approves the publish in Jira. Every decision names the policy version that made it.
- **Behaviour checks and quarantine.** Fixed rules that look across calls: too many calls a minute, paying a
  vendor the agent just created, and repeated amounts just under a limit become HIGH. An agent that keeps
  getting denied is quarantined until an admin releases it. A suite of 40 labelled attacks measures it:
  **false-allow rate 0 of 40** ([docs/attack-suite-results.md](docs/attack-suite-results.md)).
- **Risky actions wait for a human.** A HIGH-risk call creates a Jira approval item and does nothing until
  someone moves it to *Approved*. Then the stored action runs exactly once.
- **Every decision is recorded** in a hash-chained ledger. If someone edits a record directly in the database,
  verification catches it.
- **The same gate for Rovo and MCP.** Each action is defined once and exposed to both, so an outside agent
  cannot take a side door.

The demo scenario is vendor onboarding with fake vendors (Acme Cloud, Nimbus Analytics) and amounts in Indian rupees.

---

## How it works

```mermaid
flowchart LR
    R[Rovo agent] --> G
    M[Claude / any MCP client] --> G
    G{governedExecute} -->|reads| P[(Published policy version<br/>from the Confluence draft)]
    G -->|LOW| X[Run action now]
    G -->|HIGH| J[Create Jira approval item<br/>store the request]
    G -->|BLOCK| D[Deny]
    J -->|moved to Approved| T[Trigger runs stored action once]
    J -->|moved to Rejected| N[Not run; reason logged]
    X --> L[(Hash-chained ledger)]
    J --> L
    D --> L
    T --> L
    N --> L
    A[Auditor: query / verify] --> L
```

### 1. One gate: `governedExecute`
Four governed actions: `create_vendor`, `approve_spend`, `grant_system_access` and `publish_vendor_page`.
Every call, whether from Rovo or MCP, goes through the same function ([src/governed.ts](src/governed.ts)):

1. Validate the input (bad input becomes a `failed` record and nothing runs).
2. Load the policy and find the decision.
3. **BLOCK**: deny. **HIGH**: create an approval item and return `pending_approval` with its Jira key.
   **LOW**: run the action.
4. Write a ledger record in every case: platform (Rovo or MCP), agent, user, input, matched rule,
   decision and outcome.

The agent always gets back an honest status. Its instructions say it must never claim an action ran
unless the status is `done`.

**Who called?** A Rovo call carries an `agentId`, which is recorded as the agent. An MCP call doesn't say
which client it came from, so the optional `agent_name` input is stored as *self-reported*, never as a
verified identity. The user is always the Atlassian account behind the call.

### 2. Policy as a Confluence page
On first use the app creates a page called **ArbiterOS Policy** with a sample table (how changes to it are
made is under *Policy lifecycle* below):

| Action | Condition | Risk | Approver |
|---|---|---|---|
| approve_spend | amount_inr > 100000 | HIGH | finance-lead |
| approve_spend | amount_inr <= 100000 | LOW | - |
| grant_system_access | access_level = admin | HIGH | security-lead |
| grant_system_access | access_level = read | LOW | - |
| grant_system_access | access_level = write | BLOCK | - |
| create_vendor | data_access_level = sensitive | HIGH | legal-lead |
| create_vendor | data_access_level != sensitive | LOW | - |
| publish_vendor_page | always | LOW | - |
| * | (no matching rule) | HIGH | ops-lead |

- **Condition:** `field op value` with `>` `>=` `<` `<=` `=` `!=`, or `always`. Numbers compare as numbers;
  text compares case-insensitively.
- Rules are checked top to bottom and **the first match wins**. `*` is the catch-all.
- **Fail-safe:** a row that can't be read (unknown action, bad operator, HIGH without an approver…) makes
  that action HIGH; it never silently lets calls through. If the policy can't be loaded, every action is HIGH.
- The parser is deterministic and has no AI in it ([src/policy/parser.ts](src/policy/parser.ts)).
  The live policy is cached for 10 seconds, so a publish takes effect almost at once.
- **Split-spend check** ([src/policy/splitSpend.ts](src/policy/splitSpend.ts)): one large spend broken into
  small ones. For a spend the table marks LOW, the gate adds up that vendor's spends from the last 24 hours that
  ran *without* approval, and runs the combined amount through the same table. If the total matches a stricter
  row, that row decides: two ₹99,000 spends to one vendor give ₹1,98,000, so the second one goes to the finance
  lead, and the ledger says why. It only ever makes a decision stricter, and the limit still comes from the
  table. If the history can't be read, the spend is HIGH.
  Two spends sent at the same moment can't both slip through: the gate takes a short lock on the vendor
  ([src/db/spendLock.ts](src/db/spendLock.ts), a row keyed by vendor name) before reading the history and holds
  it until the ledger record is written, so the second spend waits and sees the first. If the lock stays busy
  for about 3 seconds, or can't be taken, the spend is HIGH. A crashed call's lock expires after a minute.
- **Policy replay** ([src/policy/replay.ts](src/policy/replay.ts)): runs every past first decision in the
  ledger through the current table (split-spend check included) and lists the ones that would come out
  differently, e.g. *"1 of 17 past decisions would come out differently"*. It only reads the ledger.

### Policy lifecycle: draft, dry run, two-person publish, versions
Editing the live rules directly would let one person change what agents may do. So
([src/policy/lifecycle.ts](src/policy/lifecycle.ts), [src/policy/publishFlow.ts](src/policy/publishFlow.ts)):

1. **Draft page.** People edit **ArbiterOS Policy (Draft)**. The gate never reads it.
2. **Dry run.** On the admin page, *Dry run the draft against past decisions* replays every past decision
   through the draft (replay, above) and sums it up, e.g. *"1 past spend would now run without approval,
   3 past spends would now need approval (4 of 23 past decisions change)"*.
3. **Two-person publish.** *Request publish* snapshots the draft table, stores its SHA-256 hash and the
   account IDs of everyone who saved the draft since the last publish (from the page's version history), and
   opens a Jira item with the dry run on it. If the person who requested it, or anyone who edited the draft,
   moves it to *Approved*, the app refuses, records `denied` and leaves the request waiting for someone
   else. When a different person approves, the app checks the snapshot still matches its hash and stores it as
   the next version.
4. **Versioned, hashed policy.** Published versions live in Forge SQL (`policy_versions`: number, rows,
   hash, who requested and approved it, the Jira key). The gate decides from the highest version, and every
   ledger record carries `policy_version` and `policy_hash`, so any decision reads as *"decided under v7, row
   3"*. The **ArbiterOS Policy** page becomes a copy the app rewrites on each publish; edits made there are
   ignored. On an install that predates versions, the existing table is imported as v1 on first use, so the
   rules in force don't change. Records written before versions have no such fields and hash exactly as before.
5. **Shadow mode (optional).** For 24 hours the draft is decided next to the live policy on every real call.
   It never changes a decision; where the two disagree, the record's matched rule gets a note such as
   *"· shadow: the draft (dad8a904ce17) would decide HIGH by row 1 …"*, and the Policy tab lists those calls.

### Behaviour checks and quarantine
The table decides one call at a time. [src/policy/behaviour.ts](src/policy/behaviour.ts) adds fixed rules (no
AI) that look at the last 24 hours of the ledger. They run after the table and the split-spend check and only
ever make a decision stricter:

| Check | Becomes HIGH when | Approver |
|---|---|---|
| Too fast | more than 10 calls in the last minute from the agent | catch-all row (`ops-lead`) |
| New vendor | a spend for a vendor the agent created in the last 60 minutes | the spend-limit row (`finance-lead`) |
| Near the limit | a spend within 5% under the table's spend limit, when the agent already made another such spend in the last 24 hours, to any vendor | the spend-limit row |
| Quarantine | 3 denied or rejected calls within 10 minutes: from then on **every** call is HIGH until an admin releases the agent | catch-all row |

- **Who "the agent" is:** the platform plus the Atlassian account it acts for. Not the agent's name: MCP
  clients report that themselves, and could rename themselves to escape a quarantine.
- The spend limit is read from the table (the lowest `amount_inr >` / `>=` row that isn't LOW), so it moves with
  the policy. The matched rule says which check fired and lists the records it counted, e.g. *"new-vendor
  check: this account created Orbit Data 1 minute(s) ago (record #32)"*.
- A quarantine is stored in Forge SQL (`quarantine`). The admin page's **Quarantine** tab lists it with a
  **Release** button; the release is written to the ledger (`release_quarantine`), and denials from before it
  don't count again. A BLOCK stays a BLOCK; a HIGH call made in quarantine gets a note on its matched rule.
- If the history or the quarantine list can't be read, a LOW call becomes HIGH (fail-safe).

### Measured attack suite
[tests/attackSuite.test.ts](tests/attackSuite.test.ts) runs 40 labelled attacks against the real gate,
approval flow, publish flow and hash-chain code, with an in-memory database, Jira and Confluence: prompt
injection in the reason and vendor fields, input tricks (negative, hex and infinite amounts, `ADMIN` in
capitals), split spends (same vendor, renamed vendor, several vendors just under the limit, two at the same
moment, a look-alike vendor paid at once), bursts, retry loops, a renamed quarantined agent, a reused
idempotency key, self-approval, a stored request edited before approval, a policy change while an approval
waits, duplicate Jira events, a forged approval, self-approved and tampered policy publishes, and ledger edits.
It also runs 8 ordinary calls that must still go through. Every `npm test` rewrites
[docs/attack-suite-results.md](docs/attack-suite-results.md) with what stopped each attack. Current result:
**false-allow rate 0 of 40; normal calls wrongly stopped 0 of 8.** That file also lists what the suite does
not cover.

### 3. Human approval in Jira
A HIGH call creates a work item in the **AGENTGATE** Jira space. The item names the approver role, the agent,
the platform, the agent's stated reason and the matched rule.

- **The request is stored on the app side** (Forge SQL), not taken from the ticket. Editing the ticket's
  description can't change what runs.
- **Approved:** a Jira trigger runs the stored action and comments the result on the item.
- **Rejected:** nothing runs. The approver's latest comment is recorded as the reason.
- **No self-approval.** The Atlassian account the agent acted for can't approve the agent's request: an agent
  can reach Jira through other tools as that account, so its approval proves nobody else looked. The app
  records `denied`, comments on the item and leaves the request waiting for someone else. Rejecting your own
  agent's request is always allowed. A one-person install can allow self-approval with the Forge variable
  `ALLOW_SELF_APPROVAL=true`; the ledger then marks the approval as a self-approval.
- **Runs at most once.** The trigger first "claims" the request with a single conditional update
  (`… SET status='processing' WHERE jira_key=? AND status='pending'`) and only continues if it changed
  exactly one row. Duplicate trigger deliveries, or moving the item back and approving it again, do nothing.
- **Bound to the exact request** ([src/approvals/requestHash.ts](src/approvals/requestHash.ts)). When the item
  is created, the app stores `request_hash = SHA-256(canonical JSON of {action, input, caller})` and shows its
  first 12 characters on the item as the *Request fingerprint*. On approval it recomputes the hash from the
  stored request and refuses to run if they differ, so editing the stored request in the database between
  request and approval is caught. Requests stored before this check existed have no hash and skip it.
- **The policy is checked again on approval.** If the table changed while the item waited and now says BLOCK,
  nothing runs and the ledger records `denied`. A HIGH or LOW answer, or a policy page that can't be read
  (fail-safe HIGH), lets the approved request run: a person has already approved it.

### Exactly once, even after a crash
Every call gets a **request ID**, written into the ledger record's input as `request_id`. An approval's
pending record and its later approved record carry the same ID.

Allowed actions (LOW, or approved) run through an **outbox** ([src/execution.ts](src/execution.ts)):

1. Write an intent row in `executions`: request R is *executing*.
2. Run the action. Spends, vendors and access grants store R under a unique index, so running R again adds
   nothing; publishing a vendor page rewrites the same page.
3. Write the ledger record.
4. Mark the intent *done*.

A crash between 1 and 4 leaves the intent *executing*. Every five minutes a scheduled trigger takes each intent
that has been *executing* for over two minutes (with a conditional update, so two runs can't take the same one),
looks for its ledger record by request ID, re-runs the action if the record is missing (a no-op if it had run),
writes the record with the note *recorded by the recovery job*, and marks it done.

**Retries from MCP clients.** Each action accepts an optional `idempotency_key`. The same user, action and key
always map to the same request ID; a retry returns the first call's result (marked `repeated`) instead of
running again, and gets `in_progress` while the first call is still running.

### 4. Tamper-evident ledger and auditor
Each record stores the hash of the record before it:

```
hash = SHA-256( prev_hash + canonical JSON of the record )      (first record: prev_hash = "GENESIS")
```

Changing any old record changes its hash and breaks every link after it. `verify_ledger` walks the chain
and names the first broken record ([src/ledger/hash.ts](src/ledger/hash.ts)).

**Anchors: catching a full rewrite.** The chain alone has a gap: someone with full database access could
edit a record *and* recompute every hash after it, and the chain would look fine again. So every hour a
scheduled trigger copies the latest record's hash to a Confluence page, **ArbiterOS Ledger Anchors**
(time, record number, full hash). That copy is outside the database, and Confluence keeps the page's
version history. Verification then also checks that every anchored record still has exactly its
anchored hash ([src/ledger/anchor.ts](src/ledger/anchor.ts)):

- A plain edit is caught by the chain: *"Ledger BROKEN at record #12"*.
- An edit with recomputed hashes passes the chain but fails an anchor: *"Ledger REWRITTEN: … record #16
  no longer matches the anchor written … so a record between #9 and #16 was changed"*. The range is
  between the last anchor that still matches and the first that doesn't, so more anchors give a tighter range.
- Records deleted from the end are caught too, because an anchor then points past the end.
- The app **refuses to anchor a ledger that doesn't verify**, so a tampered state never gets "blessed".
  Anchoring is skipped when nothing is new, which also makes a duplicate trigger run harmless.
- If the anchors page can't be read, verification says so as a warning rather than claiming it's intact.

Ask the agent **"Is the audit trail intact? What happened to the Acme Cloud spend requests?"** and it uses:
- `query_ledger`: search by action, decision or text (a vendor name, a Jira key). Each record has an ID such as `#3`, and the agent cites those IDs.
- `verify_ledger`: checks the whole chain and the anchors.
- `tamper_ledger` (**development only**): edits a record in the database without fixing its hash, so the
  demo can show verification catching it, and can restore it afterwards. It refuses to run outside the
  development environment. (Rovo's model declines a request to *rewrite* hashes, so that simulation is on
  the admin page instead.)

### Admin page
**Jira → Apps → ArbiterOS** has four tabs:
- **Runs:** the ledger, newest first, with the verification result (chain and anchors). Records that can no
  longer be trusted are marked *untrusted*. **Anchor now** writes an anchor immediately. In development only,
  **Demo tools** can edit a record without fixing its hash, simulate a full rewrite with recomputed hashes,
  and restore it.
- **Pending approvals:** items waiting in Jira, linked to the work items.
- **Policy:** the live version (number, hash, who published and approved it) and its rules as the app parsed
  them; the draft with **Dry run** and **Request publish**; shadow mode; and the list of published versions.
- **Quarantine:** the behaviour-check thresholds, quarantined agents and why, and **Release**.

---

## Install the app

[**Install ArbiterOS on your Atlassian site**](https://developer.atlassian.com/console/install/e1c14e79-fc7a-4495-9a30-2ecf7d81f0e6?signature=AYABeIqsCkkH4eZU1nOUyqZ857wAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB3HadLqxYiIMfCGp6%2F%2Fed2QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDKKx6FhSqxOnb9%2FvyAIBEIA7TmEcMs1DoK%2BOZHgr7d7FI4TEU7jODZA6Pr7kDhS34fZ381CYOqTXRC99%2FdFfEtDx6uwjv6uJl7rOvMYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHXU7HytocmvZHYSAM3iovyAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMTy9yY1o%2BKZaDPAfkAgEQgDvXGICy3OVFrwK0rO0HKWz3oUa6N9UUvJXGX%2F3cPRJghRDfU2caMaGTErVizJ1%2F68s%2FnsmLvQMdOUmEOAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEASvhLn2%2Bnl5DuYpevUThhGYAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAylHfSADY8ytSxwzHICARCAO1oaluZmS9l2p1X1o9qli5%2FLdMLJIW3PowOeUreqlOslYK8UkB8hNtH79i73LonJeztVXoF%2BYXihE3HRAgAAAAAMAAAQAAAAAAAAAAAAAAAAABlKHiN%2FDhL1TnqXU1Gwgcj%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIKnG4Dr1m6iRWR9Sgbti26%2BY69FELxIV7KNpJfK3oP5en3%2Fco7n3P6vdmxyKuII7vUM2QlPFrB7Km9F8RFlel0a78%3D&product=jira&product=confluence) (production build; Jira required, Confluence connected to the same installation). Then do the one-time steps under *Then, once per site* below.

## Setup (deploy your own copy)

You need an Atlassian Cloud site with Jira, Confluence and Rovo, Node.js 22 or 24, and the
[Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/).

```bash
npm install
forge register          # only if you are deploying your own copy: gives it a new app id
forge deploy
forge install -p Jira           # install into Jira FIRST
forge install -p Confluence     # then Confluence (it joins the same installation)
```

The app declares Jira as required and Confluence as optional (`app.compatibility`), so both products share
**one installation**: one database, one set of triggers and one MCP switch. Install Jira first.

**Then, once per site:**

1. **Create the approvals space in Jira** with the key **`AGENTGATE`** (any template).
   In *Space settings → Work types → Workflow*, add two statuses, **Approved** and **Rejected**, both with
   "Allow transitions from any status". (*Declined* also counts as a rejection.)
2. **Allow MCP clients** (optional, for Claude/Cursor): admin.atlassian.com → your site →
   *Site settings → Connected apps* → ArbiterOS → *View app details* → TOOLS →
   turn on **Expose tools to MCP-compatible apps**.
3. **Connect an MCP client** to `https://mcp.atlassian.com/forge/<your-app-id>`.
   In a development install the tool names end with the environment, e.g. `…_development`.
4. The **ArbiterOS Policy** page is created automatically in your first global Confluence space the first
   time an action runs, and imported as policy v1. To change the rules, edit **ArbiterOS Policy (Draft)**, then
   dry-run and request a publish on the admin page. Approving a publish needs a second person on the site.

**Try it** in Rovo chat by picking the *ArbiterOS* agent:
- "Onboard Acme Cloud as a cloud hosting vendor in India, internal data access": LOW, runs now.
- "Approve a spend of 240000 INR for Acme Cloud for the annual plan": HIGH, creates `AGENTGATE-1` and does not run yet.
- Move `AGENTGATE-1` to **Approved**: it runs and comments the result.
- "Is the audit trail intact?": the agent verifies the chain and cites record IDs.

---

## Permissions (least privilege)

| Scope | Why the app needs it |
|---|---|
| `read:page:confluence` | Read the policy page and find existing vendor pages |
| `write:page:confluence` | Create the sample policy page; publish vendor summary pages |
| `read:space:confluence` | Find a space to hold the policy page |
| `read:jira-work` | Read approval items, their comments and the space's work types |
| `write:jira-work` | Create approval items and comment the result on them |
| `read:jira-user` | Show the approver's display name in the ledger |

No external network access (egress), no secrets and no third-party services. Everything runs on and is
stored by Atlassian (Forge functions and Forge SQL), and the CLI reports the app as eligible for
**Runs on Atlassian**.

---

## Development

```bash
npm test          # 173 unit tests (vitest), including the 40-attack suite: parser, matcher, gate, split-spend, behaviour checks, replay, approvals, exactly-once and recovery, policy lifecycle, ledger, anchors, auditor, UI data
npm run typecheck
npm run lint      # forge lint
```

The logic is written as plain functions with their dependencies passed in, so the tests run without Forge.
Each module is small:

```
src/
  governed.ts          the gate: validate → decide → run / ask / deny → record
  index.ts             Forge entry points (thin wrappers)
  caller.ts            who is calling (Rovo agent or self-reported MCP client)
  policy/              table extraction, parser, matcher, loading from Confluence
  actions/             input rules and the four actions
  approvals/           Jira items, the idempotent claim, the status-change trigger
  ledger/              hash chain, storage, anchors, auditor helpers, dev-only tamper demo
  ui/ + frontend/      admin page backend and UI Kit page
  db/schema.ts         Forge SQL tables (migrations)
docs/day1-findings.md  platform checks and design decisions, with evidence
```

---

## Known limits (honest list)

- **One Rovo agent, two roles.** Forge rejected a second `rovo:agent` in this app ("Agent not allowed"), so
  the same agent does onboarding and auditing.
- **Tamper-evident, not tamper-proof.** Anchors catch a rewritten database, but records newer than the latest
  anchor (up to an hour) are protected by the hash chain only. Someone able to change *both* the database and
  the anchors page could hide an edit, though the page edit stays in Confluence's page history. Restricting
  who can edit the anchors page is a manual step today.
- Deleting the anchors page makes verification report "no anchors yet"; the deletion shows in Confluence's trash.
- **MCP agent names are self-reported.** The ledger labels them that way.
- **Single site.** Multi-product (`app.compatibility`) apps are a Forge preview feature, limited to one site.
- The policy must be the **first table** on the policy page.
- **Policy lifecycle edges.** A publish needs two people on the site, so a one-person demo can show the
  refusal but not a successful publish. Editors come from the draft page's newest 100 versions. A refused
  approval leaves the Jira item in *Approved* while the request still waits; it has to be moved back. Shadow
  mode compares the policy table only, without the split-spend check. Starting shadow mode needs no approval,
  because it never changes a decision.
- **Behaviour checks follow one platform + account.** A second Atlassian account, or the same person calling
  through Rovo instead of MCP, starts with a clean history. The rate, near-limit and new-vendor checks read
  the ledger without a lock (only same-vendor spends are locked), so a burst sent all at once can let a few
  extra calls past them. The thresholds are constants in code, not policy rows.
- **No self-approval needs a second person.** With it on (the default), a one-person site can't approve an
  agent's request at all; set `ALLOW_SELF_APPROVAL=true` there, which the ledger then records.
- **Exactly-once has edges.** A crash after the Jira item is created but before the call finishes can leave an
  item with no ledger record. Approval requests stored before request hashes existed skip the hash check. An
  `idempotency_key` reused with different inputs returns the first call's result rather than an error.
- **Split-spend window and replay are simple.** The window is a fixed 24 hours, vendors match by name
  (case-insensitive), and each spend call reads the whole ledger, which is fine at demo scale. Policy edits apply
  on save, so replay shows the effect of a change after it is live, not before.

## Roadmap (not built)

Agent discovery, ROI reporting, alerts, multiple approval workflows, pricing, SSO, Marketplace listing,
Teamwork Graph writes, and locking the anchors page so only the app can edit it.

---

Built for Codegeist 2026 with Atlassian Forge. All data in the demo is fictional.
