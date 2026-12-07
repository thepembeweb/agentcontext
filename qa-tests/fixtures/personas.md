# Personas and sign-in

Standard fixtures use organisation `organisation-northstar` (Northstar Engineering). The underlying organisation roles are `organisation-owner` and `organisation-member`. Workspace roles are `owner`, `editor` and `viewer`. Resource grants apply to an exact resource and action. Explicit deny wins for that action. Functional labels such as reviewer, operator and builder refer to a role and applicable grants.

Use **Email**, **Password**, and **Sign in**. All fixture accounts below use the intentionally public demo password from [Demo sign-in](../../README.md#demo-sign-in), except a configured bootstrap identity or an account whose credentials were changed. Sign out through the display-name menu to switch. See [simulated bootstrap and reset](../environments/simulated.md) or [mock sign-in](../environments/mock.md). Use a new isolated file for simulated identity tests that persist owner changes.

| Persona ID | Fixture user, display and synthetic email | Organisation role and state | Standard workspace roles | Effective access and scenario details |
|---|---|---|---|---|
| P-ORG-OWNER | `user-olivia`, Olivia, `olivia@example.test` in mock. Simulated keeps `user-olivia` and uses the configured bootstrap email and name | owner, active | None | Organisation administration, audit and Scenario Lab. Workspace resource operations require membership. Persistent in all scenarios within its runtime |
| P-AGENT-OWNER | `user-daniel`, Daniel, `daniel@example.test` | member, active | Platform, Cloud and Restricted owner | Manages Agent Workspaces, profiles, grants and synthetic execution. Adds Checkout/Engineering viewer in knowledge seeds, or Checkout viewer in investigation seeds |
| P-KNOWLEDGE-OWNER | `user-maya`, Maya, `maya@example.test` | member, active | Checkout and Engineering owner | Manages Knowledge Workspaces, reviews Sam's revisions and owns Independent Checkout. In Jira follow-up adds Platform owner as an independent reviewer |
| P-AGENT-EDITOR | `user-alex`, Alex, `alex@example.test` | member, active | Platform editor, Cloud viewer | Existing builder/editor; resource use still depends on current scope |
| P-KNOWLEDGE-EDITOR | `user-sam`, Sam, `sam@example.test` | member, active | Checkout and Engineering editor | Author/editor, with inherited knowledge editing; use Maya for independent review |
| P-VIEWER | `user-jordan`, Jordan, `jordan@example.test` | member, active | Platform and Checkout viewer | No Restricted membership or Jira reviewer authority |
| P-RESTRICTED | `user-taylor`, Taylor, `taylor@example.test` | member, active | Platform viewer | `grant-taylor-deny` explicitly denies `agent:read` on `agent-lambda-investigator` |
| P-TEMPORARY | `user-temporary`, Temporary User, `temporary@example.test` | member, invited | Platform viewer | Temporary sign-in requires password change before workspace access |
| P-SUSPENDED | `user-suspended`, Suspended User, `suspended@example.test` | member, suspended | None | Authentication denied |
| P-JIRA-REVIEWER | Maya, using P-KNOWLEDGE-OWNER credentials | member, active | Standard roles plus Platform owner in `jira-follow-up` | Independent of requester Daniel. `membership-jira-reviewer` is scenario-specific |
| P-AGENT-OPERATOR | Daniel, using P-AGENT-OWNER credentials | member, active | Platform owner | Runs admitted resources/profiles in the named scenario. Separate least-privilege operator fixture is a seed gap |

“Platform,” “Cloud,” “Restricted,” “Checkout” and “Engineering” map to the exact names in [workspaces](workspaces.md). Existing standard fixture users, memberships and the initial deny are defined in [fixtures](../../packages/demo-runtime/src/fixtures.ts). [Runtime seeding](../../packages/demo-runtime/src/index.ts) applies membership overrides and skips ordinary fixtures in **New organisation**. The configured bootstrap identity replaces Olivia's fixture administration in normal Simulated startup. Display/account ID can be checked in the owner UI and fixture metadata without opening or exporting the identity file.

## QA-001B persona gaps

| Required fixture | Existing equivalent | Gap | Proposed profile | Required test or journey |
|---|---|---|---|---|
| Olivia / Daniel | P-ORG-OWNER / P-AGENT-OWNER | Standardized isolated owner namespace and explicit no-membership start | `blank`, `minimal` | [UJ-001](../../user-journeys/organisation-owner/uj-001.md), [UJ-002](../../user-journeys/organisation-owner/uj-002.md) |
| Maya as knowledge editor | Sam is editor. Maya is owner | Use Sam for least privilege | `knowledge` | [UJ-008](../../user-journeys/knowledge-editor/uj-008.md) |
| Alex as viewer | Jordan is a Platform viewer. Alex is only a viewer in Cloud | Document workspace-specific mapping | `minimal` | [UJ-025](../../user-journeys/cross-role/uj-025.md) |
| Sarah as approval reviewer | Maya is a Platform owner only in the Jira scenario | Reuse scenario reviewer. A separately scoped reviewer fixture is absent | `approvals` | [UJ-015](../../user-journeys/approval-reviewer/uj-015.md) |
| James as agent editor | Alex in Platform | Existing equivalent. Add explicit positive and negative resource cases for an operator distinct from owner | `full`, `aws`, `github` | [UJ-010](../../user-journeys/agent-builder/uj-010.md) |
| Priya as Independent owner | Maya owns Independent Checkout Knowledge | Independent Agent owner and cross-workspace topologies require preparation | `full`, `github` | [UJ-004](../../user-journeys/workspace-owner/uj-004.md) |
| Thomas as restricted editor | Taylor has explicit deny as viewer | Seed editor with deny, overlapping allow and removable exact grant | `security` | [UJ-005](../../user-journeys/workspace-owner/uj-005.md) |
| Emma as active organisation member without workspaces | No standard active non-owner equivalent | Prepare synthetic member via membership invite, then remove that membership | `security` | [UJ-025](../../user-journeys/cross-role/uj-025.md) |
| Jordan as suspended user | Suspended User. Jordan is active | Keep existing distinct identity | `security` | [QA-AUTH-002](../scenarios/01-authentication/qa-auth-002.md) |
| Noah as temporary-password user | Temporary User | Keep existing invited fixture | `security` | [QA-AUTH-002](../scenarios/01-authentication/qa-auth-002.md) |
