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
| P-AGENT-OPERATOR | Daniel, using P-AGENT-OWNER credentials | member, active | Platform owner | Runs admitted resources/profiles in the named scenario. The isolated QA profiles also offer James as the separate least-privilege operator |

“Platform,” “Cloud,” “Restricted,” “Checkout” and “Engineering” map to the exact names in [workspaces](workspaces.md). Existing standard fixture users, memberships and the initial deny are defined in [fixtures](../../packages/demo-runtime/src/fixtures.ts). [Runtime seeding](../../packages/demo-runtime/src/index.ts) applies membership overrides and skips ordinary fixtures in **New organisation**. The configured bootstrap identity replaces Olivia's fixture administration in normal Simulated startup. Display/account ID can be checked in the owner UI and fixture metadata without opening or exporting the identity file.

## Isolated QA personas

QA mode replaces the fixture display name and email for `user-olivia` with **QA Owner** and `qa-owner@example.test`. The nine standard account IDs, workspace roles and functional aliases above remain available in nonblank profiles. These additional accounts are organisation members and use the public synthetic demo password.

| Persona | Account and email | Seeded workspace access | Profiles |
|---|---|---|---|
| P-APPROVAL-REVIEWER | `user-sarah`, `sarah@example.test` | Platform owner in `jira-follow-up`. Jira requires a workspace owner. IAM can authorize Sarah for other eligible Platform approvals. | approvals, full |
| P-LEAST-PRIVILEGE-OPERATOR | `user-james`, `james@example.test` | Platform viewer with exact `agent:execute` on Lambda Investigator. Knowledge Assistant execution is denied. | full, security, aws, github, tasks |
| P-INDEPENDENT-OWNER | `user-priya`, `priya@example.test` | Repository Intelligence owner. The GitHub PAT or AWS role is scoped to that Independent workspace. | full, aws, github |
| P-RESTRICTED-EDITOR | `user-thomas`, `thomas@example.test` | Platform editor. An exact Lambda Investigator deny wins over the role and overlapping allow. Checkout Knowledge on the Platform agent list is a positive control. | full, security |
| P-NO-MEMBERSHIP | `user-emma`, `emma@example.test` | Active user with zero workspace memberships. | minimal, full, security |

In isolated QA, the DEVUI **Users** tab uses these expectations for search and switching. Use normal sign-out and sign-in to exercise authentication cases or use changed credentials. Persona roles and account categories describe the expected generation. The signed-in account and current IAM checks govern access. Temporary User requires password change. Suspended User cannot authenticate. See the [QA seed operator guide](../seed-operator-guide.md).
