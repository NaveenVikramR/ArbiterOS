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

## Not covered here
- MCP path (Claude). Verified on day 1 with `ping`; the governed tools over MCP still need a run from the
  claude.ai Chat tab.
- Rejection comment text from 6.5.0: unit-tested, not yet seen live.
- AGENTGATE-3 (Payroll admin) is left pending on purpose for the demo.
