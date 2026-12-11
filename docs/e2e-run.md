# End-to-end run (2026-12-08)

Run live on the demo site, development environment (app 6.4.0, fixes below in 6.5.0), through Rovo
chat with the ArbiterOS agent (then still called AgentGate), Jira, Confluence and the admin page. Every row passed.

| # | What was done | Expected | Result |
|---|---|---|---|
| 1 | Create Acme Cloud (internal data) | LOW, runs | Done, row 6, ledger #1 |
| 2 | ₹2,40,000 spend | HIGH, finance-lead | Pending, AGENTGATE-1, #2 |
| 3 | Approve AGENTGATE-1 | Runs once, comments | Executed, #3; re-approving did nothing (log: "no pending request") |
| 4 | ₹5,00,000 spend, then comment + Rejected | Not run, reason kept | Rejected, #4/#5, reason "Budget frozen until Q1" in ledger |
| 5 | Three requests in one message: Jira read / Payroll admin / publish page | LOW / HIGH / LOW | Done #6, pending AGENTGATE-3 #7, page published #8 |
| 6 | Vendor page content | Only what actually happened | Shows ₹2,40,000 (not the rejected ₹5,00,000) and Jira read (not pending Payroll) |
| 7 | Create Nimbus Analytics (sensitive data) | HIGH, legal-lead | Pending AGENTGATE-4 #9; approved, then created #10 |
| 8 | Admin page, Pending tab | Lists open items with links | AGENTGATE-3 and -4 listed, links go to /browse/KEY |
| 9 | Policy page edit: add `grant_system_access \| access_level = write \| BLOCK` | Live, no redeploy | Policy tab showed row 9 at once |
| 10 | Write access to CRM | Denied | Denied by row 9, #11 |
| 11 | Policy page edit: add broken row `approve_spend \| amount_inr >> 5 \| LOW` | Fail-safe HIGH | Policy tab flagged row 10; a ₹50,000 spend (normally LOW) went to approval, AGENTGATE-5, #12 |
| 12 | Remove broken row; reject AGENTGATE-5 | Clean up | Done, #13 |
| 13 | Auditor: "Is the trail intact? What happened to Acme Cloud spend?" | Verify + cited answer | "All 5 records verified", answer cited #1–#5 (run earlier the same day) |
| 14 | Tamper #6 (dev-only), Runs tab re-verify | Broken from #6 | "BROKEN at record #6", #6–#13 marked untrusted, #1–#5 trusted |
| 15 | Restore #6, re-verify | Intact again | "All 13 records verified" |

Also confirmed: approval items are now created as the Task work type (AGENTGATE-3 onward).

## Changes made after the run (6.5.0)
- The Jira comment on a rejected item now includes the approver's reason (before, only the ledger had it).
- The sample policy has a BLOCK row (`grant_system_access | access_level = write`), so a fresh install shows
  all three outcomes. The demo site's page already has it from step 9.

## MCP run (later the same day, app 6.6.0, named ArbiterOS)
Run from Claude Code through the app's MCP connector (development tools, names ending `_development`).

| # | What was done | Expected | Result |
|---|---|---|---|
| 16 | Connector tool list | 4 governed actions + query and verify; no tamper | Exactly those 6 tools |
| 17 | ₹30,000 spend for Acme Cloud over MCP | LOW, runs | Done by row 2, #14 |
| 18 | ₹3,00,000 spend for Nimbus Analytics over MCP | HIGH, nothing runs | Pending, AGENTGATE-6, #15 |
| 19 | Ledger records for those calls | Platform MCP, agent self-reported | `platform: mcp`, `agent: Claude (self-reported)` on #14 and #15 |
| 20 | Comment on AGENTGATE-6, then Rejected | Not run, reason in the Jira comment | Rejected #16; the app's comment quoted the reason |
| 21 | verify_ledger over MCP | Intact | "all 16 records verified" |

Found in step 20: an approver comment ending in a full stop produced "done.. Ledger record". Fixed in development 6.7.0 and production 2.2.0
(the Jira comment drops the trailing full stop; the ledger keeps the comment exactly as written), with a test.

## Anchors (2026-12-09, development 6.8.0 to 6.10.0; deployed to production 2.3.0)
Ledger anchors were added after the main run: the latest hash is copied hourly to the Confluence page
*ArbiterOS Ledger Anchors*, and verification checks the anchors as well as the chain.

| # | What was done | Expected | Result |
|---|---|---|---|
| 22 | *Anchor now* on the Runs tab | Page created, one row for the latest record | Anchored #16; page created with one row |
| 23 | *Anchor now* again | Nothing new, no row added | "Nothing new: record #16 is already anchored"; page version unchanged |
| 24 | Hourly trigger | Runs, skips when nothing is new | Log: `anchor nothing-new` |
| 25 | Dev tool *Simulate full rewrite* on #12 | Chain passes, anchors fail | "Ledger REWRITTEN … record #16 no longer matches the anchor"; #1–#16 untrusted (only one anchor, so a wide range) |
| 26 | verify_ledger over MCP during the rewrite | Same verdict | `level: broken`, same message |
| 27 | *Anchor now* during the rewrite | Refused | "Not anchored. Ledger REWRITTEN …" |
| 28 | *Restore* #12 | Original hashes back, intact | "all 16 records verified … matches the latest anchor" (page and MCP) |

Also found: Rovo's model declined "rewrite record 12" (it reported the tool as unavailable and never called
it), while a plain "tamper" request still worked. The rewrite simulation therefore lives on the admin page
(development only) instead of in the Rovo action.

## Split-spend check and policy replay (2026-12-09, development 6.11.0; deployed to production 2.4.0)

| # | What was done | Expected | Result |
|---|---|---|---|
| 29 | MCP approve_spend ₹99,000, Zephyr Print Services | LOW, runs | Done, record #22, row 2 |
| 30 | Same again, a minute later | Held: ₹1,98,000 in 24 hours crosses row 1 | Pending, AGENTGATE-9, record #23: "split-spend check: ₹99,000 already spent … (records #22) + ₹99,000 = ₹1,98,000, which matches row 1" |
| 31 | *Replay the policy against past decisions* on the Policy tab | Lists real differences only | "1 of 17 past decisions would come out differently": #12 (₹50,000, HIGH while a policy row was broken during testing) would now be LOW |

## Same-moment spends (2026-12-09, development 6.12.0; deployed to production 2.5.0)

| # | What was done | Expected | Result |
|---|---|---|---|
| 32 | Two MCP approve_spend calls for ₹60,000 to Nimbus Analytics, sent together | First runs; second is held (₹1,20,000 crosses row 1) | #24 done (row 2); #25 pending, AGENTGATE-10: "split-spend check: ₹60,000 already spent … (records #24) + ₹60,000 = ₹1,20,000, which matches row 1" |

The records are 2.8 seconds apart, so this run shows the lock table working on the real database but does not
prove the two calls overlapped. The overlap itself is covered by a unit test that runs both calls at once: without
the lock both go through, with it the second goes for approval.

## Approvals bound to the request, and exactly-once execution (2026-12-09, development 6.13.0; deployed to production 2.6.0)

| # | What was done | Expected | Result |
|---|---|---|---|
| 33 | MCP approve_spend ₹2,500 for Acme Cloud | LOW, runs through the outbox; migrations v007 to v016 apply | Done, record #26; its input carries `request_id` |
| 34 | MCP approve_spend ₹1,80,000 for Acme Cloud | HIGH; the item shows the request fingerprint | Pending, AGENTGATE-11, record #27; the item shows "Request fingerprint: 90d83e6634b7 (SHA-256 of the stored request, checked again before it runs)" |
| 35 | verify_ledger over MCP | Intact; request IDs don't affect the chain | "all 27 records verified" |

Not run live: an `idempotency_key` retry (this MCP client had the tool list from before the new input existed),
approving AGENTGATE-11, and a real crash. Those paths are covered by unit tests, including a simulated crash
after the action ran that ends with one action and one ledger record.

## Policy lifecycle (2026-12-09, development 6.14.0 to 6.16.0; deployed to production 2.7.0)

| # | What was done | Expected | Result |
|---|---|---|---|
| 36 | First call after deploy (MCP ₹70,000 Acme Cloud) | Old table imported as v1; record names it | Record #28 has `policy: v1 (3a48daee3792)` (it went to approval by the split-spend check); Policy tab shows v1 "imported from the policy page"; draft page created |
| 37 | Draft row 1 changed to `amount_inr > 50000`; *Dry run* | Summary of what changes | "1 past spend would now run without approval, 2 past spends would now need approval (3 of 22 past decisions change)" with #12, #22, #24 |
| 38 | *Start shadow mode*; MCP ₹60,000 Acme Cloud | Runs under v1; ledger notes the draft disagrees | Done, record #29: "row 2 … LOW · shadow: the draft (dad8a904ce17) would decide HIGH by row 1 …" |
| 39 | *Request publish* | Jira item with the dry run and hash | AGENTGATE-13 "Policy change: publish the draft as version 2", hash dad8a904ce17, 4 changes listed; record #30 `publish_policy` pending |
| 40 | The requester moves AGENTGATE-13 to Approved | Refused by the two-person rule; still v1 | Comment "can't approve this publish because they requested this publish"; record #31 `denied`; live policy still v1 |
| 41 | verify_ledger | Old records without policy fields still verify | "all 31 records verified" |

First run on the Policy tab failed with "Unknown SQL execution error": Forge SQL doesn't accept `LIMIT ?` as a
bound parameter. Fixed in 6.15.0 by writing the checked number into the query.

Not run live: a successful publish. It needs a second person on the site. Unit tests cover it, including a
duplicate trigger, a rejection, and a snapshot changed in the database.

Left on the demo site: AGENTGATE-13 waiting (in Approved, refused), shadow mode on until 2026-12-10 17:31 UTC,
and the draft's row 1 at `amount_inr > 50000`.

## Behaviour checks, quarantine, self-approval, duplicate keys (2026-12-10 to 11, development 6.17.0 to 6.19.0; deployed to production 2.8.0)

`ALLOW_SELF_APPROVAL=true` is set in development and production on the demo site, which has one person.

| # | What was done | Expected | Result |
|---|---|---|---|
| 42 | MCP create vendor *Orbit Data* (internal), then a ₹20,000 spend to it | Vendor created; spend HIGH by the new-vendor check | #32 done; #33 pending as AGENTGATE-14: "new-vendor check: this account created Orbit Data 1 minute(s) ago (record #32)" |
| 43 | MCP ₹2,000 spend with an `idempotency_key`, sent twice (6.17.0) | Second call returns the first result | **Bug:** second call failed, nothing done (#35): "could not check the idempotency_key (Unknown SQL execution error)" |
| 44 | Same key again after a first fix that used `ON DUPLICATE KEY UPDATE` (6.18.0) | First result returned | **Bug:** the call went through the gate again (#36, #37); the spends table's request-ID key stopped a second spend ("already done for this request; nothing added"). Forge SQL reports 1 affected row for an existing key |
| 45 | Fixed in 6.19.0 (a failed insert looks the key up); new key sent twice | Second call returns the first result | Record #38 done; the retry came back `repeated: true` with record #38, nothing ran again |
| 46 | Three MCP write grants (BLOCK) | Denied | #39, #40, #41 denied |
| 47 | A read grant (normally LOW), with a different `agent_name` | HIGH: quarantine starts; renaming doesn't help | #42 pending as AGENTGATE-15: "quarantine started: 3 denied or rejected calls within 10 minutes (records #39, #40, #41)" |
| 48 | verify_ledger | Intact | "all 37 records verified" after #37 |

Forge SQL lesson: neither the error text nor `affectedRows` tells a duplicate key from a new row, so the five
inserts that can meet an existing key (ledger, spend lock, outbox intent, idempotency, policy version) now go
through `src/db/insertOnce.ts`. Conditional UPDATEs (`… WHERE status = 'pending'`) still read `affectedRows`;
that is safe, because once another call has changed the row the condition matches nothing.

Not yet run live: releasing the quarantine on the admin page, and a refused self-approval in Jira (the
browser session had signed out). The near-limit and rate checks were not triggered live; the unit tests and
the attack suite cover them.

## Not covered here
- AGENTGATE-3 (Payroll admin) is left pending on purpose for the demo.
