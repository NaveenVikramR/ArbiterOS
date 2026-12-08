# Privacy policy: ArbiterOS

**Last updated:** 8 December 2026

ArbiterOS is an Atlassian Forge app built as a hackathon project for Codegeist 2026. It checks actions requested by AI
agents against a policy, routes risky ones to a person for approval, and keeps an audit trail. This policy explains
what data the app handles and where it stays.

## Where your data lives
ArbiterOS runs entirely on Atlassian's Forge platform. All of its data is stored in the Atlassian site where it is
installed, in Forge-hosted storage (Forge SQL) and in your own Jira and Confluence. **The app makes no network calls
outside Atlassian, uses no third-party services, and never sends your data to the developer.** ArbiterOS is
eligible for Atlassian's *Runs on Atlassian* program, which covers apps that do not send data outside Atlassian.

## What the app stores
In Forge SQL, inside your site's installation:

| Data | What is in it | Personal data? |
|---|---|---|
| Audit ledger | For each agent request: time, platform (Rovo or MCP), agent identifier, the **Atlassian account ID** of the user behind the request, the action and its inputs, the matched policy rule, the decision, the outcome and the related Jira key. For approved or rejected requests: the approver's **display name**, and for rejections the text of the approver's latest comment, which is kept as the reason. | Yes: account IDs, display names, and whatever people type into requests or comments |
| Pending approvals | The stored request for each approval item, including the requesting user's account ID | Yes: account IDs |
| Vendors, spend and access records | Whatever users or agents enter for a vendor: name, category, country, contact, amounts, systems | Only if someone enters personal details, e.g. a named contact |

In your own Jira and Confluence, the app also creates:
- **Jira work items** in the `AGENTGATE` space for approvals, with comments.
- **Confluence pages:** the policy page, vendor summary pages, and the *Ledger Anchors* page. The anchors page
  holds only times, record numbers and hashes, no personal data.

These are normal Jira and Confluence content, subject to your site's own permissions and retention.

App logs (Forge platform logs, visible to the developer) record only the Jira key and the decision of approval
events. They contain no account IDs, names or request contents.

## Why the data is stored
Only to provide the app's purpose: enforcing the policy, running approved actions exactly once, and keeping a
tamper-evident record of who asked for what and what happened. The data is not used for analytics, advertising or
anything else, and is not sold or shared.

## How long it is kept
Ledger and approval records are kept while the app is installed, because an audit trail that drops records
cannot be verified. Data in Forge storage is managed by Atlassian's Forge platform. Uninstalling the app removes
the developer's ability to use it, and deletion after uninstall follows Atlassian's Forge data policies. Jira items
and Confluence pages the app created stay in your site until you delete them.

## Your choices
- Site admins can uninstall the app at any time.
- Removing individual ledger records is not supported by the app, because any change breaks the hash chain by
  design. For questions or deletion requests, contact the developer below.

## Children
The app is a business tool and is not directed at children.

## Changes
Changes to this policy will be published at this address with a new "Last updated" date.

## Contact
Questions, privacy requests and deletion requests: open an issue at
https://github.com/NaveenVikramR/ArbiterOS/issues. Please don't include personal data in a public issue;
say you have a privacy request and you will be contacted to continue privately.
