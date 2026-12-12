# ENG-003A evidence index

This index accompanies the [provenance report](eng-003a-sapporta-dependency-provenance.md). Controlled files are indexed relative to the restricted local ENG-003A evidence directory identified by collection ID `20261211-234726`. The local review copy retains raw responses, exact archives, public Git objects and reviewer logs. This index carries digests and safe references. Full dependency inventories, generated distributions and local logs remain in controlled storage. Retrieval and generation times below are UTC.

| Evidence ID | Source | Exact identity or controlled relative path | Retrieved or generated UTC | SHA-256 | Review result |
| --- | --- | --- | --- | --- | --- |
| E01 | [PR #103](https://github.com/thepembeweb/agentcontext/pull/103) · [Issue #100](https://github.com/thepembeweb/agentcontext/issues/100) | `reports/github-predecessor-and-issue.json` | 2026-12-11T23:58:06Z | `d237fd29413835274c8553f1f9a2e78aa88247e3d482b91a48b38aa810399799` | Merged at the accepted main SHA. Issue open and ENG-003A prioritized |
| E02 | [npm registry](https://registry.npmjs.org/@sapporta%2Frest-core) | `registry/sapporta-rest-core.json` | 2026-12-11T23:47:50Z | `24145ed533bffc274e1a0883faee3d7185e119f23fbabdf6ffb02187ebc6b7c8` | Package history, maintainers and version metadata |
| E02a | Derived from E02 | `registry/sapporta-rest-core-version.json` | 2026-12-11T23:48:45Z | `70d2abcbafc39e18f85ef3fdf7bd84d2bca442317ee637d068d9245253497d06` | Version 3.52.2 metadata |
| E03 | [npm registry](https://registry.npmjs.org/@sapporta%2Frest-open-api) | `registry/sapporta-rest-open-api.json` | 2026-12-11T23:47:52Z | `4db7f4c26baa14d4a2a86b31c89c7709e26e0fd5dbe58b664c4c0b0d30598129` | Package history, maintainers and version metadata |
| E03a | Derived from E03 | `registry/sapporta-rest-open-api-version.json` | 2026-12-11T23:48:47Z | `7e52eab8e7c66d07cd61fa6ba1f66260f5d9b3631c079b2861be3519cb2f4a4f` | Version 3.52.2 metadata |
| E04 | [Public signing keys](https://registry.npmjs.org/-/npm/v1/keys) | `registry/registry-keys.json` | 2026-12-11T23:47:55Z | `faf23d8753d5bb79df250f10391ac89b63ecf7743e48487a544a99c847f9c8df` | Public P-256 key verified both registry signatures |
| E05 | Controlled evidence | `candidate.txt` | 2026-12-11T23:47:27Z | `0ae17f672b008a2a600201537f81db11e44a7170f52777f15cbe164535a04a03` | Accepted baseline matches fetched origin/main |
| E06 | [Exact core archive](https://registry.npmjs.org/@sapporta/rest-core/-/rest-core-3.52.2.tgz) | `artifacts/sapporta-rest-core-3.52.2.tgz` | 2026-12-11T23:48:46Z | `a4bda225dec9bdaaf6c14a7069b573c62b490fe47635c7d8a0d5367e4a8700cb` | Hashes match registry and lockfile |
| E07 | [Exact OpenAPI archive](https://registry.npmjs.org/@sapporta/rest-open-api/-/rest-open-api-3.52.2.tgz) | `artifacts/sapporta-rest-open-api-3.52.2.tgz` | 2026-12-11T23:48:47Z | `0f1f9f7593b9c15741259f5ac62ed2741f91fcad7d0fc3d5820b4d9bca299a34` | Hashes match registry and lockfile |
| E08 | [npm attestation endpoint](https://registry.npmjs.org/-/npm/v1/attestations/@sapporta%2Frest-core@3.52.2) | `registry/sapporta-rest-core-attestations.json` | 2026-12-11T23:48:47Z | `c8d3eae160a892e32837db3dcae515e843e5383fef52b8141940c8bcf8b6d59f` | HTTP 404 |
| E09 | [npm attestation endpoint](https://registry.npmjs.org/-/npm/v1/attestations/@sapporta%2Frest-open-api@3.52.2) | `registry/sapporta-rest-open-api-attestations.json` | 2026-12-11T23:48:48Z | `c8d3eae160a892e32837db3dcae515e843e5383fef52b8141940c8bcf8b6d59f` | HTTP 404 |
| E10 | [GitHub fork repository API](https://api.github.com/repos/jasim/sapporta-rest) | `source/fork.json` | 2026-12-11T23:47:50Z | `d2e22aaafc5652e423ebaa456de15b8f2e70569cb5805981b99c5a66ae9cbeb5` | Personal owner, GitHub fork flag false |
| E11 | [GitHub maintainer API](https://api.github.com/users/jasim) | `source/npm-user.json` | 2026-12-11T23:47:55Z | `291b5c187f3f44078c3c6b061eb21823945ddbd92f17aca71657bf0e9df03304` | Profile corroborates the npm profile's public link |
| E12 | [Git tags](https://github.com/jasim/sapporta-rest/tags) | `source/fork-refs.txt` | 2026-12-11T23:48:55Z | `e2e77f1bce592bfa3f88fe50191ee7505a75b14b196b6a475dfde6ac44bd5e62` | Both annotated tags peel to registry gitHead |
| E12a | [GitHub tags API](https://api.github.com/repos/jasim/sapporta-rest/tags) | `source/fork-tags.json` | 2026-12-11T23:47:51Z | `800bd301bff23842b971b82d4e241c7cfa5ebbbb2017e84b2c93ec8dbee12d47` | First page includes inherited tags. Full tag listing is E12 |
| E13 | [Fork releases](https://api.github.com/repos/jasim/sapporta-rest/releases) | `source/fork-releases.json` | 2026-12-11T23:47:52Z | `2ba33ca0557f1bb5b7ba88d67f9d0093c7185a36ec51fe2b7bd9372d3e001d6d` | No releases returned |
| E13a | [Fork issues](https://github.com/jasim/sapporta-rest/issues) | `source/fork-issues.json` | 2026-12-11T23:47:53Z | `2ba33ca0557f1bb5b7ba88d67f9d0093c7185a36ec51fe2b7bd9372d3e001d6d` | No open or closed issues returned |
| E13b | [Fork contributors](https://api.github.com/repos/jasim/sapporta-rest/contributors) | `source/fork-contributors.json` | 2026-12-11T23:47:53Z | `ec52cf59d65d4de86fdfc38eadb983182ca18a65a85880c81cca29b355217175` | Inherited upstream history and one visible active fork author |
| E14 | [Official ts-rest repository API](https://api.github.com/repos/ts-rest/ts-rest) | `source/upstream.json` | 2026-12-11T23:47:54Z | `a97d8a22b49d37fb4762e78c0aaee37dd5769ce46bb140ec7d2148e9830bfb02` | Official repo archived |
| E14a | [Official core registry](https://registry.npmjs.org/@ts-rest%2Fcore) | `registry/ts-rest-core.json` | 2026-12-11T23:47:53Z | `57b22bd09808f9017e3e8d58f3567e139c25df6bc35077b5927e55d68780948a` | Stable 3.52.1, RC 3.53.0-rc.1 |
| E14b | [Official OpenAPI registry](https://registry.npmjs.org/@ts-rest%2Fopen-api) | `registry/ts-rest-open-api.json` | 2026-12-11T23:47:54Z | `055d477aedede8f0c299841b7369b73e75242ecbaa3a537407b934f0ac4bd05a` | Stable 3.52.1, RC 3.53.0-rc.1 |
| E15 | [Exact commit](https://api.github.com/repos/jasim/sapporta-rest/commits/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6) | `source/fork-main-commit.json` | 2026-12-11T23:50:53Z | `4c252870405d8f1d452975a7beb1c1ae0531b73ed2d4150f6cdb9f9965b60669` | GitHub attributes it to jasim. Unsigned |
| E15a | [Fork workflows](https://api.github.com/repos/jasim/sapporta-rest/actions/workflows) | `source/fork-workflows.json` | 2026-12-11T23:47:54Z | `c8126aef55635a12afb875a09fcda4e0ed606301fd52c1b525fa79479764cf34` | Active Build Test and Release workflows |
| E16 | [Fork Actions](https://github.com/jasim/sapporta-rest/actions) | `source/fork-public-runs.json` | 2026-12-11T23:50:54Z | `3b2a347c7dcdc57f6ce3e4073978f121851f0d9a4ac5dd916a42b11ccb53a742` | All eight public runs failed |
| E16a | [Exact Release run](https://github.com/jasim/sapporta-rest/actions/runs/25792868504) | `source/fork-run-25792868504-jobs.json` | 2026-12-11T23:51:28Z | `72b511f0584d13abe19c3ce2d8474ffa9562a26cbf36e9b90ca240f6e14f01e2` | Failed build job. No steps in response |
| E16b | [Exact Build Test run](https://github.com/jasim/sapporta-rest/actions/runs/25792868532) | `source/fork-run-25792868532-jobs.json` | 2026-12-11T23:51:27Z | `18477315eb8b2df4ad1ff7a612a0d926ba0beb7858e8e87c6ad4b73cf9501cee` | Both jobs failed. No steps in response |
| E16c | [Published advisories endpoint](https://api.github.com/repos/jasim/sapporta-rest/security-advisories?state=published) | `source/fork-security-policy.json` | 2026-12-11T23:50:55Z | `2ba33ca0557f1bb5b7ba88d67f9d0093c7185a36ec51fe2b7bd9372d3e001d6d` | No advisories returned |
| E17 | Controlled evidence | `reports/rest-core-inventory.json` | 2026-12-11T23:50:27Z | `0a8aa183cd0d247e40d06725ce846a778566e5bb55ff6402eb91173b683272b3` | Complete archive member inventory |
| E17a | Controlled evidence | `reports/rest-core-text-review.json` | 2026-12-11T23:50:27Z | `5f6ca4728a4f585ca6ed8c33343bb2669b0b9b72ca641f1a9a61248e1ae28f96` | Static signals sampled in context |
| E17b | Controlled evidence | `reports/rest-core-source-correspondence.json` | 2026-12-11T23:53:08Z | `3f8e51f1aa07b390cc6a7a592c30da46545e06d65a68e9f3e20d5231ffb7a3c6` | Static bundle/source comparison, license search and matching docs |
| E18 | Controlled evidence | `reports/rest-open-api-inventory.json` | 2026-12-11T23:50:27Z | `a1d0b3c99df60f1360e12de0bccf7e19423394a4714cb003905401f8c7d2641b` | Complete archive member inventory |
| E18a | Controlled evidence | `reports/rest-open-api-text-review.json` | 2026-12-11T23:50:27Z | `1c97b9ee0168fdecb933a4449f39465869e02d38c3502da9466c31bcfb197eee` | Static signals sampled in context |
| E18b | Controlled evidence | `reports/rest-open-api-source-correspondence.json` | 2026-12-11T23:53:09Z | `2e6ab85b45d018f9da8a5e215c42ac9444ce27d9db5dec15760471cb47f5a040` | Static bundle/source comparison, license search and matching docs |
| E19 | Controlled evidence | `reports/artifact-review.json` | 2026-12-11T23:50:27Z | `2ee1ab88f100c672b578ccd026c192dd0131a5b1fc0533b89e5d07530e7d8f45` | Signatures, manifest/source comparison and map inventory |
| E19a | Controlled evidence | `reports/static-artifact-inventory.cjs` | 2026-12-11T23:58:06Z | `0668fd61845912515b9a0e43ef44703f5371462475ced75bd50d998ce0f384e9` | Reviewer-authored bounded archive reader and signature verifier |
| E19b | Controlled evidence | `reports/static-correspondence.cjs` | 2026-12-11T23:53:04Z | `ab80eb2b656341b2898eb3f885c260d9deebabb4ce69daa9261d4d7b11308883` | Reviewer-authored source/token/notice comparison |
| E20 | [OSV querybatch](https://api.osv.dev/v1/querybatch) | `reports/osv-request.json` | 2026-12-11T23:50:01Z | `617a9f5dee3bd8ce8d0ce1f04d915ac2f97e3e4f8b32ab1fe6adf9efdede82ca` | Only four public npm package/version pairs |
| E20a | [OSV querybatch](https://api.osv.dev/v1/querybatch) | `reports/osv-result.json` | 2026-12-11T23:50:03Z | `1d3b3028309f42f104f47f2023c84a49d3582b917a8eede35750fec991a596cf` | No hits among the four version-specific queries |
| E21 | Controlled evidence | `reports/frozen-install.log` | 2026-12-11T23:51:49Z | `548b13b931a0b2ab22cf8d24f22528a383b8e6cc3a86f2f7ea5e324f4c96e752` | Frozen, offline, ignore-scripts install passed |
| E21a | Controlled evidence | `reports/list-core.log` | 2026-12-11T23:52:20Z | `943d2d6daab64fb4c73cfaf4802f4277ab1878a6d11fe1f4fba7f2ba072987de` | Recursive core dependency paths |
| E21b | Controlled evidence | `reports/list-open-api.log` | 2026-12-11T23:52:21Z | `37a2f8e70b4cd6b05c964ca7c6d4b4f5ee13bacaee418d87354206638cbc5bcf` | Recursive generator dependency paths |
| E21c | Controlled evidence | `reports/list-zod.log` | 2026-12-11T23:52:22Z | `76fd556929b71d8fe0a1dad0b650780cb899a8f1dc4f0dde0dfb545105fb64b2` | Production Zod resolves to 4.6.7 |
| E21d | Controlled evidence | `reports/list-uuid.log` | 2026-12-11T23:52:22Z | `bd98598cfc0734e9cda5b90c3dd85358f0722fd7dd614dd87d34116776366c93` | LangGraph and SDK UUID paths |
| E21e | Controlled evidence | `reports/why-core-exit.tsv` | 2026-12-11T23:52:22Z | `7f282959d3b34e1dee8fe1bde17b9667de72d968a7538de1523bb71d229934c1` | Exit codes for graph commands. Nonrecursive root why commands produced no entries |
| E21f | Controlled evidence | `reports/production-rest-core.log` | 2026-12-12T00:00:20Z | `79a3ed8d66a81fc9c665a31054bff28fc04460537cd980dd96e7b9654d1a8973` | Recursive production paths for core |
| E21g | Controlled evidence | `reports/production-rest-open-api.log` | 2026-12-12T00:00:21Z | `dfa7e4cbc22028d01b602d857b67bb966464d83848b9fee184f29fab692abd4f` | Recursive production paths for generator |
| E22 | Controlled evidence | `reports/workspace-sbom.cdx.json` | 2026-12-11T23:54:17Z | `d48e54bd877b7e5950f62955604cb262093d936669221709b7358495afe506f1` | Root workspace CycloneDX 1.6 inventory |
| E22a | Controlled evidence | `reports/workspace-package-inventory.json` | 2026-12-11T23:54:17Z | `7e1c12f3656007d14245c6a892aacfbe9cc9969252f75fcf906002c75a5ccff7` | Deduplicated name/version and production classification |
| E22b | Controlled evidence | `reports/pilot-tooling-sbom.cdx.json` | 2026-12-11T23:54:17Z | `bc26242217f15fe88636f55b5683ac3cd12f945bd44f59688096de48d4eef758` | Standalone pilot tooling CycloneDX 1.6 inventory |
| E22c | Controlled evidence | `reports/pilot-tooling-package-inventory.json` | 2026-12-11T23:54:17Z | `39b49743ed3b87fbd688fa9d2d8e64c9122ba51799408f825f6d4df9c22089b4` | Standalone name/version and production classification |
| E22d | Controlled evidence | `reports/generate-lockfile-sbom.cjs` | 2026-12-11T23:54:15Z | `b46fab98760e87526e1adcf24e0470a55749104e7c27072036626cda44d38be2` | Reviewer-authored graph and CycloneDX export |
| E23 | [Public advisory database](https://github.com/github/advisory-database/commit/75d0b2dcb83655f240504698313913a4ec1511c4) | `reports/github-advisory-database-ref.json` | 2026-12-11T23:53:32Z | `ac6659f6174c1d666e4cdaa0f537dc578fee9aaf706cd8fc2b889f6ddf0068ef` | Pinned database snapshot |
| E23a | [Exact snapshot archive](https://codeload.github.com/github/advisory-database/zip/75d0b2dcb83655f240504698313913a4ec1511c4) | `reports/github-advisory-database.zip` | 2026-12-11T23:56:00Z | `e7a6e35518b4484c1d3fe32ac1ef0252c84a6ceaf2b534ecd5a02ab955d645cd` | Public data download only |
| E23b | Controlled evidence | `reports/github-npm-advisories.ndjson` | 2026-12-11T23:57:56Z | `ec1016f0f02a42c69a47955274c195d44be3d7c663809fca2ce949e02e269509` | Extracted npm advisory records from reviewed and unreviewed folders |
| E23c | Controlled evidence | `reports/offline-advisory-match.cjs` | 2026-12-11T23:58:38Z | `fc70a943bdfac76fe0b4788691427ceaa474404f14f8e55d8b3f560272bff4dd` | Reviewer-authored local npm semver range comparison |
| E23d | Controlled evidence | `reports/offline-advisory-matches.json` | 2026-12-11T23:58:39Z | `3b9818ef7b60dd2c325a3719c40e93e44a7e948c4522611edba0adb4b9d1395d` | Matched findings by ecosystem, exact version and exposure |
| E24 | Controlled evidence | `reports/local-image-preflight.log` | 2026-12-11T23:54:38Z | `e4f9639062764a88a8fdbf5720c9685680f2c81ce8d73324f2177d60fb927308` | Local Docker available. No matching baseline image |
| E24a | Controlled evidence | `reports/local-image-inputs.log` | 2026-12-11T23:59:14Z | `094c5b2adbdc1485c93b403738b4294791b6f1f7fdc02f58a6ad7ae7904ab464` | Pinned image bases unavailable from local image store. No cached Trivy or Grype image |
| E25 | Controlled evidence | `reports/contracts.log` | 2026-12-11T23:52:28Z | `bb6049defa4fb4774885c5fc95997c842dced873c7b519db1482d9eb553f50fd` | 96/96 passed, including bounded-array and type-inference tests |
| E25a | Controlled evidence | `reports/api.log` | 2026-12-11T23:58:11Z | `4d1186ec3d64f1fcbef95020e5b860f4366e06773d7fd79b49249811d924c956` | 1,455/1,455 passed |
| E25b | Controlled evidence | `reports/openapi.log` | 2026-12-11T23:58:15Z | `837d1e34fba023f86501310f9e416590e1b55b9a3c3266368299b64ca42faa9b` | Generated OpenAPI matches committed document |
| E25c | Controlled evidence | `reports/boundaries.log` | 2026-12-11T23:58:27Z | `807b5ed71863bb00879c660dde4423520c355760ccac47a560da81004671b6bc` | 4/4 boundary tests, 19 workspace and 10 browser-reachable packages |
| E25d | Controlled evidence | `reports/web-unit.log` | 2026-12-11T23:58:30Z | `826cf3faaddf351080e7bb2df3f56817b3c274eaeaee7ea8903b316265add79b` | 18/18 passed |
| E25e | Controlled evidence | `reports/credential-unit.log` | 2026-12-11T23:58:57Z | `657b98b211c2a1691ad2350891738db4097ff140836e020eb8f3bd8e52dc5613` | 355/355 passed |
| E25f | Controlled evidence | `reports/typecheck.log` | 2026-12-11T23:58:52Z | `e19d5e01200b9c3e3eff1f592c82eb2caf6f6cac77cd50a660f5bf1d537454de` | Workspace typecheck passed |
| E25g | Controlled evidence | `reports/contracts-exit.tsv` | 2026-12-11T23:58:57Z | `68646dcdfb743e7adfb7d7ab7b1756f867564b581057fada6e001694803e0176` | Exit codes for deterministic test and boundary commands |
| E25h | Controlled evidence | `reports/workspace-lint.log` | 2026-12-12T00:00:43Z | `c338f5d7790d364b5eecb3560459863a330f5ce1ac23b288797193cda7836191` | All 19 workspace lint tasks passed |
| E25i | Controlled evidence | `reports/eslint.log` | 2026-12-12T00:00:43Z | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` | No ESLint output, exit 0 recorded in E25k |
| E25j | Controlled evidence | `reports/build.log` | 2026-12-12T00:02:12Z | `c998716a8f76f76f04e20582a6c9b97d03659d154b48c7d6bbbf477f675e5fa0` | All 19 workspace build tasks passed |
| E25k | Controlled evidence | `reports/typecheck-exit.tsv` | 2026-12-12T00:02:12Z | `3c11e67c85c782364f36e4c39ed1766e11c422f44ab3e63b26b0ecaf36786834` | Exit codes for typecheck, workspace lint, ESLint and build |
| E26 | Controlled evidence | `reports/browser-mock.log` | 2026-12-11T23:58:25Z | `4b224c9b833a2f3f9c5a1b6ac7b7cadc0be4e01261f52b73a63f3e31dc948fc3` | Mock browser build passed |
| E26a | Controlled evidence | `reports/browser-simulated.log` | 2026-12-11T23:58:39Z | `cf3106df97b69fa61428eb22e1328dc1029a4b0492a232c1acfe5ebc491a3be4` | Simulated browser build passed |
| E26b | Controlled evidence | `reports/browser-production.log` | 2026-12-11T23:58:53Z | `c735ef489e4550a9d606fe82538df88bbeae53a17fb6eeec3bf67b49fc789781` | Production browser build passed |
| E26c | Controlled evidence | `reports/browser-source-inventory.json` | 2026-12-12T00:00:55Z | `a10bb6b60f3e4da5453608625e77b3d93d3a018e3ad8b945951a5ed0706c09b7` | Single core bundle and single Zod version, no generator or Node provider in each build |
| E27 | Controlled evidence | `source/sapporta-and-upstream.bundle` | 2026-12-12T00:00:56Z | `3a2aff81dbcac8c0c5e5776025b0e1a249dbbd4acc1ae576c42c84de30fbc5b9` | Verified bare bundle containing published tag objects, fork commit and exact compared upstream refs |

## Artifact members

| Package | Registry SRI and committed lock SRI | Registry SHA-1 | Expanded bytes |
| --- | --- | --- | ---: |
| @sapporta/rest-core@3.52.2 | `sha512-EtOYEXZwCPgdEsl6tTWzo4ORRSwiXIZBfKtyrv2+YkXRYU4Nn8tU21FzxsJqmLg9Jk2FDXngaXt8xYWpZGRjzg==` | `d0df0b257e84974eb763afe9191600d026bc89bb` | 101,490 |
| @sapporta/rest-open-api@3.52.2 | `sha512-iaYg8vRLHSZBzhLEuXGrRF7fAi7/tPuARW8yR7NoI0WAWxx2W7fgEJKzHFLionT4qaE30Qr2USYQfe/2YTWnTw==` | `e0f819fb6f85dc8da9b63cd4179c465c0366d29e` | 59,689 |

SHA-256 is over each uncompressed regular tar member. Both manifests and README files declare or reference MIT. Neither member inventory contains a license/NOTICE or source-map file. The checked-in source license SHA-256 is `ca6b6bf9cffce1f45eba9c6f6b0905f4e8d0f0511e09d5cdac748d638112f892`. [Exact source license](https://github.com/jasim/sapporta-rest/blob/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/LICENCE)

### @sapporta/rest-core@3.52.2

| File | Bytes | SHA-256 | Purpose | Review disposition |
| --- | ---: | --- | --- | --- |
| `index.cjs.default.js` | 53 | `2295a3ae17c0d0a71b56159a5f00a19e49ac83f2e27bc00f4b1c595a5c813534` | Entry shim | Forwards to CJS entry |
| `index.cjs.js` | 28970 | `e2b5e524c5f8f174f01cc0922fc74bc2a06787a4f34546deaccc4eca90950d85` | Runtime distribution | Static review and source comparison completed |
| `index.esm.js` | 27667 | `aebf34f4f2c604680f60796b1bb582341d978f1f2e99c17f4174eb91568d9a24` | Runtime distribution | Static review and source comparison completed |
| `package.json` | 905 | `22f890898dd6117460b25f3f7a045219743d27c51f2d2b454f2c50712d2612f2` | Manifest | Checked against registry and source |
| `CHANGELOG.md` | 177 | `0d4ba3bf8d7416ca7eecd5867a1bc3ab43158191b5d237bf48f6d603f2e6d657` | Documentation | Matches the source blob |
| `README.md` | 2886 | `b24e5a99f87ff63e7604f91eb6c3198c60c3e1a0d093d71b8628d704d3a95151` | Documentation | Matches the source blob |
| `index.cjs.mjs` | 93 | `cc926d114da8d83b563cbd09a08ceb48c500dd3bdb0f91d5924c3af460f5c8c8` | Entry shim | Forwards to CJS entry |
| `src/lib/client.d.ts` | 4656 | `1f518d30fbe80e33ed3aa9f7b0c667e8ec58545a428de07584dd1b77d1e7d13a` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/dsl.d.ts` | 9987 | `9988fa4c815413d83d15c261d58c76ab0a777d3c304b42ab8ba9684a14c5daae` | Type declaration | Inventoried and checked against the source layout |
| `index.cjs.d.ts` | 29 | `6453348bfc587bf67d5854ca3077db6dd6d21d59cb2e4d49e68ffba96b86e1ff` | Type declaration | Inventoried and checked against the source layout |
| `src/index.d.ts` | 540 | `08e33dcc02e843627f80ce05248f0ecefcf4c859cc0391f4b739cf3234f01870` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/infer-types.d.ts` | 6946 | `ad11390b97be7522891b10214e70a9aaecd03f4e4898cbcb04371c904b619b44` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/paths.d.ts` | 1437 | `ce9e99851c19ea29f79498209b163b72294975804fa8f33c075244030a78fead` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/query.d.ts` | 777 | `a2bcd9b7fe233cc16a0f798ccba05210c3e10b8d5bee7be47d3c87b814e3f6fc` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/response-error.d.ts` | 1124 | `eeac1a636a5134b890f31cfde7414d4932379ddb6db1c325ccd098bd3a70e175` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/response-validation-error.d.ts` | 675 | `8cde73be86aa36def1debdad2110ea509be6f7226a5555e2e8e60f99766159d2` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/server.d.ts` | 849 | `3dc1bf660c6f8fe13a9ff4e95bf00bb38da1a93d1014cfa5e4ca88ade91b453c` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/standard-schema-utils.d.ts` | 2956 | `dee1203a4d2075dcd92c71e9551bedb671cf825c1b465aa21736bf736880fd9a` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/standard-schema.d.ts` | 2403 | `2ffe18a64b5397a4987d853922d7a90e02ac5ab5244fdf90478c2357820a4b22` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/status-codes.d.ts` | 578 | `a9e6966757636fe27ab1664aa855141543503ad6ff09bbc235dda4cfc18d697a` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/test-helpers.d.ts` | 150 | `42ee442a8892aedb553076f9b1b069e32e7c4734ec2f2bfae90da2b017eaa303` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/type-guards.d.ts` | 1457 | `6c65d491372684ca9768247adf9c89b24372c1ccf30763314877a622d111443e` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/type-utils.d.ts` | 5516 | `72008b7e8f73a3001d99302a5a64c596942231976e60ff156067e7c87b2edfd3` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/unknown-status-error.d.ts` | 244 | `ce51098a2f3114276854c819150276abf9238dc0c3065c9cd5d3904293ade7c2` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/validation-error.d.ts` | 415 | `c6533764d0ce6d970c9b5ad7d3669c6c9529e6f7b97f5d042f90cc2b495fef03` | Type declaration | Inventoried and checked against the source layout |

### @sapporta/rest-open-api@3.52.2

| File | Bytes | SHA-256 | Purpose | Review disposition |
| --- | ---: | --- | --- | --- |
| `index.cjs.default.js` | 53 | `2295a3ae17c0d0a71b56159a5f00a19e49ac83f2e27bc00f4b1c595a5c813534` | Entry shim | Forwards to CJS entry |
| `index.cjs.js` | 23206 | `6991f70750428bb48e89fadb972b45407e448726353d2e2fe2ec4588b1893001` | Runtime distribution | Static review and source comparison completed |
| `index.esm.js` | 23037 | `70973f0e60601620375335d69d4c22456f00f8be20627032a0f98da54247cc6a` | Runtime distribution | Static review and source comparison completed |
| `package.json` | 735 | `2c33aa52b6525d85ad8b5718f66f7e490efc7042796ec08793495789f11cf9ab` | Manifest | Checked against registry and source |
| `CHANGELOG.md` | 294 | `d2df13602c55493093baf2d4c066729cba219d6aea4b8d898617136827ea5e92` | Documentation | Matches the source blob |
| `README.md` | 2886 | `b24e5a99f87ff63e7604f91eb6c3198c60c3e1a0d093d71b8628d704d3a95151` | Documentation | Matches the source blob |
| `index.cjs.mjs` | 93 | `cc926d114da8d83b563cbd09a08ceb48c500dd3bdb0f91d5924c3af460f5c8c8` | Entry shim | Forwards to CJS entry |
| `src/lib/parsers/body.d.ts` | 496 | `e63a7ad7a3d1bfa729d08e705256a67e1532d41e574cb9f76fb3b5542803e471` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/contract-traversal.d.ts` | 537 | `45e16cdc2ea12ffb143a5dbe68e44e2b78fc760a271883cb2249e81e4beab316` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/headers.d.ts` | 523 | `9ea3de971fb35091c5787bfbf169532ac350b315365028745d1354822c640dad` | Type declaration | Inventoried and checked against the source layout |
| `index.cjs.d.ts` | 29 | `6453348bfc587bf67d5854ca3077db6dd6d21d59cb2e4d49e68ffba96b86e1ff` | Type declaration | Inventoried and checked against the source layout |
| `src/index.d.ts` | 137 | `ed5c1a436c45a676c9d80c53aebafc743fe61489b689bde6ea6afb0f8f252188` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/index.d.ts` | 233 | `de65c61c2d235597a0c2850f321d5337d0a4f94c8fab19375ea27c3437e99cff` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/path-params.d.ts` | 739 | `66611cce4c9f8a0b82bdf2c4c5e1279db178ccdcac48f1997a446275d0c6359a` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/query-params.d.ts` | 545 | `27992f5f567a9ec3d241978be7efdb811b8fdc453b3ce8c8686b5fbef498939c` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/test-helpers.d.ts` | 252 | `0613378f8e5ec7b072a832afd8d9970d900eba57f6243ef53039071c5414e833` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/ts-rest-open-api.d.ts` | 2414 | `21f720d56fcdda24e5551e5b8631394a268a860bd4a3a0a321d496f73f9a7bc9` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/types.d.ts` | 2520 | `2011b22ee1432a723aa96fb9b1b8510b610d134289cf64eb274149f7c2cb5eae` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/parsers/utils.d.ts` | 657 | `09cb136db738104295e0c50cdb960758254ef7f483715404cd9349cbd3369156` | Type declaration | Inventoried and checked against the source layout |
| `src/lib/utils.d.ts` | 303 | `bf9e571f8be6c7278757bf7ffc8a4fd7914e44abc37b0a5de42f216ed2ffecc1` | Type declaration | Inventoried and checked against the source layout |

## Replay and scope verification

1. With the exact version packuments, fetch only each declared, expected HTTPS npm tarball without authentication headers. Check SHA-512 SRI and legacy SHA-1 against npm, SHA-512 against the exact committed lock entry, and SHA-256 against E06–E07. Verify the ECDSA signature over `name@version:dist.integrity` with the indicated key in E04. Inspect members before any extraction.
2. Use the controlled scripts E19a–E19b or another static verifier. Replay signature, member, notice and source comparisons against the bare Git objects in E27. Their exact source identities are the two Sapporta tags at `9a761adc82077f6af26eeedf6f2f1b5f2afc50b6` and official `v4` at `dbc4c0fa5e3717fda97613274d165a8ae6277836`. The scripts are reviewer-authored analysis tools held in controlled storage. Treat the fetched packages and bare repositories as data.
3. Read the lockfiles as Git blobs at `c4ba7a254ceb156059b036c45a82b4ff7d81b89a`. The root lockfile SHA-256 is `0f877bc3127f2442b6e7fc249089bbc41fd702b1d9f669e19139b4eced6bd1e6` and the standalone pilot lockfile SHA-256 is `1f68f81cc40fa2e56b1452afaed637e9b669bfc3957d9fa20e10545e7f600128`. Typical Windows checkout hashes differ due to CRLF conversion. Git object IDs are `8cf313db9028c98a8f2565b74b1a46009c5add6f` (root lock) and `967d318df5869422e898cd26e1c6c56b29689471` (standalone lock). The unchanged OpenAPI blob is `46e3e3fe13fe33b75549c122aaed6a592d746d70`.
4. Regenerate the local source SBOMs from the committed lockfiles using E22d and match them against the pinned advisory archive E23a. Use `pnpm install --frozen-lockfile --ignore-scripts --offline` with the established store for the deterministic tests. The exact reviewed GitHub Actions evidence is attached to the draft PR via its Checks view.
5. Standard npm audits remain blocked by the owner’s data disclosure policy. The offline evidence is an alternative dependency-vulnerability assessment and must receive independent review. Actual release image scans still require candidate-bound OCI evidence for both target digests.

## Assignment acceptance

| Criterion | Disposition | Evidence |
| --- | --- | --- |
| ENG3A-AC01 | Passed | PR #103 merge matches the baseline (E01) |
| ENG3A-AC02 | Passed | Main fetched and baseline matched (E05) |
| ENG3A-AC03 | Passed | ENG-003 open and ENG-003A prioritized (E01) |
| ENG3A-AC04 | Passed | DEC-009 requires independent exact-package acceptance |
| ENG3A-AC05 | Passed | Both pinned versions verified (E02–E07) |
| ENG3A-AC06 | Passed | Installed workspace and production paths (E21) |
| ENG3A-AC07 | Passed | Exact npm metadata retained (E02–E03) |
| ENG3A-AC08 | Passed | Exact npm publisher investigated (E02–E03, E11) |
| ENG3A-AC09 | Passed | Public account linkage assessed. Private authorization controls remain unavailable |
| ENG3A-AC10 | Passed | Registry and repository identity cross-checked (E02–E03, E10, E12, E15) |
| ENG3A-AC11 | Passed | Both exact artifacts obtained (E06–E07) |
| ENG3A-AC12 | Passed | Both archive digests and registry signatures verified (E04, E06–E07, E19) |
| ENG3A-AC13 | Passed | Both tarball SHA-512 values match the committed lockfile |
| ENG3A-AC14 | Passed | All 45 members inventoried (E17–E18) |
| ENG3A-AC15 | Passed | Published manifests and packaging pipeline inspected statically |
| ENG3A-AC16 | Passed | Both exact runtime distributions examined statically (E17–E19) |
| ENG3A-AC17 | Passed | Both gitHead values corroborated by exact tags (E12, E15, E27) |
| ENG3A-AC18 | Blocked | Partial correspondence. Exact publication mechanism and artifact build remain unverified |
| ENG3A-AC19 | Blocked | No attestations furnished by npm and no equivalent signed build located (E08–E09, E16) |
| ENG3A-AC20 | Passed | Exact shared official v4 revision verified (E27) |
| ENG3A-AC21 | Passed | Scope, source/build behavior, peer and dependency changes reviewed |
| ENG3A-AC22 | Failed | Both exact tarballs omit the MIT copyright and permission notices |
| ENG3A-AC23 | Passed | Workspace and standalone lockfiles analyzed and inventoried locally (E21–E22) |
| ENG3A-AC24 | Blocked | Owner disallowed full graph disclosure. Exact-package OSV and offline local assessment completed (E20, E22–E23) |
| ENG3A-AC25 | Passed | Runtime, build and CI exposure assessed. Final image assessments remain blocked (E21, E24, E26) |
| ENG3A-AC26 | Passed | Maintenance, incident handling and ownership gaps recorded (E10–E16) |
| ENG3A-AC27 | Passed | Contract, API and worker regression verified (E25) |
| ENG3A-AC28 | Passed | OpenAPI generation, 103 request-array bounds and grant inference passed (E25) |
| ENG3A-AC29 | Passed | Official exit strategy and alternatives documented |
| ENG3A-AC30 | Pending independent review | Both package recommendations recorded as D |
| ENG3A-AC31 | Passed | Residual risks and reviewer actions recorded |
| ENG3A-AC32 | Passed | This index identifies the retained evidence and its limits |
| ENG3A-AC33 | Passed | Documentation-only diff |
| ENG3A-AC34 | Pending independent review | Confirm exact-head workflow and conclusions in the draft PR Checks view |
| ENG3A-AC35 | Pending independent review | Draft state and remote head are verified in the delivery handoff |
| ENG3A-AC36 | Pending independent review | DEC-009 open, no waiver |
| ENG3A-AC37 | Passed | No AWS deployment |
| ENG3A-AC38 | Passed | No real secrets accessed |
| ENG3A-AC39 | Passed | No live provider operations |
| ENG3A-AC40 | Passed | ENG-003 remains open |
