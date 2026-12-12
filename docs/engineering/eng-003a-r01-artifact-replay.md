# ENG-003A-R01 — Reviewer replay

Use the controlled packet when registry retrieval is unavailable in your review environment. Ask the release owner for authorized read access using collection `20261212-021937` and the digests in the [evidence index](eng-003a-evidence-index.md#r01-replay-and-remaining-evidence). Confirm the outer ZIP digest before unpacking the packet. Verify `manifest.json` against its indexed digest and rehash each listed packet member. The packet excludes both AgentContext lockfiles and all private dependency inventories.

Use Node 22 and Git. The archive verifier uses only Node built-ins. The source verifier uses TypeScript 5.9.3 from the established AgentContext offline install. Review both verifier scripts before use. They read the public artifacts and bare Git objects as data.

## Replay from the packet

Run from the packet after hash validation. Use an authorized AgentContext checkout with the original reviewed commit fetched, and a separate empty destination for the bare public source.

~~~powershell
node replay.cjs . <authorized-AgentContext-checkout>
git clone --bare provenance/sapporta-and-upstream.bundle <public-source.git>
node correspondence.cjs . <public-source.git> <trusted-typescript.js>
~~~

The first command uses `git show` from the approved checkout to inspect the pinned resolutions locally. Omitting the checkout argument leaves lockfile correspondence unverified. Compare your output with `reports/archive-replay.json` and `reports/source-correspondence.json`. The second verifier's output compares static source bodies and member identities. The reproduced digests remain empty until there is separately authorized build evidence.

## Retrieve the public inputs independently

If anonymous registry and GitHub access are allowed, recreate a clean staging directory with `registry`, `artifacts` and `licensing` subdirectories and save the following public objects under the listed names. Match their digests to the indexed records. Downloaded archive members are never imported or executed.

| Relative file | Public source |
| --- | --- |
| `registry/rest-core-version.json` | [Exact core registry JSON](https://registry.npmjs.org/@sapporta%2Frest-core/3.52.2) |
| `registry/rest-open-api-version.json` | [Exact OpenAPI registry JSON](https://registry.npmjs.org/@sapporta%2Frest-open-api/3.52.2) |
| `registry/npm-keys.json` | [npm registry signing keys](https://registry.npmjs.org/-/npm/v1/keys) |
| `artifacts/rest-core-3.52.2.tgz` | [Exact core archive](https://registry.npmjs.org/@sapporta/rest-core/-/rest-core-3.52.2.tgz) |
| `artifacts/rest-open-api-3.52.2.tgz` | [Exact OpenAPI archive](https://registry.npmjs.org/@sapporta/rest-open-api/-/rest-open-api-3.52.2.tgz) |
| `licensing/upstream-LICENCE` | [Pinned upstream notice bytes](https://raw.githubusercontent.com/ts-rest/ts-rest/dbc4c0fa5e3717fda97613274d165a8ae6277836/LICENCE) |
| `licensing/fork-LICENCE` | [Pinned fork notice bytes](https://raw.githubusercontent.com/jasim/sapporta-rest/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6/LICENCE) |

Use anonymous HTTPS GETs and retain the response bytes. For the source check, fetch the two exact version tags into an isolated bare Git repository and confirm that both peel to `9a761adc82077f6af26eeedf6f2f1b5f2afc50b6`. If the public registry key set has rotated, record the current replay result separately from comparison using the retained historical key bytes. Never accept the key ID alone as signature verification. [Pinned fork commit](https://github.com/jasim/sapporta-rest/commit/9a761adc82077f6af26eeedf6f2f1b5f2afc50b6) · [Version tags](https://github.com/jasim/sapporta-rest/tags) · [npm signature format](https://docs.npmjs.com/about-registry-signatures/)

The code below mirrors the packet scripts. Save each fence body as the named file, in UTF-8 with LF line endings and a final newline. The evidence index provides the exact script digests. This appendix contains the replay tools in reviewable Markdown and does not add a runnable repository entry point.

## `replay.cjs`

~~~javascript
// Read-only verifier for the two exact ENG-003A-R01 tarballs. Node >=22; no npm dependencies.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, createPublicKey, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const commit = '9a761adc82077f6af26eeedf6f2f1b5f2afc50b6';
const lockCommit = '475df79251b405f5e9645b483b064ce95bd4701c';
const noticeHash = 'ca6b6bf9cffce1f45eba9c6f6b0905f4e8d0f0511e09d5cdac748d638112f892';
const keyId = 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U';
const packages = [
  ['rest-core', 'core', 'a4bda225dec9bdaaf6c14a7069b573c62b490fe47635c7d8a0d5367e4a8700cb'],
  ['rest-open-api', 'open-api', '0f1f9f7593b9c15741259f5ac62ed2741f91fcad7d0fc3d5820b4d9bca299a34'],
];
const digest = (bytes, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(bytes).digest(encoding);
const read = (root, file) => fs.readFileSync(path.join(root, file));
const json = (root, file) => JSON.parse(read(root, file).toString('utf8').replace(/^\uFEFF/, ''));

function inspectArchive(archive) {
  assert(archive.length < 262144, 'Unexpected compressed archive size');
  const tar = gunzipSync(archive, { maxOutputLength: 1048576 });
  const files = new Map();
  const lowerNames = new Set();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      assert(tar.length - offset >= 1024 && tar.subarray(offset).every(byte => byte === 0),
        'Invalid tar terminator');
      return files;
    }
    const field = (at, length) => header.subarray(at, at + length).toString('ascii').split('\0')[0];
    const name = field(0, 100);
    assert(field(257, 6) === 'ustar' && !field(345, 155), 'Unexpected archive format or path prefix');
    assert(['0', ''].includes(field(156, 1)) && !field(157, 100), 'Non-regular member or link');
    assert(/^package\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(name) &&
      name.split('/').every(x => x !== '.' && x !== '..'), 'Unsafe archive path');
    assert(!lowerNames.has(name.toLowerCase()), 'Duplicate archive path');
    lowerNames.add(name.toLowerCase());
    const size = field(124, 12).trim();
    const mode = field(100, 8).trim();
    const checksum = field(148, 8).trim();
    assert([size, mode, checksum].every(x => /^[0-7]+$/.test(x)), 'Invalid octal header field');
    assert.equal(parseInt(checksum, 8),
      header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0),
      'Incorrect tar header checksum');
    const length = parseInt(size, 8);
    const next = offset + 512 + Math.ceil(length / 512) * 512;
    assert(length < 262144 && next <= tar.length && !(parseInt(mode, 8) & 0o7111), 'Unsafe mode or size');
    files.set(name.slice('package/'.length), tar.subarray(offset + 512, offset + 512 + length));
    offset = next;
  }
  throw new Error('Tar terminator missing');
}

function verifyPacket(root, repo) {
  const keys = json(root, 'registry/npm-keys.json').keys;
  const upstreamLicense = read(root, 'licensing/upstream-LICENCE');
  assert.equal(digest(upstreamLicense), noticeHash, 'Upstream notice digest changed');
  assert(upstreamLicense.equals(read(root, 'licensing/fork-LICENCE')), 'License inputs differ');
  const noticeText = upstreamLicense.toString('utf8').replace(/\r\n/g, '\n').trim();
  const paragraphs = noticeText.split(/\n\s*\n/);
  const flatten = (text) => text.replace(/\s+/g, ' ').trim();
  const copyright = paragraphs.find(part => /^copyright\b/i.test(part));
  const permission = paragraphs.find(part => /^permission is hereby granted\b/i.test(part));
  const condition = paragraphs.find(part => /^the above copyright notice\b/i.test(part));
  const disclaimer = paragraphs.find(part => /^the software is provided\b/i.test(part));
  assert(copyright && permission && condition && disclaimer, 'Unexpected authoritative notice layout');
  const lock = repo ? execFileSync('git', ['-C', path.resolve(repo), 'show',
    lockCommit + ':pnpm-lock.yaml'], { encoding: 'utf8' }) : undefined;
  return packages.map(([slug, directory, expectedHash]) => {
    const name = '@sapporta/' + slug;
    const identity = name + '@3.52.2';
    const metadata = json(root, 'registry/' + slug + '-version.json');
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, '3.52.2');
    assert.equal(metadata.gitHead, commit);
    assert.equal(metadata.repository.url, 'git+https://github.com/jasim/sapporta-rest.git');
    assert.equal(metadata.repository.directory, 'libs/ts-rest/' + directory);
    assert.equal(metadata.dist.tarball, 'https://registry.npmjs.org/' + name + '/-/' + slug + '-3.52.2.tgz');
    const archive = read(root, 'artifacts/' + slug + '-3.52.2.tgz');
    assert.equal(digest(archive), expectedHash, 'Archive SHA-256 mismatch');
    const sri = 'sha512-' + digest(archive, 'sha512', 'base64');
    assert.equal(sri, metadata.dist.integrity, 'Registry SRI mismatch');
    const legacySha1 = digest(archive, 'sha1');
    if (metadata.dist.shasum) assert.equal(legacySha1, metadata.dist.shasum, 'Registry SHA-1 mismatch');
    const lockHeader = "  '" + identity + "':";
    if (lock) {
      const lines = lock.split(/\r?\n/);
      const index = lines.indexOf(lockHeader);
      assert(index >= 0 && index === lines.lastIndexOf(lockHeader), 'Missing or ambiguous lock resolution');
      assert.equal(lines[index + 1], '    resolution: {integrity: ' + sri + '}', 'Lockfile SRI mismatch');
    }
    const publishedSignature = metadata.dist.signatures.find(entry => entry.keyid === keyId);
    const key = keys.find(entry => entry.keyid === keyId);
    assert(publishedSignature && key, 'Expected registry key or signature missing');
    assert.equal(key.keytype, 'ecdsa-sha2-nistp256');
    assert.equal(key.scheme, 'ecdsa-sha2-nistp256');
    assert(!key.expires || Date.parse(key.expires) > Date.now(), 'Registry key expired at replay');
    const der = Buffer.from(key.key, 'base64');
    const publicKey = createPublicKey({ key: der, type: 'spki', format: 'der' });
    assert.equal(publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
    const signedMessage = identity + ':' + sri;
    assert(verify('sha256', Buffer.from(signedMessage), publicKey,
      Buffer.from(publishedSignature.sig, 'base64')), 'Invalid npm registry signature');

    const files = inspectArchive(archive);
    assert.equal(files.size, metadata.dist.fileCount, 'Archive member count differs');
    assert.equal([...files.values()].reduce((total, file) => total + file.length, 0),
      metadata.dist.unpackedSize, 'Expanded archive size differs');
    const manifest = JSON.parse(files.get('package.json').toString('utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, '3.52.2');
    const needles = { copyright, permission, condition, disclaimer, fullNotice: noticeText };
    const matchingMembers = Object.fromEntries(Object.entries(needles).map(([part, text]) => [
      part, [...files].filter(([, bytes]) => flatten(bytes.toString('utf8')).includes(flatten(text)))
        .map(([member]) => member),
    ]));
    const attributionCandidates = [...files].flatMap(([member, bytes]) =>
      bytes.toString('utf8').split('\n').flatMap((line, index) =>
        /\b(?:copyright|permission is hereby granted|copies or substantial portions|oliver butler|licen[cs]e|attribution)\b/i.test(line)
          ? [{ member, line: index + 1 }] : []));
    return {
      identity, sha256: expectedHash, sri, legacySha1, gitHead: commit,
      lockCommit: lock ? lockCommit : null, lockSRI: lock ? 'verified' : 'unverified (no repository passed)',
      registrySignature: { verified: true, keyId, keyExpires: key.expires, spkiSha256: digest(der), signedMessage },
      manifest, matchingMembers, attributionCandidates,
      licenseOrNoticeNames: [...files.keys()].filter(name => /(?:licen[cs]e|notice|copying)/i.test(name)),
      members: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([member, bytes]) =>
        ({ member, bytes: bytes.length, sha256: digest(bytes) })),
    };
  });
}

if (require.main === module) {
  const [packet, agentContextCheckout] = process.argv.slice(2);
  assert(packet, 'Usage: node replay.cjs <packet-dir> [AgentContext-checkout]');
  console.log(JSON.stringify(verifyPacket(packet, agentContextCheckout), null, 2));
}
module.exports = { digest, inspectArchive, packages, verifyPacket };
~~~

## `correspondence.cjs`

~~~javascript
// Static comparison using trusted TypeScript from the existing AgentContext install.
// Reads Git blobs and tar members as data. No package import, fork configuration, or build execution.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { digest, inspectArchive, packages, verifyPacket } = require('./replay.cjs');

const [packet, sourceGitDir, trustedTypeScript] = process.argv.slice(2);
assert(packet && sourceGitDir && trustedTypeScript,
  'Usage: node correspondence.cjs <packet> <bare-source.git> <trusted-typescript.js>');
const ts = require(path.resolve(trustedTypeScript));
assert.equal(ts.version, '5.9.3');
const verified = verifyPacket(packet);
const git = (args, binary = false) => execFileSync('git', ['--git-dir', sourceGitDir, ...args],
  binary ? {} : { encoding: 'utf8' });
const rev = '9a761adc82077f6af26eeedf6f2f1b5f2afc50b6';
const blob = (file) => git(['show', rev + ':' + file], true);
const normalizeName = (name) => name.replace(/^(syncFunc|asyncFunc)\$\d+$/, '$1');

function tokens(raw) {
  const file = ts.createSourceFile('tokens.js', raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const result = [];
  function visit(node) {
    if (node.kind === ts.SyntaxKind.ExportKeyword || node.kind === ts.SyntaxKind.SemicolonToken ||
        node.kind === ts.SyntaxKind.EndOfFileToken ||
        (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)) return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      children.forEach(visit);
    } else if (node.kind !== ts.SyntaxKind.SyntaxList) {
      const value = ts.isIdentifier(node) ? normalizeName(node.text) :
        ts.isStringLiteral(node) ? node.text : node.getText(file);
      result.push([node.kind, value]);
    }
  }
  visit(file);
  return JSON.stringify(result);
}
function declarations(src, filename, kind) {
  const file = ts.createSourceFile(filename, src, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, 'Parse diagnostics in ' + filename);
  const entries = [];
  const imports = [];
  const exportAssignments = [];
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) entries.push([decl.name.text, decl.getText(file)]);
      }
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) ||
       ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      if (statement.name) entries.push([statement.name.text, statement.getText(file)]);
    } else if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier) imports.push(statement.moduleSpecifier.text);
    } else if (ts.isExpressionStatement(statement) || ts.isExportAssignment(statement)) {
      exportAssignments.push(statement.getText(file));
    }
  }
  return { entries, imports, exportAssignments };
}

const toList = (gitDir) => git(['ls-tree', '-rz', '--name-only', rev, '--', gitDir]).split('\0').filter(Boolean);
const outputs = [];
for (const [idx,[slug,directory]] of packages.entries()) {
  const dir = 'libs/ts-rest/' + directory;
  const tag = 'refs/tags/@sapporta/' + slug + '@3.52.2';
  assert.equal(git(['rev-parse', tag + '^{commit}']).trim(), rev);
  const files = inspectArchive(fs.readFileSync(path.join(packet,'artifacts',slug+'-3.52.2.tgz')));
  const ref = new Map();
  for (const source of toList(dir + '/src').filter(f=>f.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(f))) {
    const tsSource = blob(source).toString('utf8');
    const targets = { ES2019: ts.ScriptTarget.ES2019, ES2022: ts.ScriptTarget.ES2022 };
    for (const [label,target] of Object.entries(targets)) {
      const js = ts.transpileModule(tsSource, { fileName: source, compilerOptions: {
        target, module: ts.ModuleKind.ESNext, importHelpers: true, removeComments: true,
      }}).outputText;
      for (const [name,raw] of declarations(js, source, ts.ScriptKind.JS).entries) {
        if (!ref.has(name)) ref.set(name, []);
        ref.get(name).push({ source, label, token: tokens(raw) });
      }
    }
  }
  const comparisons = {};
  for (const [member,bytes] of files) {
    const publishedSha256 = digest(bytes);
    const result = { member, publishedSha256, reproducedSha256: null };
    if (member === 'README.md' || member === 'CHANGELOG.md') {
      const src = member === 'README.md' ? member : dir + '/' + member;
      Object.assign(result, { source: src, sourceSha256: digest(blob(src)), exactSourceBlob: bytes.equals(blob(src)) });
    } else if (member === 'package.json') {
      const src = JSON.parse(blob(dir+'/package.json'));
      const pub = verified[idx].manifest;
      const differences = [...new Set([...Object.keys(src),...Object.keys(pub)])].filter(k=>
        JSON.stringify(src[k]) !== JSON.stringify(pub[k]));
      Object.assign(result, { source: dir+'/package.json', differences: differences.map(key=>({key,source:src[key]??null,published:pub[key]??null})) });
    } else if (member === 'index.cjs.d.ts') {
      Object.assign(result, { disposition: 'Generated re-export of src/index', imports: declarations(bytes.toString(), member, ts.ScriptKind.TS).imports });
    } else if (member.endsWith('.d.ts')) {
      const src = dir + '/' + member.replace(/\.d\.ts$/, '.ts');
      const actual = declarations(bytes.toString(),member,ts.ScriptKind.TS);
      const source = declarations(blob(src).toString(),src,ts.ScriptKind.TS);
      const namedSource = new Set(source.entries.map(([name])=>name));
      const importsSource = new Set(source.imports);
      Object.assign(result,{ source:src, sourceSha256:digest(blob(src)),
        publishedNames:actual.entries.map(([name])=>name),
        unmatchedNames:actual.entries.filter(([name])=>!namedSource.has(name)).map(([name])=>name),
        publishedModuleSpecifiers:actual.imports,
        unmatchedModuleSpecifiers:actual.imports.filter(x=>!importsSource.has(x)),
        disposition:'Static declaration-to-source inventory. Emitted signature equivalence unverified.' });
    } else if (['index.esm.js','index.cjs.js'].includes(member)) {
      const runtime = declarations(bytes.toString(), member, ts.ScriptKind.JS);
      const entries = runtime.entries.map(([name,raw])=>{
        const knownCjsImport = directory === 'open-api' && name === 'restCore' &&
          /require\(['"]@sapporta\/rest-core['"]\)/.test(raw);
        const possible = ref.get(normalizeName(name)) ?? [];
        const rewritten = raw.replace(/\brestCore\.(isStandardSchema|isAppRouteOtherResponse|isAppRoute)\b/g, '$1');
        const matches = possible.filter(x=>x.token===tokens(raw) || x.token===tokens(rewritten));
        return { name, sourcePaths: [...new Set(possible.map(x=>x.source))],
          parserAlias: name!==normalizeName(name), knownCjsImport,
          staticBodyMatches: matches.map(({source,label})=>({source,compilerTarget:label})),
          statementSha256: digest(Buffer.from(raw)) };
      });
      Object.assign(result,{entries, importedModules:runtime.imports, moduleStatements:runtime.exportAssignments.map(raw=>raw.slice(0,200))});
    } else if (['index.cjs.default.js','index.cjs.mjs'].includes(member)) {
      Object.assign(result,{ disposition:'Compatibility shim. No Git source twin.',
        shimSource:bytes.toString('utf8') });
    } else {
      throw new Error('Unexpected artifact member '+member);
    }
    comparisons[member]=result;
  }
  outputs.push({package:'@sapporta/'+slug+'@3.52.2',rev,tag,tagObject:git(['rev-parse',tag]).trim(),ts:ts.version, comparisons});
}
console.log(JSON.stringify(outputs,null,2));
~~~

## R02 supplemental static replay

R02 verified the retained ZIP and all 36 manifest entries locally. Independent packet access was skipped at the owner's direction. See the [R02 report](eng-003a-r02-independent-replay-and-controlled-reproduction.md) for the replay result and the [R02 index](eng-003a-evidence-index.md#r02-replay-and-controlled-reproduction) for digests. An authorized reviewer can also reconstruct the public inputs using the instructions above.

To replay the supplemental inspection, save the module verifier below as `module-inventory.cjs` and invoke it after the named correspondence replay. It reads only the verified archive bytes, bare Git objects and an explicitly supplied trusted TypeScript parser. Check the exact script digest against the index.

~~~powershell
node module-inventory.cjs <packet-directory> <public-source.git> <trusted-typescript.js>
~~~

The output gives complete top-level statement and export records, module initialization call sites, literal import identities, resolved generated bindings, shims and declaration shapes. In both packages the published entry targets resolve. OpenAPI's extra CommonJS line externalizes core and its three qualified uses are recorded. This is static inspection. The authorized reproduction stopped at Nx native initialization, leaving emitted declaration and complete member equivalence open.

The published member verifier reads the replayed `archive-replay.json` and the verified archive bytes from `<evidence-root>/packet-validation/packet/artifacts`. Use it to rehash every member and inspect tar metadata, without extracting or executing package code.

~~~powershell
node published-members.cjs <evidence-root>
~~~

### `module-inventory.cjs`

~~~javascript
// R02 static review. Treat the archives and Git blobs as data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const [packet, source, trustedTS] = process.argv.slice(2);
const { inspectArchive, digest, packages } = require(path.resolve(packet, 'replay.cjs'));
const ts = require(path.resolve(trustedTS));
assert.equal(ts.version, '5.9.3');
const revision = '9a761adc82077f6af26eeedf6f2f1b5f2afc50b6';
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const parse = (file, bytes, kind) => {
  const ast = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest, true, kind);
  assert.equal(ast.parseDiagnostics.length, 0, file);
  return ast;
};
const blob = file => execFileSync('git', ['--git-dir', source, 'show', revision + ':' + file]);

function exactRequire(e, literal) {
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'require' &&
    e.arguments.length === 1 && ts.isStringLiteral(e.arguments[0]) && e.arguments[0].text === literal;
}

function inspectRuntime(member, bytes) {
  const ast = parse(member, bytes, ts.ScriptKind.JS);
  const names = new Set();
  const imports = [];
  const exports = [];
  const initializerCalls = [];
  const qualifiedCoreMembers = new Set();
  let reservedCoreDeclarations = 0;
  const orders = [];
  for (const stmt of ast.statements) {
    const raw = stmt.getText(ast);
    const entry = { line: ast.getLineAndCharacterOfPosition(stmt.getStart(ast)).line + 1,
      kind: ts.SyntaxKind[stmt.kind], sha256: digest(Buffer.from(raw)), text: raw, category: 'unclassified' };
    if (ts.isVariableStatement(stmt)) {
      entry.category = 'variable binding';
      for (const declaration of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) entry.category = 'unclassified variable binding';
        else names.add(declaration.name.text);
        if (declaration.initializer) {
          const visit = node => {
            if (ts.isFunctionLike(node)) return;
            if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
              initializerCalls.push({ binding: declaration.name.getText(ast), kind: ts.SyntaxKind[node.kind], text: node.getText(ast) });
            }
            ts.forEachChild(node, visit);
          };
          visit(declaration.initializer);
          if (exactRequire(declaration.initializer, '@sapporta/rest-core')) {
            imports.push({ from: '@sapporta/rest-core', names: [declaration.name.getText(ast)] });
          }
        }
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      entry.category = 'named function or class';
      names.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) &&
               !stmt.importClause?.name && stmt.importClause?.namedBindings &&
               ts.isNamedImports(stmt.importClause.namedBindings)) {
      entry.category = 'ESM named import';
      imports.push({ from: stmt.moduleSpecifier.text,
        names: stmt.importClause.namedBindings.elements.map(e => (e.propertyName ?? e.name).text) });
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      const clause = stmt.exportClause;
      const from = stmt.moduleSpecifier?.text ?? null;
      if (!clause && from) {
        entry.category = 'shim star re-export';
        exports.push({ name: '*', binding: '*', from });
      } else if (clause && ts.isNamedExports(clause)) {
        entry.category = from ? 'shim named re-export' : 'ESM local export';
        for (const e of clause.elements) exports.push({ name: e.name.text, binding: (e.propertyName ?? e.name).text, from });
      }
    } else if (ts.isExpressionStatement(stmt)) {
      const e = stmt.expression;
      if (ts.isStringLiteral(e) && e.text === 'use strict') entry.category = 'strict mode directive';
      else if (raw.replace(/\s/g, '') === "Object.defineProperty(exports,'__esModule',{value:true});")
        entry.category = 'CJS export marker';
      else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
               ts.isPropertyAccessExpression(e.left) && e.left.expression.getText(ast) === 'exports') {
        if (ts.isIdentifier(e.right)) {
          entry.category = 'CJS local export';
          exports.push({ name: e.left.name.text, binding: e.right.text, from: null });
        } else if (e.left.name.text === '_default' && ts.isPropertyAccessExpression(e.right) &&
                   e.right.name.text === 'default' && exactRequire(e.right.expression, './index.cjs.js')) {
          entry.category = 'CJS default bridge';
          exports.push({ name: '_default', binding: 'default', from: './index.cjs.js' });
        }
      }
    }
    orders.push(entry);
  }
  const visit = node => {
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(ast) === 'restCore') qualifiedCoreMembers.add(node.name.text);
    if (node.name && ts.isIdentifier(node.name) && node.name.text === 'restCore' &&
        (ts.isVariableDeclaration(node) || ts.isParameter(node) ||
         ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isBindingElement(node))) {
      reservedCoreDeclarations++;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const local = exports.filter(e => e.from === null);
  const unresolved = local.filter(e => !names.has(e.binding));
  const parserAliases = [...names].filter(n => /^(syncFunc|asyncFunc)\$\d+$/.test(n)).sort();
  return { sha256: digest(bytes), orders, imports, exports, initializerCalls,
    parserAliases, qualifiedCoreMembers: [...qualifiedCoreMembers].sort(), reservedCoreDeclarations,
    unresolved, unclassified: orders.filter(e => e.category.startsWith('unclassified')) };
}

const typeDeclarations = ast => ast.statements.filter(s => ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s));
function inspectDeclarations(dir, name, bytes) {
  const published = parse(name, bytes, ts.ScriptKind.TS);
  const result = { member: name, sha256: digest(bytes), statements: published.statements.map(node => ({
    kind: ts.SyntaxKind[node.kind], sha256: digest(Buffer.from(node.getText(published))) })) };
  if (!name.startsWith('src/')) return result;
  const file = dir + '/' + name.replace(/\.d\.ts$/, '.ts');
  const input = parse(file, blob(file), ts.ScriptKind.TS);
  const map = new Map(typeDeclarations(input).map(s => [s.name.text, printer.printNode(ts.EmitHint.Unspecified, s, input)]));
  result.source = file;
  result.namedTypeShapes = typeDeclarations(published).map(s => ({ name: s.name.text,
    printMatchesSource: printer.printNode(ts.EmitHint.Unspecified, s, published) === map.get(s.name.text) }));
  return result;
}

function sortedLocalExports(record) {
  return record.exports.filter(x => x.from === null).map(x => x.name + '=' + x.binding).sort();
}

const output = packages.map(([slug, directory]) => {
  const raw = fs.readFileSync(path.join(packet, 'artifacts', slug + '-3.52.2.tgz'));
  const files = inspectArchive(raw);
  const bundles = Object.fromEntries([...files].filter(([f]) => /\.(js|mjs)$/.test(f))
    .map(([f, bytes]) => [f, inspectRuntime(f, bytes)]));
  const declarations = [...files].filter(([f]) => f.endsWith('.d.ts'))
    .map(([f, b]) => inspectDeclarations('libs/ts-rest/' + directory, f, b));
  const manifest = JSON.parse(files.get('package.json').toString());
  const exportTargets = [manifest.main, manifest.module, manifest.exports['./package.json'],
    ...Object.values(manifest.exports['.']), ...(manifest.types ? [manifest.types] : [])];
  const exportsResolve = exportTargets.every(f => typeof f === 'string' && files.has(f.replace(/^\.\//, '')));
  const esm = bundles['index.esm.js'];
  const cjs = bundles['index.cjs.js'];
  return { package: manifest.name, version: manifest.version, sourceCommit: revision,
    archiveSha256: digest(raw), bytes: [...files.values()].reduce((n, b) => n + b.length, 0),
    memberCount: files.size, bundles, declarations, exportTargets, exportsResolve,
    declaredTypesField: manifest.types ?? null, publicExportBindingsMatch:
      JSON.stringify(sortedLocalExports(esm)) === JSON.stringify(sortedLocalExports(cjs)),
    exportCount: sortedLocalExports(esm).length, manifestDependencies: manifest.dependencies ?? {},
    manifestPeers: manifest.peerDependencies ?? {} };
});
console.log(JSON.stringify(output, null, 2));
~~~

### `published-members.cjs`

~~~javascript
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');

const root = process.argv[2];
const report = JSON.parse(fs.readFileSync(path.join(root, 'packet-validation/archive-replay.json'), 'utf8'));
const packet = path.join(root, 'packet-validation/packet/artifacts');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const text = (field) => field.toString('utf8').replace(/\0.*$/s, '');
const integer = (field, optional = false) => {
  const value = text(field).trim();
  if (optional && value === '') return null;
  if (!/^[0-7]+$/.test(value)) throw new Error('Expected octal tar metadata');
  return Number.parseInt(value, 8);
};

function correspondence(member, id) {
  const source = 'libs/ts-rest/' + id;
  if (member === 'README.md') return 'Fork root README.md via Nx asset copy';
  if (member === 'CHANGELOG.md') return source + '/CHANGELOG.md via Nx asset copy';
  if (member === 'package.json') return source + '/package.json plus Nx export/peer generation';
  if (member === 'index.cjs.d.ts') return 'Generated declaration entrypoint forwarding to src/index.d.ts';
  if (member === 'index.cjs.default.js' || member === 'index.cjs.mjs') return 'Generated CommonJS compatibility shim';
  if (member === 'index.esm.js' || member === 'index.cjs.js') return source + '/src via tsc/Rollup; see named and module inventories';
  if (member.endsWith('.d.ts')) return source + '/' + member.replace(/\.d\.ts$/, '.ts') + ' via tsc declarations';
  throw new Error('Unexpected distribution member ' + member);
}

function archive(replayed, id) {
  const compressed = fs.readFileSync(path.join(packet, 'rest-' + id + '-3.52.2.tgz'));
  if (sha256(compressed) !== replayed.sha256) throw new Error('Archive digest differs');
  const raw = gunzipSync(compressed, { maxOutputLength: 1048576 });
  const expected = new Map(replayed.members.map((member) => [member.member, member]));
  const members = [];
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) break;
    const name = text(header.subarray(0, 100));
    const member = name.slice('package/'.length);
    if (!name.startsWith('package/') || !expected.has(member) || text(header.subarray(345, 500)) !== '') {
      throw new Error('Unexpected tar path ' + name);
    }
    const type = header[156];
    if (type !== 48 && type !== 0) throw new Error('Expected regular file');
    const bytes = integer(header.subarray(124, 136));
    const content = raw.subarray(offset + 512, offset + 512 + bytes);
    const publishedSha256 = sha256(content);
    const reference = expected.get(member);
    if (content.length !== bytes || bytes !== reference.bytes || publishedSha256 !== reference.sha256) {
      throw new Error('Member bytes differ: ' + member);
    }
    members.push({
      member, type: 'regular', mode: integer(header.subarray(100, 108)).toString(8).padStart(4, '0'),
      bytes, publishedSha256, uid: integer(header.subarray(108, 116), true), gid: integer(header.subarray(116, 124), true),
      mtime: integer(header.subarray(136, 148), true), archiveOrder: members.length + 1,
      expectedCorrespondence: correspondence(member, id), reproducedSha256: null, exactBytesMatch: null,
    });
    expected.delete(member);
    offset += 512 + Math.ceil(bytes / 512) * 512;
  }
  if (expected.size !== 0 || raw.length - offset < 1024 || raw.subarray(offset).some(Boolean)) {
    throw new Error('Missing members or invalid archive trailer');
  }
  return {
    identity: replayed.identity, publishedSha256: replayed.sha256, gzipHeaderMtime: compressed.readUInt32LE(4),
    result: 'Reproduction failed before target execution; no local output for comparison', members,
  };
}

console.log(JSON.stringify([archive(report[0], 'core'), archive(report[1], 'open-api')], null, 2));
~~~
