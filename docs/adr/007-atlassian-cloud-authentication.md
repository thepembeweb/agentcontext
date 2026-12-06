# Atlassian Cloud connector authentication

## Status

Approved by the owner for the M6.10a offline Independent adapter on 2026-12-06. External registration requires separate owner approval. Managed authentication remains unresolved.

## Context

AgentContext binds workspace-owned connectors to their exact owner and workspace. An organisation-owned connector requires explicit resource-scoped workspace shares. Atlassian Cloud requires supported app authentication and prohibits new collection of Atlassian user API tokens. Atlassian also rejects commercial apps directing customers to create individual OAuth applications. [Cloud app security requirements](https://developer.atlassian.com/platform/marketplace/security-requirements/) · [Jira basic authentication guidance](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)

## Decision

Use an AgentContext-owned confidential OAuth 2.0 authorization-code app with resource-level grants for Independent connections. Match the configured application, consenting Atlassian account, explicit cloud site and product inside the protected credential workload. Reuse the existing Independent ownership and exact-version credential reference. Evaluate product permissions separately and expose only validated observations. Preserve existing stored categories for backward compatibility. [Jira 3LO](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) · [Confluence 3LO](https://developer.atlassian.com/cloud/confluence/oauth-2-3lo-apps/)

Keep Managed Atlassian authentication blocked. An administrator's 3LO grant is still user-bound. Assess organisation-created OAuth 2.0 service-account credentials and Forge installation identity separately. Approval for either Managed direction requires evidence for its commercial distribution model, delegated custody, revocation, product compatibility and least-privilege workspace sharing. [Service-account OAuth](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/) · [Forge Remote](https://developer.atlassian.com/platform/forge/remote/essentials/)

## Consequences

M6.10a uses an injected sender and synthetic grants with read-only verification routes. M6.10b owns callback and onboarding custody. M6.10c must establish serialized, fenced refresh and durable material replacement before protected operational use. Background work depends on independent acceptance of task-bound consent and credential delegation in M6.11B.2. The [M6.10 implementation record](../milestone-6/m6.10-live-atlassian-connectors.md) tracks provider evidence and open gates.
