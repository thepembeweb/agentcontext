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

| Required fixture | Existing equivalent | Gap | Proposed seed profile | Required test or journey |
|---|---|---|---|---|
| Checkout Agents, Infrastructure Operations | Platform and Cloud | Reuse existing rows with explicit scope and deliberately unshared resource | `aws`, `full` | [UJ-011](../../user-journeys/agent-operator/uj-011.md) |
| Repository Intelligence and Business Operations | Manually create Independent Agent workspace, or use Platform for Jira | Seed pre-provisioned personal repository scope and separate task destination | `github`, `tasks` | [UJ-004](../../user-journeys/workspace-owner/uj-004.md), [UJ-019](../../user-journeys/agent-operator/uj-019.md) |
| Checkout, Engineering and Business Knowledge | Checkout and Engineering exist | Business Knowledge and explicit restricted derived-publication dataset are absent | `knowledge`, `security` | [UJ-027](../../user-journeys/cross-role/uj-027.md) |
| Empty Agent and Knowledge workspace | New organisation starts with zero workspaces | Create both empty workspace types through Workspaces | `blank`, `minimal` | [UJ-001](../../user-journeys/organisation-owner/uj-001.md) |

Playground Workspaces are Phase 2.
