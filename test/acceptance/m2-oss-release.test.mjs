import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { artifactName, RELEASE_TARGETS, runOssBuild } from '../../src/release/build.ts';
import { runBuildNpm } from '../../src/release/build-npm.ts';
import { runOssExport } from '../../src/release/export.ts';
import { extractReleaseNotesFromChangelog } from '../../src/release/extract-release-notes.ts';
import { parsePrivateTerms, scanForLeaks } from '../../src/release/leak-scan.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..', '..');

test('OSS-REL-01: runOssExport enforces target rejections, generates verified MANIFEST.sha256, and passes leak scan cleanly', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-export-')));
  try {
    // Rejects relative path
    assert.deepEqual(runOssExport(pkgRoot, 'relative/out'), { ok: false, reason: 'out_invalid' });
    // Rejects path inside pkgRoot
    assert.deepEqual(runOssExport(pkgRoot, join(pkgRoot, 'subdir-out')), { ok: false, reason: 'out_invalid' });
    // Rejects non-empty directory
    const nonEmpty = join(tmp, 'non-empty');
    mkdirSync(nonEmpty);
    writeFileSync(join(nonEmpty, 'keep.txt'), 'hi');
    assert.deepEqual(runOssExport(pkgRoot, nonEmpty), { ok: false, reason: 'out_not_empty' });

    // Clean export succeeds and MANIFEST.sha256 verifies every file
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);
    assert.ok(res.files.length > 30);

    const manifestPath = join(exportDir, 'MANIFEST.sha256');
    assert.equal(existsSync(manifestPath), true);
    const lines = readFileSync(manifestPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, res.files.length);
    for (const line of lines) {
      const [sha, relPath] = line.split('  ');
      assert.ok(sha && sha.length === 64);
      assert.ok(relPath && relPath !== 'MANIFEST.sha256');
      const actualSha = createHash('sha256').update(readFileSync(join(exportDir, relPath))).digest('hex');
      assert.equal(actualSha, sha, `checksum mismatch for ${relPath}`);
    }

    // Exported tree MUST pass leak scan with zero findings!
    const findings = scanForLeaks(exportDir);
    assert.deepEqual(findings, [], `Expected clean export, got: ${JSON.stringify(findings)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-02: scanForLeaks detects all 6 categories, honors private terms, and CLI never echoes matched text', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-leak-scan-')));
  try {
    writeFileSync(join(tmp, 'ok.txt'), 'clean content\n');
    symlinkSync(join(tmp, 'ok.txt'), join(tmp, 'link.txt'));
    mkdirSync(join(tmp, 'papers'));
    writeFileSync(join(tmp, 'papers', 'draft.md'), 'paper');
    writeFileSync(join(tmp, 'archive.zip'), 'not really zip');
    writeFileSync(join(tmp, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 16, 0x41));
    const secretVal = ['sk', 'ant', 'SensitiveLeakToken999'].join('-');
    const privateWord = 'SecretInternalCodenameXYZ';
    writeFileSync(join(tmp, 'leaked.txt'), `token=${secretVal}\nword=${privateWord}\n`);

    const parsedTerms = parsePrivateTerms('# comment\nab\nSecretInternalCodenameXYZ\n');
    assert.deepEqual(parsedTerms, ['secretinternalcodenamexyz']);

    const findings = scanForLeaks(tmp, parsedTerms);
    const pairs = findings.map((f) => `${f.category}:${f.file}`);
    assert.ok(pairs.includes('symlink:link.txt'));
    assert.ok(pairs.includes('forbidden_path:papers'));
    assert.ok(pairs.includes('forbidden_extension:archive.zip'));
    assert.ok(pairs.includes('oversize:big.bin'));
    assert.ok(pairs.includes('secret_marker:leaked.txt'));
    assert.ok(pairs.includes('private_term:leaked.txt'));

    // Verify CLI output never echoes matched secret or private term text
    const termsFile = join(tmp, '..', 'terms-' + Date.now() + '.txt');
    writeFileSync(termsFile, `${privateWord}\n`);
    try {
      const proc = spawnSync(
        process.execPath,
        [join(pkgRoot, 'src', 'release', 'leak-scan.ts'), tmp, '--private-terms', termsFile],
        { encoding: 'utf8' },
      );
      assert.equal(proc.status, 1);
      assert.ok(!proc.stdout.includes(secretVal), 'CLI stdout must NEVER echo secret text');
      assert.ok(!proc.stdout.includes(privateWord), 'CLI stdout must NEVER echo private term');
      assert.ok(!proc.stderr.includes(secretVal));
      assert.ok(proc.stdout.includes('secret_marker\tleaked.txt'));
      assert.ok(proc.stdout.includes('private_term\tleaked.txt'));
    } finally {
      rmSync(termsFile, { force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-03: build metadata, trilingual README integrity, CHANGELOG, and zero RegExp constructors in src/release/', () => {
  assert.deepEqual(RELEASE_TARGETS, [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
    'linux-arm64',
    'windows-x64',
  ]);
  assert.equal(artifactName('darwin-arm64'), 'milestone-flow-0.7.0-darwin-arm64');
  assert.equal(artifactName('windows-x64'), 'milestone-flow-0.7.0-windows-x64.exe');
  assert.deepEqual(runOssBuild(pkgRoot, 'relative/out', ['darwin-arm64']), { ok: false, reason: 'out_invalid' });
  assert.deepEqual(runOssBuild(pkgRoot, join(tmpdir(), 'mf-nonexistent-build-target-check'), ['bad-target']), {
    ok: false,
    reason: 'target_invalid',
  });

  const en = readFileSync(join(pkgRoot, 'README.md'), 'utf8');
  const zhCn = readFileSync(join(pkgRoot, 'README.zh-CN.md'), 'utf8');
  const zhTw = readFileSync(join(pkgRoot, 'README.zh-TW.md'), 'utf8');
  const changelog = readFileSync(join(pkgRoot, 'CHANGELOG.md'), 'utf8');

  assert.notEqual(en, zhCn);
  assert.notEqual(zhCn, zhTw);
  assert.ok(zhCn.includes('安装'));
  assert.ok(zhTw.includes('安裝'));
  for (const doc of [en, zhCn, zhTw]) {
    assert.ok(doc.includes('2.1.340'));
    assert.ok(doc.includes('0.174.0-alpha.17'));
    assert.ok(doc.includes('1.4.10'));
    assert.ok(doc.includes('2.39.0'));
    assert.ok(doc.includes('mf-opencode-matrix-2026-12-26-v2'));
    assert.ok(doc.includes('2.6.7'));
    assert.ok(doc.includes('milestone-flow setup'));
    assert.ok(doc.includes('mf-grokbuild-matrix-2026-12-20-v1'));
    assert.ok(doc.includes('Apache-2.0') || doc.includes('Apache License, Version 2.0'));
  }
  assert.ok(changelog.includes('0.1.0'));

  for (const name of ['export.ts', 'leak-scan.ts', 'build.ts', 'build-npm.ts', 'extract-release-notes.ts']) {
    const src = readFileSync(join(pkgRoot, 'src', 'release', name), 'utf8');
    assert.equal(src.includes('RegExp('), false, `RegExp( forbidden in src/release/${name}`);
  }
});

test('OSS-REL-04: exported package includes matching package-lock.json, aligned CI/README scripts, and zero better-sqlite3 runtime imports in M2 tests', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-parity-')));
  try {
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);

    const pkgJson = JSON.parse(readFileSync(join(exportDir, 'package.json'), 'utf8'));
    const lockPath = join(exportDir, 'package-lock.json');
    assert.equal(existsSync(lockPath), true, 'Exported package MUST include package-lock.json for npm ci');
    const lockJson = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(lockJson.lockfileVersion, 3);
    assert.equal(lockJson.name, pkgJson.name);
    assert.equal(lockJson.version, pkgJson.version);
    assert.deepEqual(lockJson.packages[''].dependencies, pkgJson.dependencies);
    assert.deepEqual(lockJson.packages[''].devDependencies, pkgJson.devDependencies);
    assert.equal(lockJson.packages[''].private, undefined);

    const scripts = new Set(Object.keys(pkgJson.scripts ?? {}));
    const docsAndCi = [
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
      'README.md',
      'README.zh-CN.md',
      'README.zh-TW.md',
    ];
    for (const rel of docsAndCi) {
      const content = readFileSync(join(exportDir, rel), 'utf8');
      for (const m of content.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)) {
        const scriptName = m[1];
        assert.ok(
          scripts.has(scriptName),
          `${rel} invokes "npm run ${scriptName}" which is missing from exported package.json scripts`,
        );
      }
    }

    const importBetterSqliteRe = /^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s+['"]better-sqlite3['"]/m;
    for (const rel of res.files) {
      if (rel.startsWith('test/acceptance/m2-') && rel.endsWith('.test.mjs')) {
        const src = readFileSync(join(exportDir, rel), 'utf8');
        assert.equal(
          importBetterSqliteRe.test(src),
          false,
          `${rel} must use openCompatSqlite instead of direct better-sqlite3 import for Bun compatibility`,
        );
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-05: exported THIRD-PARTY-LICENSES matches exported lockfile closure and bare build script uses --out-tmp', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-licenses-')));
  try {
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);

    const licensesMd = readFileSync(join(exportDir, 'THIRD-PARTY-LICENSES.md'), 'utf8');
    const lockJson = JSON.parse(readFileSync(join(exportDir, 'package-lock.json'), 'utf8'));
    const pkgJson = JSON.parse(readFileSync(join(exportDir, 'package.json'), 'utf8'));

    // Private-only dependencies removed from OSS lockfile MUST NOT be listed as exported packages!
    assert.equal(
      licensesMd.includes('| `better-sqlite3` |'),
      false,
      'Exported THIRD-PARTY-LICENSES.md MUST NOT list better-sqlite3 (not in OSS lockfile)',
    );
    assert.equal(
      licensesMd.includes('| `fastify` |'),
      false,
      'Exported THIRD-PARTY-LICENSES.md MUST NOT list fastify (not in OSS lockfile)',
    );

    // Every pinned package in exported package-lock.json MUST appear in exported THIRD-PARTY-LICENSES.md!
    const expectedPackages = new Set();
    for (const [pkgKey, meta] of Object.entries(lockJson.packages)) {
      if (!pkgKey) continue;
      const name = pkgKey.replace(/^.*node_modules\//, '');
      expectedPackages.add(`| \`${name}\` | \`${meta.version}\` |`);
    }
    for (const rowPrefix of expectedPackages) {
      assert.ok(
        licensesMd.includes(rowPrefix),
        `Exported THIRD-PARTY-LICENSES.md missing lockfile entry: ${rowPrefix}`,
      );
    }

    // Exported package.json bare `npm run build` script MUST pass `--out-tmp` (not fail exit 2 for missing --out)!
    assert.ok(
      typeof pkgJson.scripts?.build === 'string' && pkgJson.scripts.build.includes('--out-tmp'),
      'Exported package.json scripts.build MUST pass --out-tmp so bare `npm run build` succeeds without writing inside repo',
    );
    const cliCheck = spawnSync(
      process.execPath,
      [join(exportDir, 'src', 'release', 'build.ts'), '--out-tmp', '--targets', 'invalid-target-check'],
      { encoding: 'utf8' },
    );
    assert.equal(
      cliCheck.status,
      1,
      `build.ts --out-tmp should accept flag and fail with target_invalid (exit 1), got status=${cliCheck.status} stderr=${cliCheck.stderr}`,
    );
    assert.ok(cliCheck.stderr.includes('target_invalid'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-06: exported Windows CI smoke job actually tests Windows hook refusal and zero writes', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-win-ci-')));
  try {
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);
    const ci = readFileSync(join(exportDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    const winIdx = ci.indexOf('windows-smoke:');
    assert.ok(winIdx >= 0, 'ci.yml must define windows-smoke job');
    const winJob = ci.slice(winIdx);
    assert.ok(winJob.includes('hooks_unsupported_on_windows'), 'windows-smoke must assert hooks_unsupported_on_windows');
    assert.ok(winJob.includes('install') && winJob.includes('claude-code'), 'windows-smoke must invoke hook install');
    assert.ok(winJob.includes('--apply'), 'windows-smoke must test --apply zero-write refusal');
    assert.ok(winJob.includes('m2-core-mcp-tools.test.mjs') && winJob.includes('m2-host-thin-hooks.test.mjs') && winJob.includes('m2-oss-release.test.mjs'), 'windows-smoke must run all 4 Windows-native suites');
    assert.ok(winJob.includes('tools/list') && winJob.includes('mf_status'), 'windows-smoke must verify live stdio MCP handshake');
    const linuxJob = ci.slice(0, winIdx);
    assert.ok(linuxJob.includes('runHardenedContainerCheck'), 'offline-checks must include real Linux Docker hardened smoke');
    assert.ok(
      linuxJob.includes("printf '#!/bin/sh\\\\nexit 0\\\\n'") && linuxJob.includes('/bin/sh /tmp/t.sh'),
      'Linux Docker noexec probe must write a real newline shebang script and verify positive /bin/sh execution',
    );
    assert.equal(linuxJob.includes('#!/bin/sh; echo x'), false, 'vacuous semicolon shebang must not remain in ci.yml');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-07: exported package includes hardened 3-OS release workflow and LF .gitattributes', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-rel-wf-')));
  try {
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);
    assert.equal(res.files.includes('.github/workflows/release.yml'), true);
    assert.equal(res.files.includes('.gitattributes'), true);
    assert.ok(readFileSync(join(exportDir, '.gitattributes'), 'utf8').includes('eol=lf'));

    const relWf = readFileSync(join(exportDir, '.github', 'workflows', 'release.yml'), 'utf8');
    for (const token of [
      'darwin-arm64',
      'darwin-x64',
      'linux-x64',
      'linux-arm64',
      'windows-x64',
      'SHA256SUMS',
      'gh release create',
      'GH_REPO: ${{ github.repository }}',
      '--repo "${GITHUB_REPOSITORY}"',
      '--title "${GITHUB_REF_NAME}"',
      '--draft',
      '--draft=false',
      '--prerelease',
      'MILESTONE_FLOW_CLI_VERSION',
    ]) {
      assert.ok(relWf.includes(token), `release.yml missing ${token}`);
    }

    const exportedChangelog = readFileSync(join(exportDir, 'CHANGELOG.md'), 'utf8');
    assert.ok(
      exportedChangelog.includes('## [0.7.0]') &&
      exportedChangelog.includes('## [0.6.0]') &&
      exportedChangelog.includes('## [0.5.0]') &&
      exportedChangelog.includes('## [0.4.0]') &&
      exportedChangelog.includes('## [0.3.0]') &&
      exportedChangelog.includes('## [0.2.0]') &&
      exportedChangelog.includes('0.1.0') &&
      exportedChangelog.includes('Manual Mode'),
    );
    for (const bound of ['>= 2.1.340', '>= 0.174.0-alpha.17', '>= 1.4.10', '>= 2.39.0']) {
      assert.ok(exportedChangelog.includes(bound), `exported CHANGELOG.md missing exact host lower bound ${bound}`);
    }
    assert.equal(exportedChangelog.includes('qualify-codex'), false, 'exported CHANGELOG.md must not mention unexported daemon endpoints');
    assert.equal(exportedChangelog.includes('7-step offline restore'), false, 'exported CHANGELOG.md must not mention unexported restore flow');
    assert.equal(exportedChangelog.includes('`wsl_distro`'), false, 'exported CHANGELOG.md must not list unsupported plan field wsl_distro');
    assert.ok(exportedChangelog.includes('--wsl-distro'), 'exported CHANGELOG.md should document CLI --wsl-distro flag');
    assert.ok(
      exportedChangelog.includes('when no hook configs are installed'),
      'exported CHANGELOG.md should state exact bare doctor MCP fallback behavior',
    );
    assert.ok(
      exportedChangelog.includes('300s'),
      'exported CHANGELOG.md should document the 300s container check timeout clamp',
    );

    for (const readme of ['README.md', 'README.zh-CN.md', 'README.zh-TW.md']) {
      const doc = readFileSync(join(exportDir, readme), 'utf8');
      assert.equal(doc.includes('not yet been live-verified on a physical Windows host'), false, `${readme} must not keep stale Windows verification contradiction`);
      assert.equal(doc.includes('awaits target-host verification on physical Windows 11'), false, `${readme} must reflect completed Windows 11 WSL2 live verification`);
      assert.equal(doc.includes('尚未在 Windows 真机验证'), false, `${readme} must not keep stale Windows verification contradiction`);
      assert.equal(doc.includes('仍待真机确认'), false, `${readme} must reflect completed Windows 11 WSL2 live verification`);
      assert.equal(doc.includes('尚未在 Windows 實體主機驗證'), false, `${readme} must not keep stale Windows verification contradiction`);
      assert.equal(doc.includes('仍待實機確認'), false, `${readme} must reflect completed Windows 11 WSL2 live verification`);
      assert.ok(doc.includes('300s') || doc.includes('300 秒'), `${readme} should document the 300s container check timeout clamp`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OSS-REL-08: npm package metadata, zero postinstall, ESM build:npm emit, and automatic CHANGELOG release notes extraction', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oss-npm-')));
  try {
    const exportDir = join(tmp, 'exported');
    const res = runOssExport(pkgRoot, exportDir);
    assert.equal(res.ok, true);
    assert.equal(res.files.includes('bin/milestone-flow.mjs'), true);
    assert.equal(res.files.includes('tsconfig.npm.json'), true);
    assert.equal(res.files.includes('src/cli/setup.ts'), true);
    assert.equal(res.files.includes('src/cli/host-detect.ts'), true);
    assert.equal(res.files.includes('src/adapters/workers/cli-worker-adapter.ts'), true);
    assert.equal(res.files.includes('src/adapters/workers/cli-worker-dialects.ts'), true);
    assert.equal(res.files.includes('templates/mcp-configs/opencode-v2.json'), true);
    const ocV2Tpl = JSON.parse(readFileSync(join(exportDir, 'templates', 'mcp-configs', 'opencode-v2.json'), 'utf8'));
    assert.equal(ocV2Tpl.mcp.servers['milestone-flow'].type, 'local');

    const pkgJson = JSON.parse(readFileSync(join(exportDir, 'package.json'), 'utf8'));
    assert.equal(pkgJson.name, 'milestone-flow');
    assert.equal(pkgJson.version, '0.7.0');
    assert.deepEqual(pkgJson.bin, { 'milestone-flow': 'bin/milestone-flow.mjs' });
    assert.ok(Array.isArray(pkgJson.files) && pkgJson.files.includes('bin/') && pkgJson.files.includes('dist/'));
    assert.equal(pkgJson.scripts.postinstall, undefined, 'npm package must have zero postinstall scripts');
    assert.equal(pkgJson.scripts['build:npm'], 'node src/release/build-npm.ts');
    assert.equal(pkgJson.scripts.prepack, 'node src/release/build-npm.ts');

    const binWrapper = readFileSync(join(exportDir, 'bin', 'milestone-flow.mjs'), 'utf8');
    assert.ok(binWrapper.startsWith('#!/usr/bin/env node\n'));
    assert.ok(binWrapper.includes('../dist/cli/main.js'));

    // Release notes extractor pulls exact English section from CHANGELOG.md
    const changelog = readFileSync(join(exportDir, 'CHANGELOG.md'), 'utf8');
    const notes070 = extractReleaseNotesFromChangelog(changelog, 'v0.7.0', 'YasinDan93/milestone-flow');
    assert.equal(notes070.ok, true);
    if (notes070.ok) {
      assert.equal(notes070.version, '0.7.0');
      assert.equal(notes070.previousVersion, '0.6.0');
      assert.ok(notes070.body.includes('## Milestone Flow v0.7.0'));
      assert.ok(notes070.body.includes('npm install -g milestone-flow'));
      assert.ok(notes070.body.includes('milestone-flow-0.7.0-darwin-arm64'));
      assert.ok(notes070.body.includes('compare/v0.6.0...v0.7.0'));
    }
    const missing = extractReleaseNotesFromChangelog(changelog, 'v9.9.9');
    assert.equal(missing.ok, false);

    // Symlink local node_modules into exported dir and verify runBuildNpm emits runnable pure ESM JS
    const localNm = join(pkgRoot, 'node_modules');
    if (existsSync(localNm)) {
      symlinkSync(localNm, join(exportDir, 'node_modules'));
      const buildRes = runBuildNpm(exportDir);
      assert.equal(buildRes.ok, true, JSON.stringify(buildRes));
      if (buildRes.ok) {
        assert.ok(buildRes.jsFiles > 50);
        assert.ok(buildRes.sqlFiles > 0);
        const mainJs = readFileSync(join(exportDir, 'dist', 'cli', 'main.js'), 'utf8');
        assert.equal(mainJs.includes('.ts"'), false, 'emitted JS must rewrite relative .ts imports to .js');
        const runVer = spawnSync(process.execPath, [join(exportDir, 'bin', 'milestone-flow.mjs'), '--version'], {
          encoding: 'utf8',
          timeout: 10000,
        });
        assert.equal(runVer.status, 0, runVer.stderr);
        assert.equal(runVer.stdout.trim().split('\n')[0], 'milestone-flow 0.7.0');
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
