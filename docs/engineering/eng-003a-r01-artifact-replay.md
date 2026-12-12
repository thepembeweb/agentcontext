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
