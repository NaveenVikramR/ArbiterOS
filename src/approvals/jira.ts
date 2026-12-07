// Creates the Jira approval work item for a HIGH call.
// Built next (Dec 11-12): AGENTGATE project item, stored pending payload, trigger on Approved/Rejected.
// Until then a HIGH call is recorded honestly as failed, and nothing runs.

import { ApprovalRequest } from '../governed';

export async function createApproval(_request: ApprovalRequest): Promise<{ jiraKey: string }> {
  throw new Error('the Jira approval flow is not built yet');
}
