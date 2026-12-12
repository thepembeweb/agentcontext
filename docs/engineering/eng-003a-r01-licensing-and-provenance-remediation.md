# ENG-003A-R01 — Sapporta licensing and build provenance remediation

**Ready for independent review with unresolved blockers.** Keep both Sapporta 3.52.2 packages withheld from the pilot. R01 independently replayed registry and archive checks in the remediation workspace, prepared a public-material replay packet, and narrowed the source-to-output gaps. Neither archive carries the required upstream MIT notices. Neither publication has a verified artifact-bound build record, and controlled reproduction still needs separate authorization. The reviewer’s access to the retained packet and execution of the replay remain pending.

## Review basis

| Item | Verified identity |
| --- | --- |
| Repository and work | `thepembeweb/agentcontext`, ENG-003 issue #100, existing draft PR #104 |
| Originally reviewed head | `475df79251b405f5e9645b483b064ce95bd4701c` |
| Accepted baseline and fetched main at preflight | `c4ba7a254ceb156059b036c45a82b4ff7d81b89a`. No intervening accepted changes at preflight |
| Worktree and recovery | Continued on `eng-003a-sapporta-provenance`. Local recovery ref `eng-003a-r01-pre-remediation` points to the originally reviewed head |
| Independent review | Agreed with withholding both versions. Could read pinned source and the lockfile, but could not retrieve the raw version metadata and tarballs or replay signatures and inventories in the reviewer environment |
| Evidence custody | Original collection `20261211-234726` preserved. R01 collection `20261212-021937` uses a separate public-material packet and a restricted AgentContext advisory/validation collection |

[Independent review](https://github.com/thepembeweb/agentcontext/pull/104#pullrequestreview-6309683668) · [Existing draft PR](https://github.com/thepembeweb/agentcontext/pull/104) · [ENG-003](https://github.com/thepembeweb/agentcontext/issues/100) · [Original findings](eng-003a-sapporta-dependency-provenance.md)

## Exact packages and reviewer access

| Check | @sapporta/rest-core@3.52.2 | @sapporta/rest-open-api@3.52.2 |
| --- | --- | --- |
| Archive SHA-256 | `a4bda225dec9bdaaf6c14a7069b573c62b490fe47635c7d8a0d5367e4a8700cb` | `0f1f9f7593b9c15741259f5ac62ed2741f91fcad7d0fc3d5820b4d9bca299a34` |
| Registry SHA-512 SRI | `sha512-EtOYEXZwCPgdEsl6tTWzo4ORRSwiXIZBfKtyrv2+YkXRYU4Nn8tU21FzxsJqmLg9Jk2FDXngaXt8xYWpZGRjzg==` | `sha512-iaYg8vRLHSZBzhLEuXGrRF7fAi7/tPuARW8yR7NoI0WAWxx2W7fgEJKzHFLionT4qaE30Qr2USYQfe/2YTWnTw==` |
| Registry SHA-1 | `d0df0b257e84974eb763afe9191600d026bc89bb` | `e0f819fb6f85dc8da9b63cd4179c465c0366d29e` |
| Committed lockfile | Same SRI replayed from the Git blob at the originally reviewed head | Same SRI replayed from the Git blob at the originally reviewed head |
| Registry signature | ECDSA P-256 verified on the literal `@sapporta/rest-core@3.52.2:<SRI>` message | ECDSA P-256 verified on the literal `@sapporta/rest-open-api@3.52.2:<SRI>` message |
| Archive inventory | 25 regular members, 101,490 expanded content bytes | 20 regular members, 59,689 expanded content bytes |
| MIT notices | Source notice verified. Copyright, permission, inclusion condition and disclaimer absent from all members | Source notice verified. Copyright, permission, inclusion condition and disclaimer absent from all members |
| Source identity | `libs/ts-rest/core` at `9a761adc82077f6af26eeedf6f2f1b5f2afc50b6`. Exact tag object `c9cfe610209000693322a4fa0df57c64b14a7529` peels to that commit | `libs/ts-rest/open-api` at the same commit. Exact tag object `758955f7b330b8e0de4a8bd7e20892417ff7c417` peels to that commit |
| Build provenance | Historical builder and publication mechanism unverified. No verified attestation | Same, separately checked by exact artifact digest |
| Reproduction | Blocked on controlled reproduction authorization | Blocked on controlled reproduction authorization |
| Source correspondence | All named ESM/CJS bindings have static matches. Declaration emission and exact output equivalence remain unverified | All named ESM bindings and all CJS bodies match after the specified normalization. The extra CJS declaration is the external core import. Declaration emission and exact output equivalence remain unverified |
| Advisory assessment | No exact-version match in either local catalog replay. Inventory and registry-only coverage limits remain | No exact-version match in either local catalog replay. Same limits |
| Governance | One visible publisher. No verified fork-specific vulnerability contact or succession | Same publisher and governance exposure |
| Release disposition | **D — withhold.** Required notice correction and build evidence unresolved | **D — withhold.** Required notice correction and build evidence unresolved |

Current and original npm signing-key responses have the same SHA-256. The expected key is `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U`, with an SPKI SHA-256 of `fb190a462123443500cbcdb6519623e7179e9f38d84ad4e9362b72d2b68b62c1` and `expires: null` in the retrieved npm record. The verifier checks the named curve and the signatures themselves. It checks bounded gzip and tar lengths, header checksums, paths and duplicate names, regular-file type and mode, tar termination, and SHA-256 of every member without extracting or loading package code. [Core registry metadata](https://registry.npmjs.org/@sapporta%2Frest-core/3.52.2) · [OpenAPI registry metadata](https://registry.npmjs.org/@sapporta%2Frest-open-api/3.52.2) · [Registry signing keys](https://registry.npmjs.org/-/npm/v1/keys)

The retained public-material ZIP is `eng-003a-r01-replay-packet.zip` in collection `20261212-021937`. Manifest SHA-256 is `c9de7dc31f3caea4c6f748a6e44fb5680a94687809b36efbc99cafac813160c1`, and ZIP SHA-256 is `af836aa0e5642385bf951d8dcbb95bddb8f216af3b26a65dcc8eda21ea3e34b8`. All 36 listed members and the manifest were rehashed after packaging. A clean local restore from the ZIP, including cloning its public Git bundle, reproduced both verifier output files byte for byte. The archived public source bundle and the historical catalog inputs were checked against their original digests. The packet excludes the AgentContext lockfiles, raw private dependency graph, internal inventories, and validation logs. The replay guide is available through the existing PR and supports anonymous retrieval of the exact public inputs. Reviewer access to the retained ZIP has not been confirmed. [Evidence index](eng-003a-evidence-index.md#r01-replay-and-remaining-evidence) · [Replay guide](eng-003a-r01-artifact-replay.md)

**Evidence-sharing request for the release owner:** Place the ZIP with the digest above in an approved access-controlled location and grant read access to the independent PR reviewer. Confirm that the reviewer can download it and run the packet against an independently authorized checkout. Arrange a separate restricted review session for the internal advisory graph and logs. The browser or registry restriction reported in the original review remains relevant until the reviewer confirms usable access. Keep E01 open through independent replay and reconciliation.

## ENG-003A-001 — MIT attribution

R01 re-fetched both pinned copies of `LICENCE`. They are byte-identical at SHA-256 `ca6b6bf9cffce1f45eba9c6f6b0905f4e8d0f0511e09d5cdac748d638112f892` and carry the 2022 Oliver Butler copyright, MIT grant, inclusion condition and warranty/liability disclaimer. All regular archive members were checked for each complete notice component and attribution indicators. The manifest MIT field and README credit are the only relevant attribution located. Both Nx build targets copy README and CHANGELOG assets and omit `LICENCE` from the declared list. This is a likely packaging cause. There is no historical publication transcript proving the exact packaging invocation. [Original notice](https://github.com/ts-rest/ts-rest/blob/dbc4c0fa5e3717fda97613274d165a8ae6277836/LICENCE) · [Fork notice](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/LICENCE) · [Core project](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/libs/ts-rest/core/project.json) · [OpenAPI project](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/libs/ts-rest/open-api/project.json)

| Licensing option | Notice correction | Artifact and provenance impact | Estimated work and required approval |
| --- | --- | --- | --- |
| A. Corrected Sapporta publication | Include the full authoritative notice in each new artifact and each shipped substantial copy | Review fresh immutable package versions, digest, source, attestation and emitted output | 2–5 engineer-days after receipt, excluding publisher response. Licensing reviewer and independent supply-chain review plus owner package-change approval |
| B. AgentContext notice-preserving redistribution | Carry the exact notice in verified downstream copies. OSS licensing reviewer determines whether this satisfies both upstream-package and downstream obligations | Existing npm bytes stay pinned. Any modified shipping artifact receives a new digest. Existing publication provenance still needs acceptance | 1–3 engineer-days to design and verify once authorized. Explicit licensing disposition and owner distribution-change approval |
| C. Narrow fork or vendoring | Preserve original attribution and any applicable other notices in all approved copies | Creates separately controlled source and build identities with lifecycle and distribution obligations | 1–3 weeks estimated. Architectural approval, accountable maintainer, licensing and release review |
| D. Maintained replacement | Verify the replacement's own terms and remove Sapporta from the final application distributions | Rerun full provenance and compatibility review on replacement versions and image digests | Roughly 2–4 weeks depending on contract and generator impact. Owner replacement and migration approval |

For core, prefer A with the notice carried through both container and browser delivery. For OpenAPI, prefer A with verification in generator distributions and both image filesystems when the dependency is present. If the owner's chosen licensing path is B, obtain explicit written approval covering the actual copies and verify every output below. This is a proposed engineering correction for licensing review.

| Released surface | Proposed verification, conditioned on approved licensing disposition |
| --- | --- |
| Corrected package tarballs or other shipped copies | Capture package/version and archive SHA-256/SRI, exact notice-member path, SHA-256 of original notice bytes, required other notices, and independent reviewer result |
| Ordinary `workload` and protected `credential` images | For each final OCI runtime manifest, cross-check the SBOM for both packages. Check required package-local `LICENCE` if corrected upstream and any approved downstream third-party notice path, e.g. `/opt/agentcontext/THIRD_PARTY_NOTICES.txt` if that mechanism is selected. Record actual paths, bytes and digest per affected package, scan results and reviewer disposition |
| Browser distribution | Where core bytes appear, verify the notice is shipped with and accessible from that exact distribution, e.g. an approved `third-party-notices.txt` output or preserved banner. Bind it to the bundle/release digest. Exclude the OpenAPI generator from the browser notice requirement only if exact bundle evidence establishes its absence |
| Other substantial copies | Require the same package-to-notice-to-artifact-digest evidence for each additional shipment |

Keep the P1 open until the independent reviewer replays the raw artifact finding, the licensing reviewer selects a permissible correction, and the corrected notices are verified on all affected distributions.

## ENG-003A-002 — Publication and source correspondence

The version records identify publisher and version maintainer `jasimab`, repository `jasim/sapporta-rest` and the same unsigned source revision in both cases. Public account linkage is corroborated by the npm/GitHub profiles. Original publication controls and historical authorization remain unavailable. The old packuments date the two releases to 2026-05-13 10:16:20.323 UTC and 10:16:23.665 UTC. The public Release workflow at that commit started at 10:16:44 UTC, concluded failure, and its job API exposes no executed publish steps. It cannot establish the publication which had already occurred. For both exact subjects, npm's version metadata includes no `dist.attestations`. Both conventional npm endpoints and both anonymous GitHub artifact-attestation lookups by exact archive SHA-256 returned 404. Those observations leave signed builder identity, workflow, parameters, materials and publication invocation unavailable. An anonymous 404 does not determine whether a restricted or separately retained attestation exists. [Exact Release run](https://github.com/jasim/sapporta-rest/actions/runs/25792868504) · [Workflow](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/.github/workflows/release.yml) · [npm profile](https://www.npmjs.com/~jasimab)

A later attestation must verify separately against each exact archive digest with an approved verifier and trust root. Record signature/certificate identity, transparency or equivalent evidence, repository and revision, workflow and builder authorization, materials and parameters. If the evidence is for a new publication, review the new artifact as a different subject.

### Static correspondence by package

R01 uses trusted TypeScript 5.9.3 solely as a text parser and transpiler of individual published-source blobs. It compares parsed tokens across ES2019 and ES2022 normalizations, checks module and declaration ownership, and records a row and SHA-256 for all 45 members in `reports/source-correspondence.json`. The script uses no fork build configuration. Neither tarball contains a source map. Reproduced hashes are unavailable for every row.

| Member group | Core 3.52.2 | OpenAPI 3.52.2 |
| --- | --- | --- |
| ESM body | 47/47 named bindings match parsed source bodies. All client/contract DSL, request/response handling, validation, error and query helpers have counterparts. The previous `tokeniseValue` mismatch clears with parsed template literals and comment trivia | 25/25 named bindings match. This covers traversal, body, header, query and path parsing, schema transformer dispatch and operation emission. `syncFunc$N`/`asyncFunc$N` are generated local names whose bodies correspond to parser modules |
| CJS body | 47/47 named bindings match. Additional top-level expressions are module initialization and export assignments | 25/26 direct named bodies after allowing the known core namespace qualification. The 26th, `restCore`, is the generated external `require('@sapporta/rest-core')`. Named parser suffixes reconcile as in ESM |
| CJS entry shims and declaration entry | Both shims match the ordinary Nx wrap/re-export shape. `index.cjs.d.ts` re-exports `./src/index` | Same wrap/re-export layout. No additional shim behavior observed |
| Type declarations | 17 module declarations mapped to tracked TypeScript source. All declaration identifiers and module specifiers have source counterparts. Type emission and inferred signatures require reproduction | 12 module declarations mapped to tracked TypeScript source. All declaration identifiers and module specifiers have source counterparts. Type emission and inferred signatures require reproduction |
| Manifest and dependencies | Source manifest matches apart from generated `main`, `module` and `exports` | Same generated fields, plus `@sapporta/rest-core: ~3.52.0` peer. The Rollup hook adds that range and keeps the renamed core external |
| README and changelog | Both passed exact Git-blob byte equality | Both passed exact Git-blob byte equality |
| Remaining material uncertainty | Locked build execution, emitted declaration bytes, final manifest/pack member equivalence, and historical publication authorization | Same uncertainties, plus exact reproduction of the OpenAPI peer manifest rewrite and generated parser bundling |

The archive export conditions use `index.esm.js` and include CJS compatibility shims. R01 compared the public `@nx/rollup@17.1.1` artifact against the fork lockfile SRI and inspected the stock executor. Stock Nx generates those names and wrappers. The checked-in patch would instead produce `.esm.mjs` for the dual format and removes the stock shim-generating code. The registration exists only in `package.json#pnpm`. The fork's pnpm 11.1.1 pin uses the major that no longer reads that field, and the pinned workspace YAML and lockfile have no patch registration. The output is consistent with stock Nx under that configuration. This static corroboration explains the earlier packaging ambiguity without establishing what the original builder ran. [Rollup hook](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/tools/scripts/rollup.config.js) · [Nx patch](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/patches/%40nx__rollup%4017.1.1.patch) · [pnpm 11 configuration changes](https://pnpm.io/blog/releases/11.0)

### Controlled reproduction request for separate owner approval

**Requested scope:** Authorize one credential-free, local, isolated reproduction of the two library build targets at Git commit `9a761adc82077f6af26eeedf6f2f1b5f2afc50b6`. This request is prepared for review. Execution remains blocked pending explicit authorization. The plan uses the published Node 24.14.1 and npm 11.11.0 to align with the recorded publisher tools, plus the fork-pinned pnpm 11.1.1. The source only requires the Node 24 line and does not pin npm. Pin binary digests and record them before execution. Lock inputs include Nx and `@nx/rollup` 17.1.1, TypeScript 5.2.2, executor Rollup 2.79.0 and workspace Rollup 3.29.4. Fork lockfile SHA-256 `5d93f5f5826f4a8213ee6db16339f06d04388e2cbbfd509ec0d4ba441e9a69b5`. The indexed source hashes pin the workspace declaration, compiler configs, Nx targets, patch, plugin hook and workflow.

1. **Acquire separately.** In a credential-free staging environment, allow only approved public tool binary hosts and registry tarballs required by the exact public fork lockfile. Verify SHA checksums, expected material sources and SRI. Pre-stage the two-target workspace, a content-addressed pnpm store and an exact material manifest with scripts disabled. Review the installed executor and plugins as data, including Nx and TypeScript, before starting a build. Stop if the pinned toolchain cannot consume the frozen lock, dependencies lack integrity coverage, an unexpected executable or origin appears, or an install hook is required.
2. **Isolate execution.** Use a disposable, unprivileged Linux amd64 VM or rootless container with execution network denied, empty Git/npm/cloud configuration, no host service sockets or workspace mounts, and only read-only verified inputs plus a dedicated writable workspace, store copy and evidence output. Proposed limits are 2 vCPUs, 8 GiB RAM, 15 GiB local storage and a 60-minute build limit. Preserve UTC, locale, exact environment settings and logs without dumping secrets.
3. **Run only the approved sequence** from the verified fork workspace after staging. `@swc/core`, `core-js` and `nx` are listed in the fork's allowBuilds policy. Keep all dependency lifecycle hooks disabled. Stop for specific review and further approval if the exact commands cannot run without an additional hook. Nx uses the stock or actually resolved executor as recorded by file hash. Preserve the original config and record whether the checked-in patch is active.

~~~sh
pnpm fetch --frozen-lockfile --ignore-scripts --store-dir /stage/store
# Move verified staged materials to the network-disabled environment before the next command.
pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir /store
NX_DAEMON=false NX_NO_CLOUD=true pnpm exec nx run-many --target=build \
  --projects=sapporta-rest-core,sapporta-rest-open-api --parallel=1 --skip-nx-cache
npm pack --ignore-scripts --pack-destination /evidence dist/libs/ts-rest/core
npm pack --ignore-scripts --pack-destination /evidence dist/libs/ts-rest/open-api
~~~

4. **Verify outputs separately.** Retain tool and material digests, applied-patch status, task list, logs, return codes, each emitted manifest, JS bundle, shim, declaration, document and raw archive SHA-256/SRI. Compare the member set, case-sensitive paths, modes and exact bytes against the published packages before comparing tar header and gzip details. Explain each difference. Only documented archive metadata may be normalized for a member-identical classification. Any missing input, unexpected task or command, excess resource use, unsafe hook, disallowed network attempt, or unexplained output difference is a stop condition. Base any future corrected package acceptance on its own exact artifact evidence.

This approval would authorize the two isolated build targets and local packing only. Publication, fork creation, release automation, external build services, vendoring, app dependency changes and actual credential use remain outside the request. A matching build would support source correspondence. The historical publisher authority and publication mechanism would still need disposition.

## ENG-003A-003 — Governance and maintainer inquiry

The public npm metadata names `jasimab` alone and public GitHub links support the association with `jasim`. The fork's SECURITY.md still names the upstream security contact, and the observed release commits and public run history supply no maintenance or incident-response commitment. Propose the dependency engineering lead as accountable owner, a separate supply-chain reviewer, a named security incident escalation contact and a release owner. Human assignments and external contact authority remain pending. Before acceptance, confirm an external private reporting route, response and succession contacts, and authority to issue future updates. [Fork security policy](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/SECURITY.md)

While the decision remains open, keep exact version and integrity pins, verify public artifact origin without lifecycle execution, monitor advisories weekly, and record a written disposition monthly. Reopen review immediately when an advisory, publisher account, source repository, single point of maintenance, hook, patch, integrity, or supported version changes.

**Draft inquiry for owner approval, unsent**

> Hello Jasim, we are reviewing the public `@sapporta/rest-core@3.52.2` and `@sapporta/rest-open-api@3.52.2` downloads against the pinned source revision. Could you confirm the historical build and publish procedure, exact tools and patches, and share any artifact-bound signed provenance for each tarball or reproducible build instructions? The upstream `LICENCE` is present in source and absent from both npm archives we verified. Is a new release with the complete upstream notice planned? Please also confirm the supported maintenance policy, private vulnerability reporting route and escalation or backup contact for this fork. Thank you.

## Offline advisory verification

Full npm audits remain **blocked by owner data disclosure policy**. R01 read both committed lockfiles locally and used the hashed historical catalog snapshots and reviewer-authored matcher with no outbound graph data. The local inventory recreated all pnpm snapshots including peer-qualified variants, validated production, development and optional edges, and traversed workspace importer dependencies. Unreachable package counts were zero. The reviewed matcher interprets explicit npm versions plus numeric OSV SemVer and npm ecosystem event ranges, excludes withdrawn records, records unsupported matching ranges and deduplicates by advisory, package/version, lock scope and environment. For the matched names, no unsupported ranges were observed. The GitHub database archive was retrieved 2026-12-11 23:56 UTC and the OSV npm generation was retrieved 2026-12-12 00:07 UTC. The GitHub Advisory Database extraction has 8,342 npm records, including 418 withdrawn, and the archived OSV corpus has 234,343 records with 234 prefiltered records including nine withdrawn. Further catalog coverage, changes to curated advisory records, unpublished issues, registry-only gaps and OS/image findings remain outside this result. [GitHub snapshot](https://github.com/github/advisory-database/commit/75d0b2dcb83655f240504698313913a4ec1511c4) · [OSV archive generation](https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip?generation=1797033816365785)

| Local scope | Replayed result |
| --- | --- |
| Workspace | 565 distinct package/version pairs in 569 snapshots. Production 310, development-only 255 |
| Standalone pilot tooling | 41 pairs. Production 6, development-only 35. Zero advisory matches |
| Production advisories | Both catalogs returned the same two moderate matches, `uuid@9.0.1` and `uuid@10.0.0` through SDK/LangGraph, GHSA-w5hq-g745-h8pq |
| Development advisories | Both returned the same 28 workspace matches (5 critical, 7 high, 13 moderate, 3 low) |
| Exact Sapporta packages | Zero matching advisories in both replays. This does not establish licensing or publication provenance |

The replays matched all 30 historical tuples. The full graph, scripts, inputs and results remain in the restricted collection for an authorized independent local review. Keep ENG-003B and ENG-003C separate. [UUID advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq) · [Evidence index](eng-003a-evidence-index.md#r01-replay-and-remaining-evidence)

## Retain or replace

Ratings are directional engineering judgments. **Strong** means fit given the stated prerequisites, **conditional** needs further evidence or implementation, **weak** has a material known obstacle. Ratings estimate each option's feasible end state, independently of current approval.

| Criterion | Exact 3.52.2 + approved notice delivery/reproduction | Corrected Sapporta release | Narrow maintained fork/vendor | Official ts-rest today | Maintained alternative, oRPC candidate | AgentContext-owned adapter |
| --- | --- | --- | --- | --- | --- | --- |
| Licensing certainty | Conditional | Strong | Strong | Strong | Conditional | Strong |
| Artifact provenance | Conditional | Conditional | Strong | Conditional | Conditional | Strong |
| Security response ownership | Weak | Conditional | Strong if staffed | Weak | Conditional | Strong if staffed |
| Maintenance sustainability | Weak | Conditional | Conditional | Weak | Conditional | Conditional |
| Runtime dependency exposure | Same core | Same core plus changes to review | Narrow, controlled | Added compatibility risk | New routing/runtime surface | Narrow, controlled |
| Type inference preservation | Strong | Strong | Conditional | Weak with patched Zod 4 | Conditional | Conditional |
| Request validation | Strong | Strong | Conditional | Weak with patched Zod 4 | Conditional | Conditional |
| Response validation | Strong | Strong | Conditional | Weak with patched Zod 4 | Conditional | Conditional |
| OpenAPI 3.0 compatibility | Strong | Strong | Conditional | Weak with patched Zod 4 | Weak until 3.0 parity proven | Conditional |
| Browser compatibility | Strong | Strong | Conditional | Conditional | Conditional | Conditional |
| Credential-worker compatibility | Strong | Strong | Conditional | Conditional | Conditional | Conditional |
| Migration complexity / regression risk | Low / low if same bytes | Low–medium / version changes | Medium / medium | High / high today | High / high | High / high |
| Estimated engineering / pilot impact | 2–4 days after approvals / unknown until provenance proven | 2–5 days once available / publisher-dependent | 1–3 weeks / requires staffed ownership | No supported pair / unavailable | 2–4 weeks / characterization and rollout | 1–3 weeks for prototype and parity / team ownership |

**Recommendation: proceed with controlled reproduction, subject to separate owner approval.** Pair it with a licensing reviewer decision. Prefer a corrected publication when it supplies the complete notice and credible artifact evidence. The original exact-version retain option depends on both accepted reproduction or signed build evidence and an explicitly approved downstream notice correction. Allow up to five business days from owner authorization for a credible publisher response and delivery plan if contact is approved. Time-box local reproduction and licensing triage to two engineering days after inputs and permissions are available. If no independently viable plan can satisfy both provenance and licensing at that checkpoint, initiate a separately authorized replacement decision. This proposal keeps the pilot blocked while preserving a bounded route to a decision.

The official registry still marks stable ts-rest 3.52.1 and RC 3.53.0-rc.1 as the respective releases. The archived upstream confirms no planned supported Zod 4 release, and both official OpenAPI releases retain a Zod 3 peer. The current public oRPC Contract/OpenAPI 1.17.3 metadata advertises MIT and provenance links. A prospective review must verify those attestation subjects and exact runtime behavior. The established oRPC v1 generator offers Zod 4 support and OpenAPI 3.1.1, so a spike must prove AgentContext's OpenAPI 3.0 output and existing Fastify request/response semantics. All estimates exclude external turnaround and independent review. [Official ts-rest FAQ](https://ts-rest.com/faq) · [oRPC v1 generator](https://v1.orpc.dev/docs/openapi/openapi-specification) · [oRPC contract registry](https://registry.npmjs.org/@orpc%2Fcontract/1.17.3)

## AgentContext and image implications

Node 22.19.0, Corepack 0.34.0 and pnpm 10.26.0 were verified. Both workspace and pilot installs passed frozen, offline and with scripts disabled. Zod 4.6.7, canonical schema ownership, input/output validation, the two lockfiles, OpenAPI and runtime sources are unchanged. The canonical OpenAPI 3.0.2 artifact has 186 paths, 224 operations, 2,016 responses, 103 bounded request-array paths and a four-action grant cap. [Prior compatibility evidence](eng-003a-sapporta-dependency-provenance.md#compatibility-and-ci)

Local checks passed for 96 contracts, 1,455 API, 355 credential worker, 18 web, and 98 pilot tests, plus OpenAPI verification, dependency boundaries, TypeScript, workspace lint, strict ESLint and build. The first full API run recorded one failure in the existing asynchronous Scout consent-replacement assertion while waiting for a current intent. The mock and simulated cases passed in isolation. The subsequent full API run passed all 1,455 tests without a source change. The cause of the first failure is unconfirmed and the first log is retained. The workspace build reused cached outputs for the unchanged sources. Offline pilot synthesis matched the reviewed template.

ENG-001 is expected to classify the documentation-only diff as Tier 1 with no validation policy input changes. Record the new exact-head policy digest, standard CI conclusion, CI Development rollout and branch verification on PR #104 after pushing. A comparison receipt is required only where the accepted policy makes it applicable. The original reviewed head's green CI is historical evidence for that head. [ENG-001](eng-001-ci-performance-optimization.md)

M7.REL-001 may continue authorized preliminary local image work. No historical image record is relabeled or superseded by this documentation-only review. Neither package is accepted for final release. The shared frozen production stage makes both packages expected on disk in the ordinary workload and credential image. Obtain both exact OCI runtime manifest digests and verified package identities, per-image SBOMs, dated OS/application databases and final scan dispositions, full notice verification, and independent provenance acceptance. If shipping changes the notice files, package bytes or dependency versions, regenerate the affected candidate artifacts and their digest-bound evidence. Release remains blocked. [Pilot Dockerfile](../../infra/pilot/pilot.Dockerfile) · [M7.P1-B release checklist](../milestone-7/m7.p1b-release-evidence-checklist.md)

## Finding and approval disposition

| Finding | Core | OpenAPI | Remaining requirement / proposed owner |
| --- | --- | --- | --- |
| ENG-003A-001 / P1 | Blocked on licensing decision | Blocked on licensing decision | Licensing reviewer approves a specific correction. Release owner verifies notice delivery on exact approved distributions after reviewer replay |
| ENG-003A-002 / P1 | Blocked on controlled reproduction authorization or external evidence | Blocked on controlled reproduction authorization or external evidence | Owner authorizes the limited reproduction or a supplier provides verifiable exact-subject provenance. Supply-chain reviewer dispositions correspondence and publisher authority |
| ENG-003A-003 / P2 | Verified unresolved | Verified unresolved | Dependency owner confirms reporting, incident response, succession and replacement trigger. Independent reviewer and owner disposition residual risk |
| ENG-003A-R01-E01 | Remediation prepared. Independent accessibility and replay pending | Remediation prepared. Independent accessibility and replay pending | Release owner supplies approved reviewer access. Reviewer replays archive, signature, lockfile and source checks separately |

Licensing reviewer approval, separate reproduction execution, external maintainer contact, modification or packaging of shipped artifacts, and any dependency replacement each still require authorization. The maintainer inquiry and reproduction request are prepared for those owners. The full npm audit restriction remains in force.

Independent reviewers should confirm the exact package digest pairs, replay and reconcile the notice and source/output checks, inspect advisory inputs under restricted access, and record what would close each finding. Keep PR #104 open, draft and unmerged. ENG-003 remains open and DEC-009 remains pending independent acceptance. Both packages remain withheld and there is no release waiver.


## R01 acceptance record

| IDs | Disposition | Evidence |
| --- | --- | --- |
| R01-AC01–AC05 | Passed | Existing PR, reviewed head, main, branch and preserved historical evidence verified |
| R01-AC06–AC11 | Passed | Both exact archive hashes, SHA-512 lockfile comparisons and registry signatures replayed |
| R01-AC12–AC13 | Packet prepared. Independent access and replay pending | Indexed ZIP, verified manifest, replay guide and controlled access request |
| R01-AC14–AC19 | Evidence/proposal complete. Licensing approval pending | Exact notices, two absence checks, mitigation options and digest-bound notice delivery requirements |
| R01-AC20–AC21 | Investigation complete. Artifact-bound publication proof unavailable | Exact Git tags and pinned source, failed release run and digest-specific attestation lookups |
| R01-AC22–AC24 | Plan prepared. Execution blocked on separate authorization | Pinned tools, source, commands, controls and stop conditions documented. No fork build or lifecycle execution |
| R01-AC25–AC27 | Static assessment complete. Exact emitted output unverified | Package-specific member rows and source mapping, stock executor comparison and explicit output limitations |
| R01-AC28–AC32 | Prepared and locally verified as applicable | Governance proposal, two offline catalog replays, full audits blocked by owner policy, and retain/replace decision |
| R01-AC33–AC34 | Passed | Zod 4.6.7 pins and canonical contracts preserved |
| R01-AC35 | Passed on full rerun. Initial API failure preserved | Local regression detail above and restricted check logs |
| R01-AC36–AC37 | Passed for R01 scope | Release image requirements and documentation recorded. Exact image scans remain outstanding |
| R01-AC38 | Track in draft PR | Check standard CI at the new exact head and verify the rollout disposition |
| R01-AC39–AC44 | Gates remain in force | DEC-009 pending. Draft open and unmerged, ENG-003 open, documentation-only diff, no waiver or deployment authority |
