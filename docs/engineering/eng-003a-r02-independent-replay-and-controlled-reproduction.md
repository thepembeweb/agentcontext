# ENG-003A-R02 — Independent replay and controlled reproduction

**Ready for independent review with unresolved blockers. Both `@sapporta/rest-core@3.52.2` and `@sapporta/rest-open-api@3.52.2` remain D — withhold from pilot release.** The package archives and registry signatures replayed locally. Both archives omit the MIT notice. The authorized reproduction reached the Nx CLI, which stopped before either target ran. Pilot acceptance requires an accepted licensing correction, provenance for each shipped package, the remaining dependency dispositions, and complete candidate-bound image evidence.

## Candidate and access

| Item | Identity or disposition |
| --- | --- |
| Reviewed R01 candidate | `b4c83c4080382fa26a6a80c953f55da1e33cac73` on `eng-003a-sapporta-provenance` |
| Accepted main at R02 preflight | `c4ba7a254ceb156059b036c45a82b4ff7d81b89a` |
| R02 candidate | Documentation-only successor in the same draft. The commit SHA, base SHA, worktree status, policy calculation and hosted runs are recorded in PR #104 |
| Recovery reference | Local `eng-003a-r02-pre-remediation` points to the reviewed R01 head |
| Retained R01 ZIP | Collection `20261212-021937/eng-003a-r01-replay-packet.zip`, SHA-256 `af836aa0e5642385bf951d8dcbb95bddb8f216af3b26a65dcc8eda21ea3e34b8` |
| Manifest | SHA-256 `c9de7dc31f3caea4c6f748a6e44fb5680a94687809b36efbc99cafac813160c1` |
| Local ZIP verification | Manifest plus 36 listed regular members. All sizes and digests verified, with 10,274,186 expanded bytes. Checked relative paths, duplicate names, archive bounds and unexpected entries. The packet contains public materials, scripts and reports scoped to these two artifacts |
| Independent reviewer access | Owner directed R02 to skip reviewer access. No grant or upload. E01 remains open, including for the separately restricted advisory evidence |

The independent R01 reviewer checked the committed lockfile SRIs, pinned notice text, source tags and workflow, and the R01 CI. The reviewer could not obtain the packet or retrieve the raw npm artifacts. R02's ZIP, signature, full member and notice replays are implementation verification. An independent reviewer still needs to retrieve the inputs and run the replay. Historical collections `20261211-234726` and `20261212-021937` and the R01 report remain available in their original form. [PR #104](https://github.com/thepembeweb/agentcontext/pull/104) · [R01 independent review](https://github.com/thepembeweb/agentcontext/pull/104#pullrequestreview-6311932565) · [Access request](https://github.com/thepembeweb/agentcontext/pull/104#issuecomment-7648180650) · [Evidence index](eng-003a-evidence-index.md#r02-replay-and-controlled-reproduction)

## Package verification

| Evidence | Core 3.52.2 | OpenAPI 3.52.2 |
| --- | --- | --- |
| Archive SHA-256 | `a4bda225dec9bdaaf6c14a7069b573c62b490fe47635c7d8a0d5367e4a8700cb` | `0f1f9f7593b9c15741259f5ac62ed2741f91fcad7d0fc3d5820b4d9bca299a34` |
| Registry SHA-1 | `d0df0b257e84974eb763afe9191600d026bc89bb` matched | `e0f819fb6f85dc8da9b63cd4179c465c0366d29e` matched |
| Actual bytes, registry and committed lockfile SRI | `sha512-EtOYEXZwCPgdEsl6tTWzo4ORRSwiXIZBfKtyrv2+YkXRYU4Nn8tU21FzxsJqmLg9Jk2FDXngaXt8xYWpZGRjzg==` | `sha512-iaYg8vRLHSZBzhLEuXGrRF7fAi7/tPuARW8yR7NoI0WAWxx2W7fgEJKzHFLionT4qaE30Qr2USYQfe/2YTWnTw==` |
| npm registry ECDSA P-256 signature | Valid for the exact core name, version and SRI | Valid for the exact OpenAPI name, version and SRI |
| Actual regular archive members | 25, 101,490 content bytes | 20, 59,689 content bytes |
| Independent archive replay | Pending | Pending |
| MIT notice | Missing. Licensing decision pending | Missing. Licensing decision pending |
| Annotated tag object | `c9cfe610209000693322a4fa0df57c64b14a7529` | `758955f7b330b8e0de4a8bd7e20892417ff7c417` |
| Tag target and registry `gitHead` | `9a761adc82077f6af26eeedf6f2f1b5f2afc50b6` | Same exact source revision |
| Build provenance | Signed artifact-to-build link unavailable | Signed artifact-to-build link unavailable |
| Controlled reproduction | Failed before target execution | Failed before target execution |
| Complete member and declaration equivalence | No rebuilt output available. Static source and type evidence below | No rebuilt output available. Static source and type evidence below |
| Governance and release | P2 open, D — withhold | P2 open, D — withhold |

The local replay calculated and verified each signature over `<scoped-package>@3.52.2:<SRI>` with key ID `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U` and SPKI SHA-256 `fb190a462123443500cbcdb6519623e7179e9f38d84ad4e9362b72d2b68b62c1`. It read the committed SRI locally at the reviewed head. The fresh anonymous npm and digest-specific GitHub attestation queries returned 404 for each package. The public release run on the matching commit failed. Public metadata ties the npm publication account `jasimab` to GitHub `jasim`. Historical scope authorization, the successful workflow or manual procedure, builder identity, build materials and artifact-bound signature under a trusted root remain unverified. [Exact public source revision](https://github.com/jasim/sapporta-rest/commit/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6) · [Release run](https://github.com/jasim/sapporta-rest/actions/runs/25792868504) · [Replay procedures](eng-003a-r01-artifact-replay.md)

## ENG-003A-001 — MIT notice and pending correction

The upstream notice and pinned fork notice match byte for byte at SHA-256 `ca6b6bf9cffce1f45eba9c6f6b0905f4e8d0f0511e09d5cdac748d638112f892`. Scanning every member of each archive found no complete notice and no matching upstream copyright statement, MIT permission grant, notice-inclusion condition, or warranty and liability disclaimer. Review any additional applicable attribution separately before release. The owner directed R02 to keep the licensing decision pending. A licensing reviewer must approve the precise method and an owner must authorize implementation before any distributed bytes change. [Upstream notice](https://github.com/ts-rest/ts-rest/blob/dbc4c0fa5e3717fda97613274d165a8ae6277836/LICENCE) · [Fork notice](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/LICENCE)

- **Corrected publication.** Require new immutable versions with the complete notice, verified integrity and source correspondence, signed publication provenance and independent compatibility review.
- **Downstream notice delivery.** Evaluate only if licensing approves the precise delivery method for every distributed copy and provenance is independently accepted for both retained archives. Carry the upstream notice alongside the relevant bytes with digest-bound evidence.

| Distribution | Package identity | Notice path and SHA-256 | Distribution digest | Review |
| --- | --- | --- | --- | --- |
| Core package | `@sapporta/rest-core@3.52.2` or approved successor | Pending approved method and byte verification | SHA-256 of exact distributed archive | Pending |
| OpenAPI package | `@sapporta/rest-open-api@3.52.2` or approved successor | Pending approved method and byte verification | SHA-256 of exact distributed archive | Pending |
| Browser distribution containing core | Record bundled core identity and asset paths | Verify accompanying or embedded notice in the served distribution | Build manifest, bundle and notice digests | Pending |
| Ordinary workload image | Verify both package identities actually on disk | Inspect filesystem and verify notice SHA-256 | Exact OCI Linux runtime manifest | Pending |
| Credential workload image | Verify both package identities actually on disk | Inspect filesystem and verify notice SHA-256 | Exact OCI Linux runtime manifest | Pending |
| Other distributed substantial copies | Record artifact and package identities | Verify notice path and SHA-256 for each | Actual distribution SHA-256 | Pending |

## ENG-003A-002 — Controlled reproduction

The owner explicitly approved one local reproduction of the exact public revision, limited to the two named Nx library targets and local packaging. The run used the verified official Linux/amd64 Node 24.14.1 image and npm 11.11.0, verified pnpm 11.1.1, frozen Nx 17.1.1 and TypeScript 5.2.2, and the locked Rollup graph (executor 2.79.0, root 3.29.4). The exact source archive, toolchain, installed executor, and acquired materials are hashed in the index. Fork lockfile SHA-256 was `5d93f5f5826f4a8213ee6db16339f06d04388e2cbbfd509ec0d4ba441e9a69b5`. The release workflow and packaging configuration were inspected as source. The targets use tsc/Rollup to emit ESM and CommonJS, generate exports and copy the root README and per-package changelog.

The Nx patch is registered under the fork's legacy `package.json#pnpm` only. pnpm 11 reads that configuration from the workspace YAML. Neither the workspace YAML nor lock includes the patch, and the lock resolves the stock `@nx/rollup@17.1.1` tarball. The installed stock executor's `update-package-json.js` hashed to `13277350a2ee30b7322e84d2a276deca62018de57aa84fb86fa5543fe5196086`. Published `index.esm.js`, `index.cjs.js`, `index.cjs.mjs`, `index.cjs.default.js` and `index.cjs.d.ts` and resolved export targets agree with the stock layout. This resolves the patched-executor ambiguity for the selected inputs.

Acquisition verified SHA-512 for 1,087 public npm tarballs selected from the pinned fork inputs. A separate network-disabled loopback staging container prepared the immutable offline pnpm store. The build container ran as UID 1000, with no effective capabilities, no network routes or credentials, no host socket or AgentContext mount, a read-only root, verified read-only inputs, and 15 GiB temporary writable storage. CPU was capped at 2 vCPUs, memory at 8 GiB with zero swap and the run at 60 minutes. All lifecycle scripts were disabled, including the fork's normally allowed `@swc/core`, `core-js` and `nx` scripts. Preparation corrected platform line endings in the source export and used the verified Node binary directly to preserve the no-execute write mount. No build target ran in those preparation attempts.

The frozen offline install completed. Nx exited with “Missing Platform Dependency” while trying to find or load its `linux-x64` native module. The log does not establish whether availability or native loading caused the error. Neither Nx target ran, packaging was not reached, and no local archives were produced. Reproduction therefore **failed** for both packages. Isolation was kept in place. There are no measured content or archive metadata differences to disposition. Any later reproduction needs separately approved execution, a diagnosed cause and independently reviewed exact inputs. A successful later reproduction would support output correspondence and leave historical publisher authorization for separate verification. [Indexed logs and build inputs](eng-003a-evidence-index.md#r02-replay-and-controlled-reproduction)

## Source and published-member assessment

The replayed named comparison reports core ESM 47/47 and CJS 47/47 declarations and OpenAPI ESM 25/25 and CJS 25/26. Its printer/token comparison normalizes generated suffixes and rewrites a known namespace. It omits comments, certain punctuation and module statements and uses a modern parser/transpiler rather than the publisher's precise pipeline. R02's supplemental syntax inspection inventories full module statements, calls outside functions, literal imports, CJS assignment/export mappings, compatibility shims and declaration shapes. The exports resolve to archive members for both packages. It checks 42 core and two OpenAPI ESM/CJS binding pairs. It records module-time Symbol creation for core and the single CJS `require('@sapporta/rest-core')` for OpenAPI. The latter is the extra statement, bound once with no observed shadowing and used for `isAppRoute`, `isAppRouteOtherResponse` and `isStandardSchema`. ESM uses a corresponding external core import. The generated peer declaration and consumer lockfile keep the exact installed pair visible.

Printed static type shapes matched 109 core alias/interface declarations across 18 declaration files and 14 OpenAPI declarations across 13 files. Function declaration emission, type-resolution behavior and exact emitted declaration byte equivalence remain unproven. Full statement inventories expose export/initialization machinery and eight generated suffixes without executing the published code. They preserve the limits of static analysis for both packages. The matrix below hashes every published member and records tar path, mode, type, size and expected source relationship. Reproduced SHA-256 and exact-byte results are unavailable for every member. The local evidence also records archive order and metadata for a later comparison. [Static replay](eng-003a-r01-artifact-replay.md#r02-supplemental-static-replay)

### @sapporta/rest-core@3.52.2

| Member | Type / mode | Bytes | Published SHA-256 | Reproduced SHA-256 / byte match | Expected source |
| --- | --- | ---: | --- | --- | --- |
| `index.cjs.default.js` | regular / 0644 | 53 | `2295a3ae17c0d0a71b56159a5f00a19e49ac83f2e27bc00f4b1c595a5c813534` | Unavailable | Generated CommonJS compatibility shim |
| `index.cjs.js` | regular / 0644 | 28970 | `e2b5e524c5f8f174f01cc0922fc74bc2a06787a4f34546deaccc4eca90950d85` | Unavailable | libs/ts-rest/core/src via tsc/Rollup; see named and module inventories |
| `index.esm.js` | regular / 0644 | 27667 | `aebf34f4f2c604680f60796b1bb582341d978f1f2e99c17f4174eb91568d9a24` | Unavailable | libs/ts-rest/core/src via tsc/Rollup; see named and module inventories |
| `package.json` | regular / 0644 | 905 | `22f890898dd6117460b25f3f7a045219743d27c51f2d2b454f2c50712d2612f2` | Unavailable | libs/ts-rest/core/package.json plus Nx export/peer generation |
| `CHANGELOG.md` | regular / 0644 | 177 | `0d4ba3bf8d7416ca7eecd5867a1bc3ab43158191b5d237bf48f6d603f2e6d657` | Unavailable | libs/ts-rest/core/CHANGELOG.md via Nx asset copy |
| `README.md` | regular / 0644 | 2886 | `b24e5a99f87ff63e7604f91eb6c3198c60c3e1a0d093d71b8628d704d3a95151` | Unavailable | Fork root README.md via Nx asset copy |
| `index.cjs.mjs` | regular / 0644 | 93 | `cc926d114da8d83b563cbd09a08ceb48c500dd3bdb0f91d5924c3af460f5c8c8` | Unavailable | Generated CommonJS compatibility shim |
| `src/lib/client.d.ts` | regular / 0644 | 4656 | `1f518d30fbe80e33ed3aa9f7b0c667e8ec58545a428de07584dd1b77d1e7d13a` | Unavailable | libs/ts-rest/core/src/lib/client.ts via tsc declarations |
| `src/lib/dsl.d.ts` | regular / 0644 | 9987 | `9988fa4c815413d83d15c261d58c76ab0a777d3c304b42ab8ba9684a14c5daae` | Unavailable | libs/ts-rest/core/src/lib/dsl.ts via tsc declarations |
| `index.cjs.d.ts` | regular / 0644 | 29 | `6453348bfc587bf67d5854ca3077db6dd6d21d59cb2e4d49e68ffba96b86e1ff` | Unavailable | Generated declaration entrypoint forwarding to src/index.d.ts |
| `src/index.d.ts` | regular / 0644 | 540 | `08e33dcc02e843627f80ce05248f0ecefcf4c859cc0391f4b739cf3234f01870` | Unavailable | libs/ts-rest/core/src/index.ts via tsc declarations |
| `src/lib/infer-types.d.ts` | regular / 0644 | 6946 | `ad11390b97be7522891b10214e70a9aaecd03f4e4898cbcb04371c904b619b44` | Unavailable | libs/ts-rest/core/src/lib/infer-types.ts via tsc declarations |
| `src/lib/paths.d.ts` | regular / 0644 | 1437 | `ce9e99851c19ea29f79498209b163b72294975804fa8f33c075244030a78fead` | Unavailable | libs/ts-rest/core/src/lib/paths.ts via tsc declarations |
| `src/lib/query.d.ts` | regular / 0644 | 777 | `a2bcd9b7fe233cc16a0f798ccba05210c3e10b8d5bee7be47d3c87b814e3f6fc` | Unavailable | libs/ts-rest/core/src/lib/query.ts via tsc declarations |
| `src/lib/response-error.d.ts` | regular / 0644 | 1124 | `eeac1a636a5134b890f31cfde7414d4932379ddb6db1c325ccd098bd3a70e175` | Unavailable | libs/ts-rest/core/src/lib/response-error.ts via tsc declarations |
| `src/lib/response-validation-error.d.ts` | regular / 0644 | 675 | `8cde73be86aa36def1debdad2110ea509be6f7226a5555e2e8e60f99766159d2` | Unavailable | libs/ts-rest/core/src/lib/response-validation-error.ts via tsc declarations |
| `src/lib/server.d.ts` | regular / 0644 | 849 | `3dc1bf660c6f8fe13a9ff4e95bf00bb38da1a93d1014cfa5e4ca88ade91b453c` | Unavailable | libs/ts-rest/core/src/lib/server.ts via tsc declarations |
| `src/lib/standard-schema-utils.d.ts` | regular / 0644 | 2956 | `dee1203a4d2075dcd92c71e9551bedb671cf825c1b465aa21736bf736880fd9a` | Unavailable | libs/ts-rest/core/src/lib/standard-schema-utils.ts via tsc declarations |
| `src/lib/standard-schema.d.ts` | regular / 0644 | 2403 | `2ffe18a64b5397a4987d853922d7a90e02ac5ab5244fdf90478c2357820a4b22` | Unavailable | libs/ts-rest/core/src/lib/standard-schema.ts via tsc declarations |
| `src/lib/status-codes.d.ts` | regular / 0644 | 578 | `a9e6966757636fe27ab1664aa855141543503ad6ff09bbc235dda4cfc18d697a` | Unavailable | libs/ts-rest/core/src/lib/status-codes.ts via tsc declarations |
| `src/lib/test-helpers.d.ts` | regular / 0644 | 150 | `42ee442a8892aedb553076f9b1b069e32e7c4734ec2f2bfae90da2b017eaa303` | Unavailable | libs/ts-rest/core/src/lib/test-helpers.ts via tsc declarations |
| `src/lib/type-guards.d.ts` | regular / 0644 | 1457 | `6c65d491372684ca9768247adf9c89b24372c1ccf30763314877a622d111443e` | Unavailable | libs/ts-rest/core/src/lib/type-guards.ts via tsc declarations |
| `src/lib/type-utils.d.ts` | regular / 0644 | 5516 | `72008b7e8f73a3001d99302a5a64c596942231976e60ff156067e7c87b2edfd3` | Unavailable | libs/ts-rest/core/src/lib/type-utils.ts via tsc declarations |
| `src/lib/unknown-status-error.d.ts` | regular / 0644 | 244 | `ce51098a2f3114276854c819150276abf9238dc0c3065c9cd5d3904293ade7c2` | Unavailable | libs/ts-rest/core/src/lib/unknown-status-error.ts via tsc declarations |
| `src/lib/validation-error.d.ts` | regular / 0644 | 415 | `c6533764d0ce6d970c9b5ad7d3669c6c9529e6f7b97f5d042f90cc2b495fef03` | Unavailable | libs/ts-rest/core/src/lib/validation-error.ts via tsc declarations |

### @sapporta/rest-open-api@3.52.2

| Member | Type / mode | Bytes | Published SHA-256 | Reproduced SHA-256 / byte match | Expected source |
| --- | --- | ---: | --- | --- | --- |
| `index.cjs.default.js` | regular / 0644 | 53 | `2295a3ae17c0d0a71b56159a5f00a19e49ac83f2e27bc00f4b1c595a5c813534` | Unavailable | Generated CommonJS compatibility shim |
| `index.cjs.js` | regular / 0644 | 23206 | `6991f70750428bb48e89fadb972b45407e448726353d2e2fe2ec4588b1893001` | Unavailable | libs/ts-rest/open-api/src via tsc/Rollup; see named and module inventories |
| `index.esm.js` | regular / 0644 | 23037 | `70973f0e60601620375335d69d4c22456f00f8be20627032a0f98da54247cc6a` | Unavailable | libs/ts-rest/open-api/src via tsc/Rollup; see named and module inventories |
| `package.json` | regular / 0644 | 735 | `2c33aa52b6525d85ad8b5718f66f7e490efc7042796ec08793495789f11cf9ab` | Unavailable | libs/ts-rest/open-api/package.json plus Nx export/peer generation |
| `CHANGELOG.md` | regular / 0644 | 294 | `d2df13602c55493093baf2d4c066729cba219d6aea4b8d898617136827ea5e92` | Unavailable | libs/ts-rest/open-api/CHANGELOG.md via Nx asset copy |
| `README.md` | regular / 0644 | 2886 | `b24e5a99f87ff63e7604f91eb6c3198c60c3e1a0d093d71b8628d704d3a95151` | Unavailable | Fork root README.md via Nx asset copy |
| `index.cjs.mjs` | regular / 0644 | 93 | `cc926d114da8d83b563cbd09a08ceb48c500dd3bdb0f91d5924c3af460f5c8c8` | Unavailable | Generated CommonJS compatibility shim |
| `src/lib/parsers/body.d.ts` | regular / 0644 | 496 | `e63a7ad7a3d1bfa729d08e705256a67e1532d41e574cb9f76fb3b5542803e471` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/body.ts via tsc declarations |
| `src/lib/contract-traversal.d.ts` | regular / 0644 | 537 | `45e16cdc2ea12ffb143a5dbe68e44e2b78fc760a271883cb2249e81e4beab316` | Unavailable | libs/ts-rest/open-api/src/lib/contract-traversal.ts via tsc declarations |
| `src/lib/parsers/headers.d.ts` | regular / 0644 | 523 | `9ea3de971fb35091c5787bfbf169532ac350b315365028745d1354822c640dad` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/headers.ts via tsc declarations |
| `index.cjs.d.ts` | regular / 0644 | 29 | `6453348bfc587bf67d5854ca3077db6dd6d21d59cb2e4d49e68ffba96b86e1ff` | Unavailable | Generated declaration entrypoint forwarding to src/index.d.ts |
| `src/index.d.ts` | regular / 0644 | 137 | `ed5c1a436c45a676c9d80c53aebafc743fe61489b689bde6ea6afb0f8f252188` | Unavailable | libs/ts-rest/open-api/src/index.ts via tsc declarations |
| `src/lib/parsers/index.d.ts` | regular / 0644 | 233 | `de65c61c2d235597a0c2850f321d5337d0a4f94c8fab19375ea27c3437e99cff` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/index.ts via tsc declarations |
| `src/lib/parsers/path-params.d.ts` | regular / 0644 | 739 | `66611cce4c9f8a0b82bdf2c4c5e1279db178ccdcac48f1997a446275d0c6359a` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/path-params.ts via tsc declarations |
| `src/lib/parsers/query-params.d.ts` | regular / 0644 | 545 | `27992f5f567a9ec3d241978be7efdb811b8fdc453b3ce8c8686b5fbef498939c` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/query-params.ts via tsc declarations |
| `src/lib/parsers/test-helpers.d.ts` | regular / 0644 | 252 | `0613378f8e5ec7b072a832afd8d9970d900eba57f6243ef53039071c5414e833` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/test-helpers.ts via tsc declarations |
| `src/lib/ts-rest-open-api.d.ts` | regular / 0644 | 2414 | `21f720d56fcdda24e5551e5b8631394a268a860bd4a3a0a321d496f73f9a7bc9` | Unavailable | libs/ts-rest/open-api/src/lib/ts-rest-open-api.ts via tsc declarations |
| `src/lib/types.d.ts` | regular / 0644 | 2520 | `2011b22ee1432a723aa96fb9b1b8510b610d134289cf64eb274149f7c2cb5eae` | Unavailable | libs/ts-rest/open-api/src/lib/types.ts via tsc declarations |
| `src/lib/parsers/utils.d.ts` | regular / 0644 | 657 | `09cb136db738104295e0c50cdb960758254ef7f483715404cd9349cbd3369156` | Unavailable | libs/ts-rest/open-api/src/lib/parsers/utils.ts via tsc declarations |
| `src/lib/utils.d.ts` | regular / 0644 | 303 | `bf9e571f8be6c7278757bf7ffc8a4fd7914e44abc37b0a5de42f216ed2ffecc1` | Unavailable | libs/ts-rest/open-api/src/lib/utils.ts via tsc declarations |

## ENG-003A-003 — Governance

| Owner role | Required disposition |
| --- | --- |
| Internal dependency owner | Pending named assignment. Own exact pins, verification, monthly written disposition and exit plan |
| Independent supply-chain reviewer | Pending R02 review and acceptance. Verify replay, provenance and risk dispositions |
| Security incident escalation owner | Pending named assignment and an internal route for vulnerabilities or publisher compromise |
| Release owner | Record the retain/replace decision, gate acceptance and candidate identity after independent review |
| Open-source licensing reviewer | Pending exact notice correction review and final delivery verification |

Carry forward the unsent R01 inquiry about corrected MIT notice delivery, historical publication procedure, signed artifact-bound provenance, reproduction instructions, supported maintenance, fork-specific vulnerability reporting, escalation and succession. Contact requires separate owner authorization. Keep exact pins and integrity checks. Check advisories weekly, review immediately on publisher/source changes and record a monthly disposition. Trigger replacement on unresolved mandatory evidence, loss of maintenance or response, ownership drift or unmitigated risk. [R01 governance and draft inquiry](eng-003a-r01-licensing-and-provenance-remediation.md#eng-003a-003--governance-and-maintainer-inquiry)

## Offline advisories and disclosure

Full npm audits stay **blocked by the owner's data-disclosure policy**. Automatic approval review blocked the commands because pnpm 10.26.0 would disclose the dependency tree, workspace importer paths and versions, and integrity values. Exact-package OSV checks were previously authorized and returned no matches for the two versions. R02 rebuilt local lockfile graphs and SBOMs, checked dependency edges, peer-qualified instances and production reachability, and ran retained local matchers against both downloaded catalogs. They used exact package versions, npm SemVer ranges, skipped withdrawn advisories and deduplicated by advisory and exact package/version. No relevant ranges were unsupported. The raw archives and derived input digests matched retained evidence. Catalog identities are GitHub Advisory DB commit `75d0b2dcb83655f240504698313913a4ec1511c4` and OSV snapshot generation `1797033816365785`, captured in the December 11–12 evidence window. The index identifies the restricted copies.

The workspace covered 569 registry snapshots and 565 distinct package/versions (310 production and 255 development-only), with zero unreachable entries. Pilot tooling covered 41 (six production and 35 development-only) with no matches. Both catalogs gave the same 30 workspace tuples. Two moderate UUID matches (9.0.1 and 10.0.0) are production reachable. The 28 development-only matches comprise five critical, seven high, 13 moderate and three low. Exact Sapporta matches were zero in both snapshots. These are catalog- and date-bound results. Independent review of the restricted evidence, ENG-003B/ENG-003C, UUID and toolchain findings, and image OS/application coverage remain outstanding.

## Retain-or-replace recommendation

Withhold the current versions and plan R03 as the default if either mandatory finding lacks an independently acceptable correction. Propose at most **two engineering days of active investigation** after the necessary information and approvals are available. The timebox covers internal effort. It creates no commitment from an external publisher. A licensing decision alone would leave provenance open.

| Option | Licensing | Provenance and governance | Compatibility | Estimated engineering effort and pilot impact |
| --- | --- | --- | --- | --- |
| Retain exact versions as shipped | Both archives lack notice | No signed build evidence. Governance open | Current behavior characterized | No acceptable release path on current evidence |
| Corrected Sapporta publication | Require full notice in both new immutable versions | Require signed artifact-bound provenance and named maintainers | Rerun parity and image checks | 1–3 internal days after receipt, plus external lead time |
| Approved downstream redistribution | Exact method and all copies need licensing approval | Independently close provenance for original archives and record governance | Keep upstream package bytes, re-verify distributions | 1–3 days after approvals, plus image rebuild and review |
| Narrow internal fork | Preserve upstream notice and attributions | Own build, signatures, maintenance and security response | Lowest near-term semantic migration risk | 3–7 days, plus sustained maintenance and independent acceptance |
| AgentContext-owned adapter | Review origins, dependencies and all notice delivery | Own the narrow build, diagnostics and incident route | Highest direct control over DSL, emitted types and OpenAPI 3.0.2 | 5–10 days plus independent gates. Preferred R03 characterization path |
| Maintained contract-first alternative | Review specific packages and transitives | Verify versions, signatures and support | oRPC supports Zod 4. Its documented generator targets OpenAPI 3.1.1, so parity needs proof | 5–10 days or longer for API and schema parity |

Public upstream ts-rest is archived. The current stable 3.52.1 pair uses Zod 3, and the 3.53.0 release candidate still declares a Zod 3 peer for OpenAPI. Neither is a stable patched-Zod-4 drop-in. oRPC core candidates `@orpc/contract@1.17.3` and `@orpc/openapi@1.17.3` advertise MIT and npm provenance links. Before selection, independently verify exact artifact provenance, advisories, package notices and browser/worker behavior. [ts-rest FAQ](https://ts-rest.com/faq) · [Upstream repository](https://github.com/ts-rest/ts-rest) · [oRPC contract-first](https://orpc.dev/docs/contract-first) · [oRPC OpenAPI](https://v1.orpc.dev/docs/openapi/openapi-specification)

### Proposed ENG-003A-R03 — Contract Dependency Replacement

Authorize characterization first, then a small AgentContext-owned adapter behind the existing contracts and API-client imports if parity and effort are viable. Compare with a narrow maintained fork if the adapter cannot meet the compatibility budget. Keep all schemas canonical in `packages/contracts` and keep patched Zod 4. Characterize contract DSL and inference, API Fastify integration, browser request/response and error handling, credential-worker behavior, and build-time generator execution. Test input/output validation, status/header/cookie/array/action behavior, type inference and OpenAPI 3.0.2 parity. Preserve credential isolation, browser/server import boundaries and egress restrictions. Require exact artifact provenance, complete notice review, deterministic tests, advisory reruns, updated SBOMs and both regenerated final image dossiers with independently accepted scans and signatures. R03 is proposed and requires separate authorization.

## M7.REL-001 and regression evidence

Authorized preliminary image evidence may continue under M7.REL-001. This documentation-only change does not invalidate earlier preliminary observations. Final evidence is outstanding for **both** ordinary and credential workload images. Obtain exact candidate-bound OCI runtime manifest digests, independent digest verification, per-image SBOMs, dated OS and application vulnerability scans with full finding dispositions, proof of package notice delivery, independently accepted source/build provenance and the required release signature. Verify actual package identities in each image. A downstream notice correction, repack or replacement affecting shipped bytes requires regeneration and rescanning of affected browser and image distributions and their digest-bound evidence. DEC-008 and DEC-009 stay pending. [Release checklist](../milestone-7/m7.p1b-release-evidence-checklist.md) · [Owner decision register](../milestone-7/m7.p1b-owner-decision-register.md) · [Pilot Dockerfile](../../infra/pilot/pilot.Dockerfile)

The established local store supported both frozen offline installs with scripts disabled. R02 passed contracts (96 tests), API (1,455), credential worker (355), the web package (18), OpenAPI generation, dependency boundaries, typecheck, Turbo lint, strict ESLint, workspace build (19 cached tasks on the same source tree), and pilot verification (98 tests and a matching no-lookup template). The committed artifact count is OpenAPI 3.0.2, 186 paths, 224 operations and 2,016 response declarations. Contract tests checked 103 bounded request-array paths and the four-action grant cap. Exact-head ENG-001 policy and hosted validation evidence live in PR #104. CI results do not close the licensing, package provenance or image gates. [ENG-001 policy](eng-001-ci-performance-optimization.md) · [PR #104](https://github.com/thepembeweb/agentcontext/pull/104)

## Acceptance and independent review

| Finding | Severity | R02 status and required action | Responsible role |
| --- | --- | --- | --- |
| ENG-003A-R01-E01 | Verification limitation | Open. Access was skipped. Reviewer must obtain verified public inputs or an approved private packet and repeat the replay | Release owner and independent reviewer |
| ENG-003A-001 | P1 | Open for both. Approve the precise correction and independently verify notice delivery by distribution digest | Licensing reviewer and release owner |
| ENG-003A-002 | P1 | Open for both. Accept artifact-bound signed provenance or authorized reproduction and independently resolve correspondence and historical provenance | Supply-chain reviewer and dependency owner |
| ENG-003A-003 | P2 | Governance requirements documented. Named roles, incident route and ongoing acceptance pending | Release owner |
| Full npm audits | Evidence limitation | Blocked by disclosure policy. Review alternatives locally and record residual coverage | Supply-chain reviewer |
| M7.REL-001 | Release gate | Both final-image scans and associated release evidence outstanding | Release owner and image/security reviewers |

The independent reviewer should authenticate the exact head, base, policy and hosted run conclusions in the draft, verify the ZIP and manifest hashes or retrieve the identified public inputs, and rehash both archives and all 45 members. Repeat the P-256 and committed SRI verification locally. Verify the complete notice search, tags, failed workflow, missing attestations, installed executor and failed native Nx startup. Review the supplemental statement/export/declaration evidence and its limits. With authorized local access, review the advisory graph, snapshots, matching and gaps. Return a separate disposition for E01, ENG-003A-001, ENG-003A-002 and ENG-003A-003. Any acceptance of the two exact packages requires those findings and the candidate-bound image gates to be resolved.

| Criteria | R02 disposition |
| --- | --- |
| AC01–04 | R01 head, main and existing draft verified. Historical evidence preserved. Use the draft for post-push state |
| AC05–07 | ZIP, manifest and all packet members implementation-verified |
| AC08 | Open. Owner skipped reviewer access |
| AC09–17 | Both archives, signatures, committed SRIs, members and notice deficiency implementation-verified. Independent replay pending |
| AC18–19 | Licensing decision explicitly pending. Distribution verification requirements recorded |
| AC20–24 | Tags, publication gap, approval, build inputs and isolation documented |
| AC25–27 | Both reproductions failed at Nx startup. Complete output comparison unavailable |
| AC28–30 | Static module/export and declaration evidence recorded. Reproduced member and declaration differences unavailable |
| AC31–34 | Historical publisher uncertainty preserved. Roles pending. Advisory substitute replayed locally. Full audit blocked |
| AC35–38 | Retain-or-replace recommendation, R03 trigger, image implications and passing local regression documented |
| AC39 | Use candidate-specific hosted status in the draft. A skipped job provides no executed validation |
| AC40–47 | Documentation-only scope. No unauthorized execution or disclosure. PR draft, ENG-003 open, DEC-009 pending. No release waiver or live operations |
