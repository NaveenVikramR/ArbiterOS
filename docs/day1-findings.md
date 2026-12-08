# Day-1 platform checks (2026-12-07)

All checks run live on a Jira + Confluence demo site, app deployed to the **development** environment.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Create, deploy, install (Jira + Confluence) | Pass | `forge deploy` + `forge install --demo-site` for both products |
| 2 | `rovo:agent` calls an `action` in Rovo chat | Pass | Agent called `ping`, returned correct hash |
| 3 | `rovo:mcp` tool callable from an outside client | Pass | claude.ai custom connector called `ping` at 12:27:04 UTC |
| 4 | Jira trigger sees a status change | Pass | Log: `issue updated PROC-124 status: Requested -> In Review` |
| 5 | Storage: Forge SQL | Pass | `sql-check` created table, inserted, counted 1 row |
| 6 | Node `crypto` SHA-256 in Forge runtime | Pass | `sha256("hello")` = `2cf24dba…9824` (correct) |

## What the action handler receives (from real logs)

**Called from Rovo chat:**
```
payload.context.agentId    = "<agent-id>"        <- present
payload.context.accountId  = "<account-id>"    
context.principal.accountId = "<account-id>"    
context.installContext     = "ari:cloud:jira::site/..."
```

**Called from Claude over MCP:**
```
payload.context.agentId    = (missing)
payload.context.accountId  = (missing)
context.principal.accountId = "<account-id>"       <- still present
context.installContext     = "ari:cloud:confluence::site/..."
```

Decisions for `governedExecute`:
- **Platform:** `payload.context.agentId` present -> `rovo`, otherwise -> `mcp`.
- **User:** always `context.principal.accountId` (present in both).
- **Agent:** Rovo gives an `agentId`. MCP gives nothing that names the client (Claude vs Cursor), so actions take an optional
  `agent_name` input; the ledger stores it as *self-reported*, never as verified identity.

## Gotchas found

- Module keys must be unique across the whole manifest (an `action` and a `function` cannot share a key).
- Do not set `"noEmit": true` in tsconfig: Forge compiles the TypeScript itself with ts-loader.
- Installing in Jira **and** Confluence creates two copies of the agent in Rovo ("AgentGate (Jira)", "AgentGate (Confluence)").
- The admin switch "Expose tools to MCP-compatible apps" is **per product install**. With only the Jira install enabled,
  Claude connected to the Confluence install and saw zero tools.
  Path: admin.atlassian.com -> site -> Site settings -> Connected apps -> app -> View app details -> TOOLS.
  (The Forge docs' "Apps > Sites > Connected apps" path is out of date.)
- Over MCP the tool is named `ping_development` (environment suffix) for a dev install.
- The `avi:jira:updated:issue` trigger fires on every field change; code must check the changelog for `field === 'status'`.

## Open question for the build (answered below)

Can a Jira-only install still create Confluence pages (for `publish_vendor_page`) and read the policy page?
No (403). The answer is one shared installation, see the next section.

## Architecture decision: one installation via `app.compatibility` (tested live)

Without it, installing in Jira and Confluence creates **two separate installations**, and we measured:
- each has its **own Forge SQL database** (row counts diverged: Jira 2 -> 3, Confluence 1);
- a Jira-only install gets `403 "The app is not installed on this instance"` from the Confluence API;
- external MCP calls were routed to the **Confluence** installation, so with tools enabled only on Jira, Claude saw no tools.

Fix: declare multiple-app compatibility in `manifest.yml` (Preview feature):

```yaml
app:
  compatibility:
    jira:
      required: true      # home: database, Jira triggers, approvals
    confluence:
      required: false     # policy page, vendor pages
```

After reinstalling (Jira first, then Confluence), `forge install list` shows **one installation ID** connected to both.
Measured: the same web trigger URL for both products, one shared database (rows 1 -> 2 across products),
Confluence API returns 200, and admin shows a **single** "Expose tools to MCP-compatible apps" switch.

Judge setup consequence: install into Jira first (`forge install -p Jira`), then Confluence.
Marketplace note from the docs: multi-app apps can only be listed as paid apps. Not relevant (no Marketplace listing planned).

## Later finding (Dec 8): only one Rovo agent per app here

Adding a second `rovo:agent` (a separate "AgentGate Auditor") fails `forge lint` / deploy with
`Agent not allowed (MANIFEST_INVALID_RULE)`, even for a minimal agent. The check runs on Atlassian's
side and is not in the CLI code; the rovo:agent and app-compatibility docs state no such limit.
Decision (agreed with the owner): one agent with two roles, onboarding and auditing, sharing the
same governed actions plus `query_ledger`, `verify_ledger` and the dev-only `tamper_ledger`.
`getAppContext().environmentType` returned `DEVELOPMENT` live, so the tamper guard works.
