# AgentContext Engineering Instructions

Copy of canonical persistent instructions in `specs/09-copilot-instructions.md`.

- Contracts are canonical and Zod/ts-rest schemas must not be duplicated.
- Implement only the assigned milestone.
- Keep mock infrastructure separate from business rules.
- Browser bundles must never import server-only or Node-only modules.
- Inject clocks and IDs; seed/reset state deterministically.
- Validate transport inputs and outputs.
- Do not add real cloud, database, model, or credential fallbacks.
- Use strict TypeScript and preserve existing code.
- Follow standard ENG-001 validation unless the owner has activated [ENG-002](docs/engineering/eng-002-temporary-accelerated-pilot-delivery.md) for the assigned package. Record deferred runs, keep security evidence and obtain independent review and explicit merge authorization.
