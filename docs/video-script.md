# Demo video script (draft)

> Target length: about 3 minutes. **Check the maximum length in the Codegeist rules on Devpost before recording.**

## Before you record (checklist)

- [x] MCP check passed (Dec 8, see docs/e2e-run.md). Reconnect the connector before recording so it shows the current tool list.
- [ ] Browser at 100% zoom, one window, notifications off. Close other tabs.
- [ ] Use a **new** fake vendor for the "create" shot. Acme Cloud and Nimbus Analytics already exist, and
      creating a duplicate fails. Suggested: *Zephyr Print Services* (fictional).
- [ ] Ledger is intact (Runs tab green) and the policy page has its 9 rows (BLOCK row included, no broken rows).
- [ ] AGENTGATE-3 (Payroll admin) is still pending, to show on the Pending tab.
- [ ] Rovo chat: pick the ArbiterOS agent before you start, so the shot doesn't show the picker.
- [ ] Press **Anchor now** on the Runs tab after scene 4 and again after scene 6, so there are several
      anchors and the REWRITTEN message names a narrow range of records.
- [ ] Rehearse 7b once: type the record number, then the buttons. Finish on *Restore* so the trail ends green.

---

## Scenes

| # | Time | On screen | Narration (say roughly this) |
|---|---|---|---|
| 1 | 0:00–0:20 | Title card, then Rovo chat open in Jira | "AI agents can now act inside Jira and Confluence, from Rovo and from outside tools like Claude. So who decides what an agent is allowed to do, and who can prove what it did? This is ArbiterOS." |
| 2 | 0:20–0:40 | Confluence: **ArbiterOS Policy** page, scroll the table | "The rules are a plain Confluence table: action, condition, risk, approver. LOW runs now, HIGH needs a human, BLOCK is never allowed. Anyone can read it; editing it changes behaviour on the next call, with no deploy." |
| 3 | 0:40–1:00 | Rovo: *"Onboard Zephyr Print Services, a print vendor in India, contact hello@zephyr.example, internal data access."* → confirm → reply shows **Done** + rule | "A low-risk request runs straight away, and the agent says which rule allowed it." |
| 4 | 1:00–1:45 | Rovo: *"Approve a 240000 INR spend for Zephyr Print Services for annual printing."* → reply says **NOT done yet**, key AGENTGATE-n. Open the Jira item: description, approver role, matched rule. Move it to **Approved**. Refresh: the ArbiterOS comment says it ran. | "₹2,40,000 is over the finance limit, so nothing happens yet, and the agent says so plainly. It never claims a pending action ran. ArbiterOS opens a Jira item for the finance lead. The request is stored by the app, so editing the ticket can't change what runs. When it's approved, the stored action runs exactly once, and the result is commented back." |
| 5 | 1:45–2:05 | claude.ai with the ArbiterOS connector: *"Approve a 300000 INR spend for Nimbus Analytics."* → "NOT done… AGENTGATE-n" | "The same actions are exposed to outside agents over Atlassian's MCP server, and they hit the same gate. Claude gets the same answer Rovo would: pending, with the approval key." |
| 6 | 2:05–2:15 | Rovo: *"Give Zephyr Print Services write access to CRM."* → **Denied** | "And a BLOCK rule is simply refused." |
| 7a | 2:15–2:30 | Rovo: *"Is the audit trail intact? What happened to the Zephyr spend?"* → answer cites record IDs | "Every decision goes into a hash-chained ledger: each record includes the hash of the one before it. The same agent audits it and cites record numbers." |
| 7b | 2:30–2:55 | Jira → Apps → ArbiterOS, Runs tab, **Demo tools**: record 12 → *Edit without fixing hash* → red **BROKEN at #12** → *Restore*. Then *Simulate full rewrite* → red **REWRITTEN**, untrusted rows → *Restore* → green. Open the anchors page for one second. | "Edit a record in the database and the chain breaks. A smarter attacker recomputes every hash, and the chain looks fine. But every hour ArbiterOS copies the latest hash to a Confluence page, outside the database, and that copy no longer matches. It even refuses to anchor a ledger that doesn't verify." |
| 8 | 2:55–3:10 | Same page: Pending tab (AGENTGATE-3), Policy tab | "Admins get one page: every run, what's waiting for approval, and the policy as the app actually reads it. One gate for Rovo and MCP, running entirely on Atlassian, with least-privilege scopes. ArbiterOS." |

## Fallbacks
- Rovo asks for confirmation before each action. Keep it in the shot: it shows the user stays in control.
- If the trigger is slow after **Approved**, cut, wait about 10 seconds and refresh. Don't speed up the footage in a way that hides the refresh.
- If scene 5 can't be recorded, end scene 4 with: "The same actions are also exposed over MCP." Don't show an MCP result that wasn't run.
