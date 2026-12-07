// Works out who is calling, from what Forge passes to an action handler.
// Learned from real logs on day 1 (see docs/day1-findings.md):
//   - Rovo calls carry payload.context.agentId; MCP calls do not.
//   - context.principal.accountId is present for both.

import { Caller } from './governed';

export function callerFromForge(payload: any, context: any): Caller {
  const agentId: string | undefined = payload?.context?.agentId;
  const selfReported = String(payload?.agent_name ?? '').trim();
  const user = String(context?.principal?.accountId ?? payload?.context?.accountId ?? 'unknown');

  if (agentId) {
    return { platform: 'rovo', agent: `Rovo agent ${agentId}`, user };
  }
  return {
    platform: 'mcp',
    agent: selfReported ? `${selfReported} (self-reported)` : 'unnamed MCP client',
    user,
  };
}
