# Workspace fixtures

Base memberships in the [seed definition](../../packages/demo-runtime/src/fixtures.ts) are active. The first four rows are selectable when the logged-in user has membership. Restricted also requires membership. Owners administer their own workspace. Organisation administration is available separately. Rows use short persona display names from [Personas](personas.md).

| Workspace ID and name | Type / connector mode | Seeded members | Connector scope and feature data | Isolation and prerequisites |
|---|---|---|---|---|
| `workspace-platform` · Platform Engineering Agents | Agent / Managed | Daniel owner, Alex editor, Jordan viewer, Taylor viewer, Temporary User viewer | Managed synthetic AWS with explicit scope, seeded agent profiles and scenario-specific Jira/assistant data. Managed GitHub needs manual explicit enrollment | Taylor cannot read Lambda Investigator. Jira adds Maya as owner and independent reviewer |
| `workspace-checkout` · Checkout Knowledge | Knowledge / Independent | Maya owner, Sam editor, Jordan viewer | Owns manually created Independent sources/connectors. Checkout Architecture draft and notes. Knowledge and investigation scenarios add reviewed content | Daniel viewer in knowledge and investigation seeds. Original connector/provenance remains required for protected derived content |
| `workspace-cloud` · Cloud Operations Agents | Agent / Managed | Daniel owner, Alex viewer | Separate workspace; run and connector selections do not inherit Platform scope | Use to verify stale selections and protected evidence are fenced |
| `workspace-engineering` · Engineering Knowledge | Knowledge / Managed | Maya owner, Sam editor | Knowledge seeds add reviewed engineering content. Managed GitHub runbooks share requires manual enrollment | Daniel viewer in knowledge seeds. Checkout membership does not carry across |
| `workspace-restricted` · Restricted Security Agents | Agent / Managed | Daniel owner | No implicit Platform connector share | Jordan, Taylor and the organisation owner without membership cannot use its resources |

**New organisation** has no workspaces. Existing references are names and IDs from the source. Manually created workspace IDs are generated. The **Workspace settings** mode change may open an assessment and review instead of directly migrating connector-bound resources. See the [mode specification](../../specs/12-connector-access-modes.md).

| QA Workspace ID and name | Type / connector mode | Seeded membership | Profiles |
|---|---|---|---|
| `workspace-qa-repository` · Repository Intelligence | Agent / Independent | Priya owner | full, aws, github |
| `workspace-qa-business-operations` · Business Operations | Agent / Managed | Daniel owner | full, tasks |
| `workspace-qa-business-knowledge` · Business Knowledge | Knowledge / Managed | Maya owner | full, knowledge |
| `workspace-qa-empty-agent` · Empty Agent Workspace | Agent / Managed | Daniel owner | full, minimal |
| `workspace-qa-empty-knowledge` · Empty Knowledge Workspace | Knowledge / Managed | Maya owner | full, minimal |

Business and empty workspaces have no inherited connector scopes. The QA owner and Emma have no fixture membership. `blank` begins with zero workspaces. In `jira-follow-up`, Sarah has Platform owner membership when her profile supplies her account. Playground Workspaces are Phase 2.
