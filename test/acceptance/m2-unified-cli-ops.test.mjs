import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  approveAndStartPlan,
  ensureAutonomousDeliverySchema,
} from '../../src/application/autonomous-runner-plan.ts';
import { setWorkspaceHostGrant } from '../../src/host/shared/workspace-runtime.ts';
import { detectInstalledHost, knownHostExecutableCandidates, resolveTrustedHostExecutablePath } from '../../src/cli/host-detect.ts';
import { runMilestoneFlowCli } from '../../src/cli/main.ts';
import { createMilestoneFlowStdioMcpServer } from '../../src/mcp/stdio-server.ts';
import { createStandaloneConsoleServer } from '../../src/server/standalone-console.ts';
import { foundationMigration, initializeDatabase } from '../../src/storage/project-store.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function setupCliSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-unified-cli-')));
  const forbiddenRoot = join(root, 'forbidden');
  const fakeHome = join(root, 'home');
  const mfHome = join(root, 'mf-home');
  const claudeDir = join(root, 'claude-cfg');
  const codexHome = join(root, 'codex-home');
  const agyDataDir = join(root, 'agy-data');
  const workspace = join(root, 'workspace');
  const fakeBinDir = join(mfHome, 'bin');
  const fakeBin = join(fakeBinDir, process.platform === 'win32' ? 'milestone-flow.exe' : 'milestone-flow');

  mkdirSync(forbiddenRoot, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agyDataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (process.platform !== 'win32') chmodSync(fakeBin, 0o755);

  const env = {
    HOME: fakeHome,
    MILESTONE_FLOW_HOME: mfHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexHome,
  };

  return {
    root,
    forbiddenRoot,
    fakeHome,
    mfHome,
    claudeDir,
    codexHome,
    agyDataDir,
    workspace,
    fakeBin,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('CLI-01: version/--version exact format, usage errors exit 2, and hook subcommand never fails non-zero', () => {
  const sb = setupCliSandbox();
  try {
    const v1 = runMilestoneFlowCli({ argv: ['version'], env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    const v2 = runMilestoneFlowCli({ argv: ['--version'], env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(v1.exitCode, 0);
    assert.equal(v1.stderr, '');
    assert.equal(v1.stdout, v2.stdout);
    const lines = v1.stdout.trim().split('\n');
    assert.equal(lines[0], 'milestone-flow 0.7.0');
    assert.ok(lines[1].startsWith('claude-code mf-claude-code-matrix-2026-12-10-v2: 2.1.340'));
    assert.ok(lines[2].startsWith('codex mf-codex-cli-matrix-2026-12-10-v2: 0.174.0-alpha.17'));
    assert.ok(lines[3].startsWith('agy mf-agy-matrix-2026-12-10-v2: 1.4.10, 2.39.0'));
    assert.ok(lines[4].startsWith('opencode mf-opencode-matrix-2026-12-26-v2: 1.0.0, 2.6.7'));
    assert.ok(lines[5].startsWith('grokbuild mf-grokbuild-matrix-2026-12-20-v1: 1.0.67'));

    for (const badArgv of [
      [],
      ['unknown-cmd'],
      ['version', '--extra'],
      ['install', '--host', 'claude-code'],
      ['install', '--host', 'codex', '--workspace', sb.workspace, '--agy-data-dir', sb.agyDataDir],
      ['install', '--host', 'opencode', '--workspace', sb.workspace, '--legacy-cursor'],
      ['uninstall', '--host', 'claude-code', '--workspace', sb.workspace, '--legacy-cursor'],
      ['doctor', '--host', 'claude-code'],
      ['trim', '--audit-max-bytes', '100'],
      ['trim', '--agy-state-max-age-days', '0'],
    ]) {
      const res = runMilestoneFlowCli({ argv: badArgv, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
      assert.equal(res.exitCode, 2, `argv=${JSON.stringify(badArgv)}`);
      assert.equal(res.stdout, '');
      assert.ok(res.stderr.startsWith('usage: milestone-flow'));
    }

    // Hook dispatch always exits 0 with empty stderr (AGY outputs "{}")
    for (const host of ['claude-code', 'opencode', 'grokbuild', 'cursor']) {
      const badHook = runMilestoneFlowCli({
        argv: ['hook', host, '--config', '/nonexistent/cfg.json'],
        stdinText: '{}',
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(badHook.exitCode, 0, host);
      assert.equal(badHook.stderr, '', host);
      assert.equal(badHook.stdout, '', host);
    }

    const badAgyHook = runMilestoneFlowCli({
      argv: ['hook', 'agy', '--config', '/nonexistent/cfg.json', '--event', 'PreInvocation'],
      stdinText: '{}',
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(badAgyHook.exitCode, 0);
    assert.equal(badAgyHook.stderr, '');
    assert.equal(badAgyHook.stdout, '{}');
  } finally {
    sb.cleanup();
  }
});

test('CLI-02: install/uninstall dry-run vs --apply, 0600 backups, idempotency, and coexistence with example-plugin across all 3 hosts', () => {
  const sb = setupCliSandbox();
  try {
    const fixedNow = () => Date.UTC(2026, 11, 8, 12, 0, 0);

    // 1. Claude Code with pre-existing user config + example-plugin hook group!
    const claudeSettings = join(sb.claudeDir, 'settings.json');
    const originalClaude = JSON.stringify(
      {
        theme: 'dark',
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: '/opt/example/bin/example-plugin hook claude-code --config /opt/example/config/claude-code-proj-1111.json', timeout: 10 }] },
          ],
        },
      },
      null,
      2,
    ) + '\n';
    writeFileSync(claudeSettings, originalClaude);

    // Dry-run: zero writes!
    const claudeDry = runMilestoneFlowCli({
      argv: ['install', '--host', 'claude-code', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(claudeDry.exitCode, 0);
    const dryBody = JSON.parse(claudeDry.stdout);
    assert.equal(dryBody.applied, false);
    assert.equal(dryBody.hostConfigChange, 'added');
    assert.equal(dryBody.backupPath, null);
    assert.equal(readFileSync(claudeSettings, 'utf8'), originalClaude);
    assert.equal(existsSync(join(sb.mfHome, 'config', 'mcp.json')), false);

    // Apply: creates 0600 backup, writes hook config & mcp.json, merges without disturbing example-plugin!
    const claudeApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'claude-code', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(claudeApply.exitCode, 0);
    const applyBody = JSON.parse(claudeApply.stdout);
    assert.equal(applyBody.applied, true);
    assert.equal(applyBody.hostConfigChange, 'added');
    assert.ok(applyBody.backupPath && applyBody.backupPath.includes('.milestone-flow-backup-20261208T120000Z'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(applyBody.backupPath).mode & 0o777, 0o600);
    }
    const mergedClaude = JSON.parse(readFileSync(claudeSettings, 'utf8'));
    assert.equal(mergedClaude.theme, 'dark');
    assert.equal(mergedClaude.hooks.UserPromptSubmit.length, 2);
    assert.ok(mergedClaude.hooks.UserPromptSubmit[0].hooks[0].command.includes('example-plugin'));
    assert.ok(mergedClaude.hooks.UserPromptSubmit[1].hooks[0].command.includes('milestone-flow'));
    assert.equal(existsSync(applyBody.mcpConfigPath), true);

    // Replay install --apply -> unchanged, no second backup!
    const claudeReplay = runMilestoneFlowCli({
      argv: ['install', '--host', 'claude-code', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(JSON.parse(claudeReplay.stdout).hostConfigChange, 'unchanged');
    assert.equal(JSON.parse(claudeReplay.stdout).backupPath, null);

    // 2. Codex TOML with CRLF (\r\n) and pre-existing example-plugin block!
    const codexToml = join(sb.codexHome, 'config.toml');
    const originalCodex =
      'model = "gpt-5"\r\n' +
      '# >>> example-plugin proj-abcd1234abcd1234 >>>\r\n' +
      '[[hooks.UserPromptSubmit]]\r\n' +
      '# <<< example-plugin proj-abcd1234abcd1234 <<<\r\n';
    writeFileSync(codexToml, originalCodex);

    const codexApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'codex', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '0.174.0-alpha.17', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(codexApply.exitCode, 0);
    const codexBody = JSON.parse(codexApply.stdout);
    assert.equal(codexBody.hostConfigChange, 'added');
    assert.ok(codexBody.notes.includes('codex_trust_required'));
    const afterCodex = readFileSync(codexToml, 'utf8');
    assert.ok(afterCodex.startsWith(originalCodex), 'must preserve CRLF and example-plugin block byte-for-byte');
    assert.ok(afterCodex.includes('# >>> milestone-flow mf-'));

    // Uninstall Codex restores EXACT original bytes (including CRLF & example-plugin block!)
    const codexUn = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'codex', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(codexUn.exitCode, 0);
    const codexUnBody = JSON.parse(codexUn.stdout);
    assert.equal(codexUnBody.hostConfigChange, 'removed');
    assert.ok(codexUnBody.backupPath.endsWith('-2'), 'same-timestamp backup must get -2 suffix');
    assert.equal(readFileSync(codexToml, 'utf8'), originalCodex);

    // Inline `hooks = {}` conflict rejected without modifying file!
    writeFileSync(codexToml, 'hooks = {}\n');
    const codexConflict = runMilestoneFlowCli({
      argv: ['install', '--host', 'codex', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '0.174.0-alpha.17', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(codexConflict.exitCode, 2);
    assert.equal(JSON.parse(codexConflict.stdout).error, 'host_config_conflict');
    assert.equal(readFileSync(codexToml, 'utf8'), 'hooks = {}\n');

    // 3. AGY with pre-existing example-plugin group in .agents/hooks.json!
    const agyHooksPath = join(sb.workspace, '.agents', 'hooks.json');
    mkdirSync(join(sb.workspace, '.agents'), { recursive: true });
    const originalAgy = JSON.stringify({ 'example-plugin': { PreInvocation: [{ type: 'command', command: 'example-bin', timeout: 20 }] } }, null, 2) + '\n';
    writeFileSync(agyHooksPath, originalAgy);

    // Non-existent agyDataDir rolls back hook config with hook_config_rejected & leaves hooks.json untouched!
    const agyBadDir = runMilestoneFlowCli({
      argv: ['install', '--host', 'agy', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.4.10', '--agy-data-dir', join(sb.root, 'missing-agy-dir'), '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(agyBadDir.exitCode, 2);
    assert.equal(JSON.parse(agyBadDir.stdout).error, 'hook_config_rejected');
    assert.equal(readFileSync(agyHooksPath, 'utf8'), originalAgy);

    // Valid AGY install --apply coexists with example-plugin group!
    const agyApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'agy', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.4.10', '--agy-data-dir', sb.agyDataDir, '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(agyApply.exitCode, 0);
    const mergedAgy = JSON.parse(readFileSync(agyHooksPath, 'utf8'));
    assert.ok(mergedAgy['example-plugin']);
    assert.ok(mergedAgy['milestone-flow']);
    assert.equal(mergedAgy['milestone-flow'].PreInvocation.length, 1);
    assert.equal(mergedAgy['milestone-flow'].Stop.length, 1);

    // Principal conflict in mcp.json rejected
    const principalConflict = runMilestoneFlowCli({
      argv: ['install', '--host', 'agy', '--workspace', sb.workspace, '--principal', 'different:user', '--host-version', '1.4.10', '--agy-data-dir', sb.agyDataDir, '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(principalConflict.exitCode, 2);
    assert.equal(JSON.parse(principalConflict.stdout).error, 'principal_conflict');

    // Doctor passes (both claude-code and agy installed, blank workspace is read-only & valid!)
    const docOk = runMilestoneFlowCli({
      argv: ['doctor'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(docOk.exitCode, 0);
    const docBody = JSON.parse(docOk.stdout);
    assert.equal(docBody.ok, true);
    assert.equal(docBody.entries.length, 2);
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false, 'doctor must never create workspace files');

    // Uninstall Claude & AGY: removes ONLY milestone-flow entries, keeps example-plugin & mcp.json!
    const unClaude = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'claude-code', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(unClaude.exitCode, 0);
    const afterUnClaude = JSON.parse(readFileSync(claudeSettings, 'utf8'));
    assert.equal(afterUnClaude.hooks.UserPromptSubmit.length, 1);
    assert.ok(afterUnClaude.hooks.UserPromptSubmit[0].hooks[0].command.includes('example-plugin'));

    const unAgy = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'agy', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      now: fixedNow,
    });
    assert.equal(unAgy.exitCode, 0);
    const afterUnAgy = JSON.parse(readFileSync(agyHooksPath, 'utf8'));
    assert.ok(afterUnAgy['example-plugin']);
    assert.equal(afterUnAgy['milestone-flow'], undefined);
    assert.equal(existsSync(join(sb.mfHome, 'config', 'mcp.json')), true, 'uninstall must retain mcp.json');
  } finally {
    sb.cleanup();
  }
});

test('CLI-03: trim rotates oversized regular audit logs, cleans stale AGY state, and skips symlinks', () => {
  const sb = setupCliSandbox();
  try {
    const logsDir = join(sb.mfHome, 'logs');
    const stateDir = join(sb.mfHome, 'state', 'agy-mf-1234');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const bigLog = join(logsDir, 'claude-code-mf-1234.jsonl');
    const smallLog = join(logsDir, 'codex-mf-1234.jsonl');
    const outsideLog = join(sb.root, 'outside.jsonl');
    const linkLog = join(logsDir, 'link-mf-1234.jsonl');
    writeFileSync(bigLog, 'x'.repeat(5000));
    writeFileSync(smallLog, 'y'.repeat(100));
    writeFileSync(outsideLog, 'z'.repeat(6000));
    symlinkSync(outsideLog, linkLog);

    const oldState = join(stateDir, 'agy-conversation-old.json');
    const freshState = join(stateDir, 'agy-conversation-fresh.json');
    writeFileSync(oldState, '{}');
    writeFileSync(freshState, '{}');
    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const oldTimeSec = (nowMs - 40 * 86_400_000) / 1000;
    const freshTimeSec = (nowMs - 2 * 86_400_000) / 1000;
    utimesSync(oldState, oldTimeSec, oldTimeSec);
    utimesSync(freshState, freshTimeSec, freshTimeSec);

    // Dry-run reports candidates without mutating
    const dry = runMilestoneFlowCli({
      argv: ['trim', '--audit-max-bytes', '4096', '--agy-state-max-age-days', '30'],
      env: sb.env,
      now: () => nowMs,
    });
    assert.equal(dry.exitCode, 0);
    const dryObj = JSON.parse(dry.stdout);
    assert.equal(dryObj.applied, false);
    assert.deepEqual(dryObj.rotated, [bigLog]);
    assert.deepEqual(dryObj.removed, [oldState]);
    assert.equal(existsSync(bigLog), true);
    assert.equal(existsSync(oldState), true);

    // --apply mutates ONLY regular eligible targets, never touches symlink or fresh files!
    const app = runMilestoneFlowCli({
      argv: ['trim', '--audit-max-bytes', '4096', '--agy-state-max-age-days', '30', '--apply'],
      env: sb.env,
      now: () => nowMs,
    });
    assert.equal(app.exitCode, 0);
    const appObj = JSON.parse(app.stdout);
    assert.equal(appObj.applied, true);
    assert.equal(existsSync(`${bigLog}.1`), true);
    assert.equal(existsSync(bigLog), false);
    assert.equal(existsSync(smallLog), true);
    assert.equal(existsSync(outsideLog), true);
    assert.equal(existsSync(`${linkLog}.1`), false);
    assert.equal(existsSync(oldState), false);
    assert.equal(existsSync(freshState), true);
  } finally {
    sb.cleanup();
  }
});

test('CLI-STATIC-01: all new src/cli/ and src/mcp/{config,stdio-server,bin} files have zero RegExp constructors', () => {
  const dirs = [join(process.cwd(), 'src', 'cli')];
  const files = [
    join(process.cwd(), 'src', 'mcp', 'config.ts'),
    join(process.cwd(), 'src', 'mcp', 'stdio-server.ts'),
    join(process.cwd(), 'src', 'mcp', 'bin.ts'),
  ];
  for (const d of dirs) {
    for (const name of readdirSync(d)) {
      if (name.endsWith('.ts')) files.push(join(d, name));
    }
  }
  assert.ok(files.length >= 10);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.equal(src.includes('RegExp('), false, `RegExp( forbidden in ${f}`);
  }
});

test('CLI-04: hook install, MCP install, and uninstall share install.lock and re-read/merge mcp.json safely under contention', async () => {
  const sb = setupCliSandbox();
  try {
    const wsA = join(sb.root, 'ws-a');
    const wsB = join(sb.root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const configDir = join(sb.mfHome, 'config');
    const lockPath = join(configDir, 'install.lock');
    const mcpPath = join(configDir, 'mcp.json');
    const claudeSettings = join(sb.claudeDir, 'settings.json');
    const codexToml = join(sb.codexHome, 'config.toml');
    const agyHooks = join(wsB, '.agents', 'hooks.json');
    const foreignLockText = '{"schemaVersion":1,"pid":1,"token":"foreign-holder"}\n';

    // 1. Foreign install.lock MUST block all three hook installs, MCP install, and uninstall --apply without deleting it or mutating files!
    mkdirSync(configDir, { recursive: true });
    writeFileSync(lockPath, foreignLockText, { mode: 0o600 });

    const lockedCommands = [
      ['install', '--host', 'claude-code', '--workspace', wsB, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'codex', '--workspace', wsB, '--principal', 'owner:local', '--host-version', '0.174.0-alpha.17', '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'agy', '--workspace', wsB, '--principal', 'owner:local', '--host-version', '1.4.10', '--agy-data-dir', sb.agyDataDir, '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'mcp', '--workspace', wsA, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      ['uninstall', '--host', 'claude-code', '--workspace', wsB, '--apply'],
    ];
    for (const argv of lockedCommands) {
      const res = runMilestoneFlowCli({
        argv,
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(res.exitCode, 2, `expected lock block for ${argv.join(' ')}`);
      const body = JSON.parse(res.stdout);
      assert.equal(body.error, 'install_in_progress', argv.join(' '));
      assert.equal(body.lockPath, lockPath);
    }
    assert.equal(readFileSync(lockPath, 'utf8'), foreignLockText, 'foreign install.lock MUST remain untouched');
    assert.equal(existsSync(mcpPath), false);
    assert.equal(existsSync(claudeSettings), false);
    assert.equal(existsSync(codexToml), false);
    assert.equal(existsSync(agyHooks), false);

    // Clear foreign lock and verify concurrent MCP install (wsA) + Claude hook install (wsB) never clobber mcp.json!
    rmSync(lockPath, { force: true });

    const mainUrl = pathToFileURL(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'main.ts'),
    ).href;
    const spawnCli = (argv) =>
      new Promise((resolveProc, rejectProc) => {
        const script =
          `import { runMilestoneFlowCli } from ${JSON.stringify(mainUrl)};` +
          `const r = runMilestoneFlowCli({` +
          `  argv: JSON.parse(process.env.MF_TEST_ARGV),` +
          `  env: JSON.parse(process.env.MF_TEST_ENV),` +
          `  forbiddenRoots: [process.env.MF_TEST_FORBIDDEN],` +
          `});` +
          `process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.exitCode;`;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: {
            ...process.env,
            MF_TEST_ARGV: JSON.stringify(argv),
            MF_TEST_ENV: JSON.stringify(sb.env),
            MF_TEST_FORBIDDEN: sb.forbiddenRoot,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', rejectProc);
        child.once('close', (code) => resolveProc({ exitCode: code ?? 1, stdout, stderr }));
      });

    const mcpArgv = ['install', '--host', 'mcp', '--workspace', wsA, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'];
    const hookArgv = ['install', '--host', 'claude-code', '--workspace', wsB, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'];

    const [rMcp, rHook] = await Promise.all([spawnCli(mcpArgv), spawnCli(hookArgv)]);
    for (const [label, r] of [['mcp', rMcp], ['hook', rHook]]) {
      assert.ok(r.exitCode === 0 || r.exitCode === 2, `${label} unexpected exit=${r.exitCode}: ${r.stderr}`);
      if (r.exitCode === 2) {
        assert.equal(JSON.parse(r.stdout).error, 'install_in_progress', `${label} unexpected error: ${r.stdout}`);
      }
    }
    // Retry any loser that cleanly backed off on install_in_progress; both MUST succeed and preserve BOTH workspaces!
    if (rMcp.exitCode !== 0) {
      const retry = await spawnCli(mcpArgv);
      assert.equal(retry.exitCode, 0, retry.stdout || retry.stderr);
    }
    if (rHook.exitCode !== 0) {
      const retry = await spawnCli(hookArgv);
      assert.equal(retry.exitCode, 0, retry.stdout || retry.stderr);
    }

    assert.equal(existsSync(lockPath), false, 'install.lock MUST be released after apply');
    const finalMcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
    const paths = finalMcp.workspaces.map((w) => w.path).sort();
    assert.deepEqual(paths, [wsA, wsB].sort(), 'shared lock + in-lock re-read MUST preserve both workspaces in mcp.json');
    assert.equal(existsSync(claudeSettings), true);
  } finally {
    sb.cleanup();
  }
});

test('CLI-05: deleted workspace in mcp.json blocks new MCP/hook installs with recovery guidance, preserves original files, and valid bindings pass mf_status', async () => {
  const sb = setupCliSandbox();
  try {
    const wsDeleted = join(sb.root, 'ws-deleted');
    const wsValid = join(sb.root, 'ws-valid');
    const wsNew = join(sb.root, 'ws-new');
    mkdirSync(wsDeleted, { recursive: true });
    mkdirSync(wsValid, { recursive: true });
    mkdirSync(wsNew, { recursive: true });

    const mcpPath = join(sb.mfHome, 'config', 'mcp.json');
    const claudeSettings = join(sb.claudeDir, 'settings.json');

    // 1. Install two valid workspaces (wsDeleted + wsValid) -> both succeed and mf_status returns NO_AUTHORIZED_PROJECT (not CONFIG_INVALID).
    const instDel = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsDeleted, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(instDel.exitCode, 0, instDel.stdout || instDel.stderr);

    const instValid = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsValid, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(instValid.exitCode, 0, instValid.stdout || instValid.stderr);

    const callMfStatus = async (workspaceDir) => {
      const server = createMilestoneFlowStdioMcpServer({
        configPath: mcpPath,
        workspace: workspaceDir,
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      const respRaw = await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'mf_status', arguments: {} },
        }),
      );
      const resp = JSON.parse(respRaw);
      const payload = JSON.parse(resp.result.content[0].text);
      return { state: server.state, isError: resp.result.isError, payload };
    };

    const validBefore = await callMfStatus(wsValid);
    assert.equal(validBefore.state, 'ready');
    assert.equal(validBefore.payload.reason_code, 'NO_AUTHORIZED_PROJECT');
    assert.notEqual(validBefore.payload.reason_code, 'CONFIG_INVALID');

    // 2. Delete wsDeleted on disk, then attempt MCP install (dry-run & --apply), re-install of wsValid, and Claude hook install for wsNew.
    //    ALL MUST fail closed with mcp_config_stale_workspace + staleWorkspaces + recovery hint, preserving mcp.json & claude settings untouched!
    rmSync(wsDeleted, { recursive: true, force: true });
    const mcpBeforeBlocked = readFileSync(mcpPath, 'utf8');

    const blockedCommands = [
      ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin],
      ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'mcp', '--workspace', wsValid, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'claude-code', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
    ];
    for (const argv of blockedCommands) {
      const res = runMilestoneFlowCli({
        argv,
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(res.exitCode, 2, `stale workspace must fail install: ${argv.join(' ')}`);
      const body = JSON.parse(res.stdout);
      assert.equal(body.error, 'mcp_config_stale_workspace', argv.join(' '));
      assert.equal(body.mcpConfigPath, mcpPath);
      assert.deepEqual(body.staleWorkspaces, [wsDeleted]);
      assert.ok(typeof body.recovery === 'string' && body.recovery.includes(mcpPath));
      assert.ok(res.stderr.includes(wsDeleted));
      assert.equal(readFileSync(mcpPath, 'utf8'), mcpBeforeBlocked, 'original mcp.json MUST remain untouched');
      assert.equal(existsSync(claudeSettings), false, 'hook install MUST NOT touch host settings on stale mcp.json');
    }

    // Confirm runtime MCP cleanly distinguishes broken config as CONFIG_INVALID while stale entry remains.
    const whileStale = await callMfStatus(wsValid);
    assert.equal(whileStale.state, 'config_invalid');
    assert.equal(whileStale.payload.code, 'PROJECT_UNAVAILABLE');
    assert.equal(whileStale.payload.reason_code, 'CONFIG_INVALID');

    // 3. Follow recovery guidance: remove ONLY the deleted workspace entry from mcp.json (keeping wsValid).
    const parsedMcp = JSON.parse(mcpBeforeBlocked);
    parsedMcp.workspaces = parsedMcp.workspaces.filter((w) => w.path !== wsDeleted);
    writeFileSync(mcpPath, `${JSON.stringify(parsedMcp, null, 2)}\n`, { mode: 0o600 });

    // Re-running install --host mcp --apply for wsNew MUST now succeed, and BOTH wsValid and wsNew return NO_AUTHORIZED_PROJECT (not CONFIG_INVALID)!
    const instNew = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(instNew.exitCode, 0, instNew.stdout || instNew.stderr);
    assert.equal(JSON.parse(instNew.stdout).applied, true);

    const statusValidAfter = await callMfStatus(wsValid);
    assert.equal(statusValidAfter.state, 'ready');
    assert.equal(statusValidAfter.payload.reason_code, 'NO_AUTHORIZED_PROJECT');
    assert.notEqual(statusValidAfter.payload.reason_code, 'CONFIG_INVALID');

    const statusNewAfter = await callMfStatus(wsNew);
    assert.equal(statusNewAfter.state, 'ready');
    assert.equal(statusNewAfter.payload.reason_code, 'NO_AUTHORIZED_PROJECT');
    assert.notEqual(statusNewAfter.payload.reason_code, 'CONFIG_INVALID');

    // 4. Unknown top-level key in mcp.json (runtime config_invalid) MUST ALSO be rejected before writing!
    const badKeyDoc = `${JSON.stringify({ schemaVersion: 1, unexpectedKey: true, workspaces: [{ path: wsValid, authenticatedPrincipal: 'owner:local' }] }, null, 2)}\n`;
    writeFileSync(mcpPath, badKeyDoc, { mode: 0o600 });
    const badKeyRes = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(badKeyRes.exitCode, 2);
    assert.equal(JSON.parse(badKeyRes.stdout).error, 'mcp_config_invalid');
    assert.equal(readFileSync(mcpPath, 'utf8'), badKeyDoc);
  } finally {
    sb.cleanup();
  }
});

test('CLI-06: oversized existing mcp.json (>65536 bytes) is rejected on both dry-run and --apply when re-running an existing workspace binding', async () => {
  const sb = setupCliSandbox();
  try {
    const ws = join(sb.root, 'ws-existing');
    mkdirSync(ws, { recursive: true });
    const mcpPath = join(sb.mfHome, 'config', 'mcp.json');
    const claudeSettings = join(sb.claudeDir, 'settings.json');

    // First install cleanly so ws is registered, then pad mcp.json with trailing spaces beyond 65536 bytes (e.g. 65861 bytes)
    // while keeping valid JSON and existing valid workspace binding.
    const initRes = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', ws, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(initRes.exitCode, 0, initRes.stdout || initRes.stderr);

    const baseText = readFileSync(mcpPath, 'utf8');
    const padCount = 65_861 - Buffer.byteLength(baseText, 'utf8');
    assert.ok(padCount > 0);
    const oversizedText = `${baseText}${' '.repeat(padCount - 1)}\n`;
    assert.equal(Buffer.byteLength(oversizedText, 'utf8'), 65_861);
    writeFileSync(mcpPath, oversizedText, { mode: 0o600 });

    const cases = [
      ['install', '--host', 'mcp', '--workspace', ws, '--principal', 'owner:local', '--bin', sb.fakeBin],
      ['install', '--host', 'mcp', '--workspace', ws, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      ['install', '--host', 'claude-code', '--workspace', ws, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin],
      ['install', '--host', 'claude-code', '--workspace', ws, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
    ];
    for (const argv of cases) {
      const res = runMilestoneFlowCli({
        argv,
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(res.exitCode, 2, `oversized existing mcp.json must fail: ${argv.join(' ')}`);
      const body = JSON.parse(res.stdout);
      assert.equal(body.error, 'mcp_config_full', argv.join(' '));
      assert.equal(readFileSync(mcpPath, 'utf8'), oversizedText, 'oversized mcp.json MUST be preserved byte-for-byte');
      assert.equal(existsSync(claudeSettings), false, 'hook install MUST NOT touch host config on oversized mcp.json');
    }

    // Confirm runtime MCP also rejects the oversized file as CONFIG_INVALID.
    const server = createMilestoneFlowStdioMcpServer({
      configPath: mcpPath,
      workspace: ws,
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(server.state, 'config_invalid');
  } finally {
    sb.cleanup();
  }
});

test('CLI-07: oversized existing mcp.json (>65536 bytes) is rejected across all 4 install paths even when adding a new workspace binding', () => {
  const sb = setupCliSandbox();
  try {
    const wsExisting = join(sb.root, 'ws-existing');
    const wsNew = join(sb.root, 'ws-new');
    mkdirSync(wsExisting, { recursive: true });
    mkdirSync(wsNew, { recursive: true });
    const mcpPath = join(sb.mfHome, 'config', 'mcp.json');
    const claudeSettings = join(sb.claudeDir, 'settings.json');
    const codexConfig = join(sb.codexHome, 'config.toml');
    const agyHooks = join(wsNew, '.agents', 'hooks.json');

    // Seed wsExisting cleanly.
    const initRes = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsExisting, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(initRes.exitCode, 0, initRes.stdout || initRes.stderr);
    const baseText = readFileSync(mcpPath, 'utf8');

    // Both 65537 (exact overflow boundary) and 65861 bytes of whitespace-padded existing mcp.json
    // MUST be refused on dry-run and --apply across MCP, Claude Code, Codex, and AGY when adding wsNew.
    for (const targetBytes of [65_537, 65_861]) {
      const padCount = targetBytes - Buffer.byteLength(baseText, 'utf8');
      assert.ok(padCount > 0);
      const oversizedText = `${baseText}${' '.repeat(padCount - 1)}\n`;
      assert.equal(Buffer.byteLength(oversizedText, 'utf8'), targetBytes);
      writeFileSync(mcpPath, oversizedText, { mode: 0o600 });

      const newBindingCases = [
        ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin],
        ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
        ['install', '--host', 'claude-code', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin],
        ['install', '--host', 'claude-code', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '2.1.340', '--bin', sb.fakeBin, '--apply'],
        ['install', '--host', 'codex', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '0.174.0-alpha.17', '--bin', sb.fakeBin],
        ['install', '--host', 'codex', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '0.174.0-alpha.17', '--bin', sb.fakeBin, '--apply'],
        ['install', '--host', 'agy', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '1.4.10', '--agy-data-dir', sb.agyDataDir, '--bin', sb.fakeBin],
        ['install', '--host', 'agy', '--workspace', wsNew, '--principal', 'owner:local', '--host-version', '1.4.10', '--agy-data-dir', sb.agyDataDir, '--bin', sb.fakeBin, '--apply'],
      ];
      for (const argv of newBindingCases) {
        const res = runMilestoneFlowCli({
          argv,
          env: sb.env,
          forbiddenRoots: [sb.forbiddenRoot],
        });
        assert.equal(res.exitCode, 2, `oversized (${targetBytes}B) existing mcp.json must fail for new binding: ${argv.join(' ')}`);
        const body = JSON.parse(res.stdout);
        assert.equal(body.error, 'mcp_config_full', argv.join(' '));
        assert.equal(readFileSync(mcpPath, 'utf8'), oversizedText, 'oversized mcp.json MUST be preserved byte-for-byte');
        assert.equal(existsSync(claudeSettings), false, 'claude settings must stay untouched');
        assert.equal(existsSync(codexConfig), false, 'codex config must stay untouched');
        assert.equal(existsSync(agyHooks), false, 'agy hooks must stay untouched');
      }
    }

    // At the exact 65536-byte boundary, existing mcp.json is valid and adding wsNew succeeds.
    const exactPad = 65_536 - Buffer.byteLength(baseText, 'utf8');
    assert.ok(exactPad > 0);
    const exactBoundaryText = `${baseText}${' '.repeat(exactPad - 1)}\n`;
    assert.equal(Buffer.byteLength(exactBoundaryText, 'utf8'), 65_536);
    writeFileSync(mcpPath, exactBoundaryText, { mode: 0o600 });

    const dryExact = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(dryExact.exitCode, 0, dryExact.stdout || dryExact.stderr);

    const applyExact = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', wsNew, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(applyExact.exitCode, 0, applyExact.stdout || applyExact.stderr);

    for (const ws of [wsExisting, wsNew]) {
      const server = createMilestoneFlowStdioMcpServer({
        configPath: mcpPath,
        workspace: ws,
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(server.state, 'ready');
    }
  } finally {
    sb.cleanup();
  }
});

test('CLI-08: doctor supports --host mcp --workspace and MCP-only bare doctor cleanly across POSIX and Windows', () => {
  const sb = setupCliSandbox();
  try {
    const otherWs = join(sb.root, 'other-workspace');
    mkdirSync(otherWs, { recursive: true });

    // Before installing anything, bare doctor returns ok:false, entries:[]
    const emptyDoc = runMilestoneFlowCli({
      argv: ['doctor'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(emptyDoc.exitCode, 1);
    assert.deepEqual(JSON.parse(emptyDoc.stdout), { action: 'doctor', ok: false, entries: [] });

    // Install MCP-only (no host hooks)
    const instMcp = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', sb.workspace, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(instMcp.exitCode, 0, instMcp.stderr);

    // 1. Explicit `doctor --host mcp --workspace <bound>` passes with exit 0 & zero writes!
    const docMcp = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'mcp', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(docMcp.exitCode, 0, docMcp.stdout);
    const mcpBody = JSON.parse(docMcp.stdout);
    assert.equal(mcpBody.ok, true);
    assert.equal(mcpBody.entries.length, 1);
    assert.equal(mcpBody.entries[0].host, 'mcp');
    assert.equal(mcpBody.entries[0].configValid, true);
    assert.equal(mcpBody.entries[0].registered, true);
    assert.equal(mcpBody.entries[0].authorization, 'blank');
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false, 'doctor --host mcp must never write workspace files');

    // 2. Bare `doctor` on MCP-only install discovers bound MCP workspaces and exits 0!
    const bareMcp = runMilestoneFlowCli({
      argv: ['doctor'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(bareMcp.exitCode, 0, bareMcp.stdout);
    const bareBody = JSON.parse(bareMcp.stdout);
    assert.equal(bareBody.ok, true);
    assert.equal(bareBody.entries.length, 1);
    assert.equal(bareBody.entries[0].host, 'mcp');

    // 3. Explicit `doctor --host mcp --workspace <unbound>` exits 1 with registered: false
    const unbound = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'mcp', '--workspace', otherWs],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(unbound.exitCode, 1);
    const unboundBody = JSON.parse(unbound.stdout);
    assert.equal(unboundBody.ok, false);
    assert.equal(unboundBody.entries[0].configValid, true);
    assert.equal(unboundBody.entries[0].registered, false);

    // 4. `doctor --workspace <ws>` without `--host` returns usage error showing both clear forms
    const pairErr = runMilestoneFlowCli({
      argv: ['doctor', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(pairErr.exitCode, 2);
    assert.ok(pairErr.stderr.includes('doctor --host <claude-code|codex|agy|opencode|grokbuild|cursor|mcp> --workspace <W>'));

    // 5. Corrupted mcp.json causes both bare doctor and doctor --host mcp to fail closed (exit 1, configValid: false)
    writeFileSync(join(sb.mfHome, 'config', 'mcp.json'), '{bad json\n', { mode: 0o600 });
    const badBare = runMilestoneFlowCli({
      argv: ['doctor'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(badBare.exitCode, 1);
    assert.equal(JSON.parse(badBare.stdout).entries[0].configValid, false);
  } finally {
    sb.cleanup();
  }
});

test('CLI-09: doctor --host mcp and bare doctor leave zero -wal/-shm sidecars in WAL project directories', () => {
  const sb = setupCliSandbox();
  try {
    // Seed a cleanly checkpointed WAL-mode state.sqlite with ONLY state.sqlite on disk (no -wal/-shm)
    const mfDir = join(sb.workspace, '.milestone-flow');
    mkdirSync(mfDir, { recursive: true });
    const dbPath = join(mfDir, 'state.sqlite');
    const db = openCompatSqlite(dbPath, { readonly: false });
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE project_meta(singleton INTEGER PRIMARY KEY, project_id TEXT NOT NULL);
        INSERT INTO project_meta(singleton, project_id) VALUES(1, 'proj-wal-zero-write');
        CREATE TABLE host_workspace_grants(
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          principal TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO host_workspace_grants(singleton, principal, status, updated_at)
        VALUES(1, 'owner:local', 'active', '2026-12-13T00:00:00.000Z');
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
    } finally {
      db.close();
    }
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    assert.deepEqual(readdirSync(mfDir).sort(), ['state.sqlite']);

    const inst = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', sb.workspace, '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(inst.exitCode, 0, inst.stderr);

    // 1. Explicit doctor --host mcp --workspace must return ok + authorization:ok with ZERO new files in .milestone-flow
    const docMcp = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'mcp', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(docMcp.exitCode, 0, docMcp.stdout);
    const mcpOut = JSON.parse(docMcp.stdout);
    assert.equal(mcpOut.ok, true);
    assert.equal(mcpOut.entries[0].authorization, 'ok');
    assert.deepEqual(
      readdirSync(mfDir).sort(),
      ['state.sqlite'],
      'doctor --host mcp must not leave state.sqlite-wal or state.sqlite-shm in the project directory',
    );

    // 2. Bare doctor (MCP fallback) must also leave ZERO sidecar files
    const docBare = runMilestoneFlowCli({
      argv: ['doctor'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(docBare.exitCode, 0, docBare.stdout);
    assert.equal(JSON.parse(docBare.stdout).entries[0].authorization, 'ok');
    assert.deepEqual(
      readdirSync(mfDir).sort(),
      ['state.sqlite'],
      'bare doctor must not leave state.sqlite-wal or state.sqlite-shm in the project directory',
    );
  } finally {
    sb.cleanup();
  }
});

test('CLI-10: OpenCode ESM plugin (live dynamic import) and Grok Build / Cursor (default + --legacy-cursor + Windows) full lifecycle, coexistence, and symlink refusal', async () => {
  const sb = setupCliSandbox();
  try {
    const cliMainTsPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'main.ts');
    const liveRunnerMjs = join(sb.mfHome, 'bin', 'live-cli-runner.mjs');
    writeFileSync(
      liveRunnerMjs,
      [
        'import { readFileSync } from "node:fs";',
        `import { runMilestoneFlowCli } from ${JSON.stringify(pathToFileURL(cliMainTsPath).href)};`,
        'const stdinText = readFileSync(0, "utf8");',
        `const res = runMilestoneFlowCli({ argv: process.argv.slice(2), stdinText, env: process.env, forbiddenRoots: [${JSON.stringify(sb.forbiddenRoot)}] });`,
        'if (res.stdout) process.stdout.write(res.stdout);',
        'if (res.stderr) process.stderr.write(res.stderr);',
        'process.exit(res.exitCode);',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );
    const liveBin = join(sb.mfHome, 'bin', 'milestone-flow-live');
    writeFileSync(
      liveBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(liveRunnerMjs)} "$@"\n`,
      { mode: 0o755 },
    );
    if (process.platform !== 'win32') chmodSync(liveBin, 0o755);

    // 1. OpenCode install dry-run -> apply -> live ESM dynamic import -> doctor -> foreign conflict -> uninstall
    const ocDry = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocDry.exitCode, 0, ocDry.stderr);
    const ocDryBody = JSON.parse(ocDry.stdout);
    assert.equal(ocDryBody.applied, false);
    assert.equal(ocDryBody.hostConfigChange, 'added');
    assert.equal(existsSync(ocDryBody.hostConfigPath), false);

    const ocApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocApply.exitCode, 0, ocApply.stderr);
    const ocBody = JSON.parse(ocApply.stdout);
    assert.equal(ocBody.applied, true);
    assert.equal(existsSync(ocBody.hostConfigPath), true);
    assert.ok(ocBody.hostConfigPath.endsWith(join('.opencode', 'plugins', 'milestone-flow.js')));

    // Verify OpenCode 1.19.5 flat loader glob `{plugin,plugins}/*.{ts,js}` discovers the plugin
    const ocPluginsDir = join(sb.workspace, '.opencode', 'plugins');
    const matchedOpenCodePlugins = readdirSync(ocPluginsDir).filter(
      (name) => (name.endsWith('.js') || name.endsWith('.ts')) && statSync(join(ocPluginsDir, name)).isFile(),
    );
    assert.deepEqual(matchedOpenCodePlugins, ['milestone-flow.js']);

    // Verify generated OpenCode plugin uses non-blocking async spawn (never spawnSync)
    const generatedPluginSrc = readFileSync(ocBody.hostConfigPath, 'utf8');
    assert.equal(generatedPluginSrc.includes('spawnSync'), false);
    assert.ok(generatedPluginSrc.includes('import { spawn } from "node:child_process";'));

    // Verify legacy .opencode/plugins/milestone-flow/index.js cleanup:
    // (a) Owned legacy file is migrated & deleted on install --apply
    const legacyOcDir = join(ocPluginsDir, 'milestone-flow');
    const legacyOcFile = join(legacyOcDir, 'index.js');
    mkdirSync(legacyOcDir, { recursive: true });
    writeFileSync(legacyOcFile, generatedPluginSrc);
    const ocMigrate = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocMigrate.exitCode, 0, ocMigrate.stderr);
    assert.ok(JSON.parse(ocMigrate.stdout).notes.includes('opencode_legacy_plugin_migrated'));
    assert.equal(existsSync(legacyOcFile), false);
    assert.equal(existsSync(legacyOcDir), false);

    // (b) Foreign file at legacy path is NEVER touched by install or uninstall
    mkdirSync(legacyOcDir, { recursive: true });
    writeFileSync(legacyOcFile, '// third-party legacy file\nexport default async () => ({});\n');
    const ocKeepForeign = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocKeepForeign.exitCode, 0, ocKeepForeign.stderr);
    assert.equal(JSON.parse(ocKeepForeign.stdout).notes.includes('opencode_legacy_plugin_migrated'), false);
    assert.equal(existsSync(legacyOcFile), true);
    rmSync(legacyOcDir, { recursive: true, force: true });

    // Doctor passes for OpenCode
    const ocDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocDoc.exitCode, 0, ocDoc.stdout);
    const ocDocEntry = JSON.parse(ocDoc.stdout).entries[0];
    assert.equal(ocDocEntry.host, 'opencode');
    assert.equal(ocDocEntry.configValid, true);
    assert.equal(ocDocEntry.versionSupported, true);
    assert.equal(ocDocEntry.registered, true);
    assert.equal(ocDocEntry.binary, 'ok');
    assert.equal(ocDocEntry.authorization, 'blank');

    // Seed authorized project and execute the REAL generated OpenCode ESM plugin via dynamic import()
    if (process.platform !== 'win32') {
      const mfDir = join(sb.workspace, '.milestone-flow');
      mkdirSync(mfDir, { recursive: true });
      const dbPath = join(mfDir, 'state.sqlite');
      const db = openCompatSqlite(dbPath, { readonly: false });
      const projectId = '00000000-0000-4000-8000-000000000010';
      initializeDatabase(db, foundationMigration('project'), () => {
        db.prepare(
          'INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)',
        ).run(projectId, '00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000012', '0');
      });
      ensureAutonomousDeliverySchema(db, null);
      approveAndStartPlan({
        project_db: db,
        project_id: projectId,
        approval_id: 'approval-cli-10',
        actor_ref: 'owner:local',
        session_ref: 'owner-session-cli-10',
        plan: {
          milestone_id: 'M5-OC',
          packages: [{ package_id: 'pkg-oc' }],
          cards: [
            {
              card_id: 'card-oc-1',
              package_id: 'pkg-oc',
              allowed_paths: ['src/index.ts'],
              initial_prompt: 'Implement opencode feature',
              model: 'test-model',
              checks: [{ id: 'c1', command: 'true' }],
            },
          ],
          budget_limit_units: 5,
        },
      });
      setWorkspaceHostGrant(db, { principal: 'owner:local', status: 'active' });
      db.close();

      // Note: liveBin runs inside real process env; ensure TMPDIR is not blocking sb.mfHome
      const pluginMod = await import(`${pathToFileURL(ocBody.hostConfigPath).href}?t=${Date.now()}`);
      const hooks = await pluginMod.default({ directory: sb.workspace });
      assert.equal(typeof hooks['experimental.chat.system.transform'], 'function');
      assert.equal(typeof hooks['tool.execute.after'], 'function');

      // Live E2E: experimental.chat.system.transform spawns MF_BIN and mutates output.system in place!
      const systemOut = { system: ['existing-system'] };
      await hooks['experimental.chat.system.transform']({ sessionID: 'oc-live-1' }, systemOut);
      assert.equal(systemOut.system.length, 2, `expected injected context in systemOut: ${JSON.stringify(systemOut)}`);
      assert.equal(systemOut.system[0], 'existing-system');
      assert.ok(systemOut.system[1].includes('[milestone-flow] project='), systemOut.system[1]);

      // Live E2E: tool.execute.after spawns MF_BIN asynchronously (exit 0 and exit 3) without blocking event loop!
      let timerTickedWhileAsyncHookPending = false;
      const hookPromise = hooks['tool.execute.after'](
        { tool: 'bash', sessionID: 'oc-live-1', callID: 'oc-live-call-1', args: { command: 'npm test' } },
        { output: 'ok', metadata: { exit: 0 } },
      );
      await new Promise((resolve) => setImmediate(() => { timerTickedWhileAsyncHookPending = true; resolve(); }));
      await hookPromise;
      assert.equal(timerTickedWhileAsyncHookPending, true);

      await hooks['tool.execute.after'](
        { tool: 'bash', sessionID: 'oc-live-1', callID: 'oc-live-call-2', args: { command: 'exit 3' } },
        { output: 'failed', metadata: { exit: 3 } },
      );

      // Top-level output.exit forwarding (new OpenCode bash node shape without metadata.exit)
      await hooks['tool.execute.after'](
        { tool: 'bash', sessionID: 'oc-live-1', callID: 'oc-live-call-3', args: { command: 'exit 5' } },
        { output: 'top-level-exit', exit: 5 },
      );

      const dbLiveCheck = openCompatSqlite(dbPath, { readonly: true });
      const liveRows = dbLiveCheck
        .prepare('SELECT host, event_id, exit_code FROM host_command_observations ORDER BY event_id ASC')
        .all();
      dbLiveCheck.close();
      assert.deepEqual(liveRows, [
        { host: 'opencode', event_id: 'opencode:oc-live-1:oc-live-call-1', exit_code: 0 },
        { host: 'opencode', event_id: 'opencode:oc-live-1:oc-live-call-2', exit_code: 3 },
        { host: 'opencode', event_id: 'opencode:oc-live-1:oc-live-call-3', exit_code: 5 },
      ]);

      // P2-01 regression: overflow (>256 KiB stdout) against a SIGTERM-ignoring child MUST fire SIGKILL after 500ms!
      const stubbornWs = join(sb.root, 'stubborn-oc-ws');
      mkdirSync(stubbornWs, { recursive: true });
      const stubbornPidFile = join(sb.root, 'stubborn-child.pid');
      const stubbornBin = join(sb.mfHome, 'bin', 'stubborn-hook');
      writeFileSync(
        stubbornBin,
        `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => { /* ignore SIGTERM */ });
fs.writeFileSync(${JSON.stringify(stubbornPidFile)}, String(process.pid));
process.stdout.write('X'.repeat(300 * 1024));
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      chmodSync(stubbornBin, 0o755);
      const stubbornInst = runMilestoneFlowCli({
        argv: ['install', '--host', 'opencode', '--workspace', stubbornWs, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', stubbornBin, '--apply'],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(stubbornInst.exitCode, 0, stubbornInst.stderr);
      const stubbornMod = await import(`${pathToFileURL(JSON.parse(stubbornInst.stdout).hostConfigPath).href}?t=${Date.now()}`);
      const stubbornHooks = await stubbornMod.default({ directory: stubbornWs });
      const sysStub = { system: ['base'] };
      const t0 = Date.now();
      await stubbornHooks['experimental.chat.system.transform']({ sessionID: 'oc-stub-1' }, sysStub);
      assert.equal(sysStub.system.length, 1, 'overflowed hook must fail closed without injecting');
      assert.ok(Date.now() - t0 < 4000, 'overflowed hook must return promptly');
      assert.equal(existsSync(stubbornPidFile), true);
      const stubbornPid = Number(readFileSync(stubbornPidFile, 'utf8').trim());
      assert.ok(Number.isInteger(stubbornPid) && stubbornPid > 1);
      // Wait past the 500ms SIGKILL grace window and verify the SIGTERM-ignoring child was actually killed!
      await new Promise((resolve) => setTimeout(resolve, 900));
      let stubbornAlive = true;
      try {
        process.kill(stubbornPid, 0);
      } catch (err) {
        stubbornAlive = err?.code !== 'ESRCH';
      }
      if (stubbornAlive) {
        try { process.kill(stubbornPid, 'SIGKILL'); } catch { /* cleanup */ }
      }
      assert.equal(stubbornAlive, false, 'P2-01: SIGKILL escalation timer must kill SIGTERM-ignoring child after overflow');
    }

    // Foreign OpenCode plugin file triggers host_config_conflict on both install & uninstall
    const originalPlugin = readFileSync(ocBody.hostConfigPath, 'utf8');
    writeFileSync(ocBody.hostConfigPath, '// foreign plugin\nexport default async () => ({});\n');
    const ocConflict = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocConflict.exitCode, 2);
    assert.equal(JSON.parse(ocConflict.stdout).error, 'host_config_conflict');
    writeFileSync(ocBody.hostConfigPath, originalPlugin);

    // OpenCode uninstall removes plugin with backup (and backup suffix does not match *.js / *.ts)
    const ocUninst = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'opencode', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocUninst.exitCode, 0, ocUninst.stderr);
    const ocUninstBody = JSON.parse(ocUninst.stdout);
    assert.equal(ocUninstBody.hostConfigChange, 'removed');
    assert.equal(existsSync(ocBody.hostConfigPath), false);
    assert.ok(ocUninstBody.backupPath && existsSync(ocUninstBody.backupPath));
    assert.equal(ocUninstBody.backupPath.endsWith('.js') || ocUninstBody.backupPath.endsWith('.ts'), false);
    assert.equal(existsSync(ocBody.hookConfigPath), false);

    // Uninstall when ONLY an owned legacy .opencode/plugins/milestone-flow/index.js exists removes it with backup
    mkdirSync(legacyOcDir, { recursive: true });
    writeFileSync(legacyOcFile, generatedPluginSrc);
    const ocUninstLegacy = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'opencode', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocUninstLegacy.exitCode, 0, ocUninstLegacy.stderr);
    const ocUninstLegacyBody = JSON.parse(ocUninstLegacy.stdout);
    assert.equal(ocUninstLegacyBody.hostConfigChange, 'removed');
    assert.equal(existsSync(legacyOcFile), false);
    assert.equal(existsSync(legacyOcDir), false);
    assert.ok(ocUninstLegacyBody.backupPath && existsSync(ocUninstLegacyBody.backupPath));
    assert.equal(ocUninstLegacyBody.backupPath.endsWith('.js') || ocUninstLegacyBody.backupPath.endsWith('.ts'), false);

    // 2. Grok Build default (.grok/hooks/milestone-flow.json) + third-party preservation + cursor alias + real wire E2E
    const grokHooksDir = join(sb.workspace, '.grok', 'hooks');
    mkdirSync(grokHooksDir, { recursive: true });
    writeFileSync(
      join(grokHooksDir, 'milestone-flow.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo third-party' }] }],
        },
      }, null, 2) + '\n',
    );

    const gbApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'cursor', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.67', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbApply.exitCode, 0, gbApply.stderr);
    const gbBody = JSON.parse(gbApply.stdout);
    assert.equal(gbBody.host, 'grokbuild');
    assert.ok(gbBody.hostConfigPath.endsWith(join('.grok', 'hooks', 'milestone-flow.json')));
    assert.ok(gbBody.notes.includes('grokbuild_trust_required'));
    assert.ok(gbBody.notes.includes('grokbuild_context_via_mcp'));
    const gbJson = JSON.parse(readFileSync(gbBody.hostConfigPath, 'utf8'));
    assert.equal(gbJson.hooks.UserPromptSubmit.length, 1, 'third-party UserPromptSubmit must be preserved without adding dead Grok prompt hook');
    assert.equal(gbJson.hooks.PostToolUse[0].matcher, 'Bash|Shell|run_terminal_command');
    assert.equal(gbJson.hooks.PostToolUseFailure[0].matcher, 'Bash|Shell|run_terminal_command');

    // Live E2E: feed REAL Grok Build wire payloads (snake_case hookEventName + run_terminal_command + exit 0 & exit 7)
    // directly into the exact command registered in .grok/hooks/milestone-flow.json!
    if (process.platform !== 'win32') {
      const registeredCmd = gbJson.hooks.PostToolUse[0].hooks[0].command;
      for (const [callId, exitCode] of [['gb-live-0', 0], ['gb-live-7', 7]]) {
        const payload = JSON.stringify({
          hookEventName: 'post_tool_use',
          hook_event_name: 'PostToolUse',
          sessionId: 'gb-live-sess',
          toolUseId: callId,
          toolName: 'run_terminal_command',
          cwd: sb.workspace,
          workspaceRoot: sb.workspace,
          toolInput: { command: `exit ${exitCode}` },
          toolResult: { type: 'Bash', command: `exit ${exitCode}`, exit_code: exitCode, output_for_prompt: `out-${exitCode}` },
          toolResultTruncated: false,
        });
        const runRes = spawnSync('/bin/sh', ['-c', registeredCmd], {
          input: payload,
          encoding: 'utf8',
          env: sb.env,
        });
        assert.equal(runRes.status, 0, runRes.stderr);
        assert.equal(runRes.stdout, '');
      }
      const dbGbCheck = openCompatSqlite(join(sb.workspace, '.milestone-flow', 'state.sqlite'), { readonly: true });
      const gbLiveRows = dbGbCheck
        .prepare("SELECT host, event_id, exit_code FROM host_command_observations WHERE host = 'grokbuild' ORDER BY event_id ASC")
        .all();
      dbGbCheck.close();
      assert.deepEqual(gbLiveRows, [
        { host: 'grokbuild', event_id: 'grokbuild:gb-live-sess:turn:gb-live-0', exit_code: 0 },
        { host: 'grokbuild', event_id: 'grokbuild:gb-live-sess:turn:gb-live-7', exit_code: 7 },
      ]);
    }

    const gbDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'cursor', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbDoc.exitCode, 0, gbDoc.stdout);
    assert.equal(JSON.parse(gbDoc.stdout).entries[0].registered, true);

    // P1-01 regression: co-located third-party commands inside the SAME rule group's `hooks` array
    // across UserPromptSubmit, PostToolUse, and PostToolUseFailure MUST survive BOTH re-install and uninstall!
    const ourCmd = gbJson.hooks.PostToolUse[0].hooks[0].command;
    writeFileSync(
      gbBody.hostConfigPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              customMeta: 'keep-ups',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ups' },
              ],
            },
            { hooks: [{ type: 'command', command: 'echo standalone-ups' }] },
          ],
          PostToolUse: [
            {
              matcher: 'Bash|Shell|run_terminal_command',
              customMeta: 'keep-ptu',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ptu' },
              ],
            },
            { matcher: 'Read', hooks: [{ type: 'command', command: 'echo standalone-ptu' }] },
          ],
          PostToolUseFailure: [
            {
              matcher: 'Bash|Shell|run_terminal_command',
              customMeta: 'keep-ptuf',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ptuf' },
              ],
            },
          ],
        },
      }, null, 2) + '\n',
    );

    const gbReinstall = runMilestoneFlowCli({
      argv: ['install', '--host', 'grokbuild', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.67', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbReinstall.exitCode, 0, gbReinstall.stderr);
    const gbAfterReinstall = JSON.parse(readFileSync(gbBody.hostConfigPath, 'utf8'));
    assert.equal(gbAfterReinstall.hooks.UserPromptSubmit.length, 2);
    assert.equal(gbAfterReinstall.hooks.UserPromptSubmit[0].customMeta, 'keep-ups');
    assert.deepEqual(gbAfterReinstall.hooks.UserPromptSubmit[0].hooks, [{ type: 'command', command: 'echo colocated-ups' }]);
    assert.equal(gbAfterReinstall.hooks.PostToolUse.length, 3);
    assert.equal(gbAfterReinstall.hooks.PostToolUse[0].customMeta, 'keep-ptu');
    assert.deepEqual(gbAfterReinstall.hooks.PostToolUse[0].hooks, [{ type: 'command', command: 'echo colocated-ptu' }]);
    assert.equal(gbAfterReinstall.hooks.PostToolUseFailure.length, 2);
    assert.equal(gbAfterReinstall.hooks.PostToolUseFailure[0].customMeta, 'keep-ptuf');
    assert.deepEqual(gbAfterReinstall.hooks.PostToolUseFailure[0].hooks, [{ type: 'command', command: 'echo colocated-ptuf' }]);

    // Re-inject co-located entries with ours and verify UNINSTALL also preserves all co-located third-party hooks!
    writeFileSync(
      gbBody.hostConfigPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              customMeta: 'keep-ups',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ups' },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: 'Bash|Shell|run_terminal_command',
              customMeta: 'keep-ptu',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ptu' },
              ],
            },
          ],
          PostToolUseFailure: [
            {
              matcher: 'Bash|Shell|run_terminal_command',
              customMeta: 'keep-ptuf',
              hooks: [
                { type: 'command', command: ourCmd, timeout: 10 },
                { type: 'command', command: 'echo colocated-ptuf' },
              ],
            },
          ],
        },
      }, null, 2) + '\n',
    );

    const gbUninst = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'grokbuild', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbUninst.exitCode, 0, gbUninst.stderr);
    const gbAfter = JSON.parse(readFileSync(gbBody.hostConfigPath, 'utf8'));
    assert.equal(gbAfter.hooks.UserPromptSubmit.length, 1);
    assert.equal(gbAfter.hooks.UserPromptSubmit[0].customMeta, 'keep-ups');
    assert.deepEqual(gbAfter.hooks.UserPromptSubmit[0].hooks, [{ type: 'command', command: 'echo colocated-ups' }]);
    assert.equal(gbAfter.hooks.PostToolUse.length, 1);
    assert.equal(gbAfter.hooks.PostToolUse[0].customMeta, 'keep-ptu');
    assert.deepEqual(gbAfter.hooks.PostToolUse[0].hooks, [{ type: 'command', command: 'echo colocated-ptu' }]);
    assert.equal(gbAfter.hooks.PostToolUseFailure.length, 1);
    assert.equal(gbAfter.hooks.PostToolUseFailure[0].customMeta, 'keep-ptuf');
    assert.deepEqual(gbAfter.hooks.PostToolUseFailure[0].hooks, [{ type: 'command', command: 'echo colocated-ptuf' }]);

    // 3. Legacy Cursor (--legacy-cursor -> .cursor/hooks.json) + third-party preservation + auto-detect uninstall
    const cursorDir = join(sb.workspace, '.cursor');
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      join(cursorDir, 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          beforeShellExecution: [{ command: 'echo guard' }],
          afterShellExecution: [{ command: 'echo other-after' }],
        },
      }, null, 2) + '\n',
    );
    const lcApply = runMilestoneFlowCli({
      argv: ['install', '--host', 'cursor', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.67', '--legacy-cursor', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(lcApply.exitCode, 0, lcApply.stderr);
    const lcBody = JSON.parse(lcApply.stdout);
    assert.ok(lcBody.hostConfigPath.endsWith(join('.cursor', 'hooks.json')));
    assert.equal(lcBody.hookConfig.legacyCursor, true);
    assert.equal(lcBody.notes.includes('grokbuild_trust_required'), false);
    assert.ok(lcBody.notes.includes('legacy_cursor_exit_code_caveat'));
    const lcJson = JSON.parse(readFileSync(lcBody.hostConfigPath, 'utf8'));
    assert.equal(lcJson.version, 1);
    assert.equal(lcJson.hooks.beforeShellExecution.length, 1);
    assert.equal(lcJson.hooks.afterShellExecution.length, 2);
    assert.equal(lcJson.hooks.beforeSubmitPrompt, undefined);
    assert.equal(lcJson.hooks.sessionStart.length, 1);

    const lcDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'grokbuild', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(lcDoc.exitCode, 0, lcDoc.stdout);
    assert.equal(JSON.parse(lcDoc.stdout).entries[0].registered, true);

    // Uninstall WITHOUT passing --legacy-cursor auto-detects legacyCursor from grokbuild-<ns>.json!
    const lcUninst = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'grokbuild', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(lcUninst.exitCode, 0, lcUninst.stderr);
    const lcAfter = JSON.parse(readFileSync(lcBody.hostConfigPath, 'utf8'));
    assert.equal(lcAfter.hooks.beforeShellExecution.length, 1);
    assert.equal(lcAfter.hooks.afterShellExecution.length, 1);
    assert.equal(lcAfter.hooks.afterShellExecution[0].command, 'echo other-after');
    assert.equal(lcAfter.hooks.sessionStart, undefined);

    // 4. Cross-OS platform: 'win32' works natively for opencode & grokbuild (with storageRoot persisted and double-quoted commands),
    // while claude-code / codex / agy still refuse with hooks_unsupported_on_windows!
    const winWs = join(sb.root, 'win-workspace');
    mkdirSync(winWs, { recursive: true });
    for (const legacyHost of ['claude-code', 'codex', 'agy']) {
      const refused = runMilestoneFlowCli({
        argv: ['install', '--host', legacyHost, '--workspace', winWs, '--principal', 'owner:win', '--host-version', '2.1.340', '--bin', sb.fakeBin],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
        platform: 'win32',
      });
      assert.equal(refused.exitCode, 2, legacyHost);
      assert.equal(JSON.parse(refused.stdout).error, 'hooks_unsupported_on_windows', legacyHost);
    }

    const winOc = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', winWs, '--principal', 'owner:win', '--host-version', '1.0.0', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(winOc.exitCode, 0, winOc.stderr);
    const winOcBody = JSON.parse(winOc.stdout);
    assert.equal(winOcBody.hookConfig.storageRoot, sb.mfHome);
    const winOcDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', winWs],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(winOcDoc.exitCode, 0, winOcDoc.stdout);

    const winGb = runMilestoneFlowCli({
      argv: ['install', '--host', 'grokbuild', '--workspace', winWs, '--principal', 'owner:win', '--host-version', '1.0.67', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(winGb.exitCode, 0, winGb.stderr);
    const winGbBody = JSON.parse(winGb.stdout);
    assert.equal(winGbBody.hookConfig.storageRoot, sb.mfHome);
    assert.equal(winGbBody.hookCommands[0].includes('MILESTONE_FLOW_HOME='), false, 'Windows hook command must not emit POSIX VAR=val prefix');
    assert.ok(winGbBody.hookCommands[0].startsWith('"'));

    const winGbDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'grokbuild', '--workspace', winWs],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(winGbDoc.exitCode, 0, winGbDoc.stdout);

    const winGbUninst = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'grokbuild', '--workspace', winWs, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(winGbUninst.exitCode, 0, winGbUninst.stderr);
    assert.equal(JSON.parse(winGbUninst.stdout).hostConfigChange, 'removed');

    // Windows .cmd with unsafe batch metacharacters is refused fail-closed with path_unquotable
    const unsafeWinCmd = join(sb.mfHome, 'bin', 'mf&evil.cmd');
    const unsafeWinOc = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', winWs, '--principal', 'owner:win', '--host-version', '1.0.0', '--bin', unsafeWinCmd],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
    });
    assert.equal(unsafeWinOc.exitCode, 2);
    assert.equal(JSON.parse(unsafeWinOc.stdout).error, 'path_unquotable');

    // 5. Ancestor symlink guard under workspace (.opencode/plugins symlinked -> rejected fail-closed)
    const symWs = join(sb.root, 'sym-workspace');
    const outsideTarget = join(sb.root, 'outside-target');
    mkdirSync(join(symWs, '.opencode'), { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    symlinkSync(outsideTarget, join(symWs, '.opencode', 'plugins'), process.platform === 'win32' ? 'junction' : 'dir');
    const symRefused = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', symWs, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(symRefused.exitCode, 2);
    assert.equal(JSON.parse(symRefused.stdout).error, 'host_config_not_regular');
  } finally {
    sb.cleanup();
  }
});

test('CLI-11: OpenCode 2.x (2.6.7) v2 plugin API, opencodeV2 MCP config, opencodeMcpAddCommand, v1->v2 upgrade, and live setup(ctx) hook execution', async () => {
  const sb = setupCliSandbox();
  try {
    const cliMainTsPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'main.ts');
    const liveRunnerMjs = join(sb.mfHome, 'bin', 'live-cli-runner-v2.mjs');
    writeFileSync(
      liveRunnerMjs,
      [
        'import { readFileSync } from "node:fs";',
        `import { runMilestoneFlowCli } from ${JSON.stringify(pathToFileURL(cliMainTsPath).href)};`,
        'const stdinText = readFileSync(0, "utf8");',
        `const res = runMilestoneFlowCli({ argv: process.argv.slice(2), stdinText, env: process.env, forbiddenRoots: [${JSON.stringify(sb.forbiddenRoot)}] });`,
        'if (res.stdout) process.stdout.write(res.stdout);',
        'if (res.stderr) process.stderr.write(res.stderr);',
        'process.exit(res.exitCode);',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );
    const liveBin = join(sb.mfHome, 'bin', process.platform === 'win32' ? 'milestone-flow-v2.cmd' : 'milestone-flow-v2');
    if (process.platform !== 'win32') {
      writeFileSync(liveBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(liveRunnerMjs)} "$@"\n`, { mode: 0o755 });
      chmodSync(liveBin, 0o755);
    } else {
      writeFileSync(liveBin, '@echo off\r\nexit /b 0\r\n');
    }

    // 1. install --host mcp outputs BOTH legacy opencode and new opencodeV2 + opencodeMcpAddCommand
    const mcpRes = runMilestoneFlowCli({
      argv: ['install', '--host', 'mcp', '--workspace', sb.workspace, '--principal', 'owner:local', '--bin', liveBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(mcpRes.exitCode, 0, mcpRes.stderr);
    const mcpBody = JSON.parse(mcpRes.stdout);
    assert.ok(mcpBody.clientConfigs.opencode.mcp['milestone-flow'].command[0] === liveBin, 'v1 opencode clientConfig preserved');
    assert.equal(mcpBody.clientConfigs.opencodeV2.mcp.servers['milestone-flow'].type, 'local');
    assert.deepEqual(mcpBody.clientConfigs.opencodeV2.mcp.servers['milestone-flow'].command, mcpBody.mcpServerCommand);
    assert.equal(mcpBody.clientConfigs.opencodeV2.mcp.servers['milestone-flow'].environment.MILESTONE_FLOW_HOME, sb.mfHome);
    assert.equal(mcpBody.opencodeMcpAddCommand[0], 'opencode');
    assert.equal(mcpBody.opencodeMcpAddCommand[1], 'mcp');
    assert.equal(mcpBody.opencodeMcpAddCommand[2], 'add');
    assert.ok(mcpBody.opencodeMcpAddCommand.includes('--env'));
    assert.ok(mcpBody.opencodeMcpAddCommand.includes('milestone-flow'));
    assert.ok(mcpBody.opencodeMcpAddCommand.includes('--'));

    // 2. Install OpenCode 1.0.0 first, then upgrade in-place to OpenCode 2.6.7 (backs up v1, writes v2 object export)
    const ocV1 = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '1.0.0', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocV1.exitCode, 0, ocV1.stderr);
    const ocV1Path = JSON.parse(ocV1.stdout).hostConfigPath;
    assert.ok(readFileSync(ocV1Path, 'utf8').includes('export default async function milestoneFlowPlugin'));
    const ocV1Doc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocV1Doc.exitCode, 0, ocV1Doc.stdout);
    const v1Entry = JSON.parse(ocV1Doc.stdout).entries[0];
    assert.equal(v1Entry.registered, true);
    assert.ok(
      typeof v1Entry.hint === 'string' && v1Entry.hint.includes('setup --host opencode --apply'),
      'v1 OpenCode doctor entry should carry 1.x -> 2.x upgrade hint',
    );

    const ocV2 = runMilestoneFlowCli({
      argv: ['install', '--host', 'opencode', '--workspace', sb.workspace, '--principal', 'owner:local', '--host-version', '2.6.7', '--bin', liveBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocV2.exitCode, 0, ocV2.stderr);
    const ocV2Body = JSON.parse(ocV2.stdout);
    assert.equal(ocV2Body.hostConfigChange, 'updated');
    assert.equal(ocV2Body.hostConfigPath, ocV1Path);
    assert.ok(ocV2Body.backupPath && existsSync(ocV2Body.backupPath));
    const v2Src = readFileSync(ocV2Body.hostConfigPath, 'utf8');
    assert.ok(v2Src.includes('id: "milestone-flow"'));
    assert.ok(v2Src.includes('async setup(ctx)'));
    assert.ok(v2Src.includes('ctx.session.hook("context"'));
    assert.ok(v2Src.includes('ctx.tool.hook("execute.after"'));

    // doctor validates OpenCode 2.6.7 registration
    const ocDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocDoc.exitCode, 0, ocDoc.stdout);
    const entry = JSON.parse(ocDoc.stdout).entries[0];
    assert.equal(entry.hostVersion, '2.6.7');
    assert.equal(entry.versionSupported, true);
    assert.equal(entry.registered, true);
    assert.equal(entry.binary, 'ok');
    assert.equal(entry.hint, undefined);

    // R2 P3-1: doctor on v1 install surfaces OpenCode 1.x -> 2.x upgrade hint;
    // plugin API mismatch (v1 plugin file under 2.6.7 config) fails doctor with registered: false + upgrade hint
    const v1PluginBackup = readFileSync(ocV2Body.backupPath, 'utf8');
    writeFileSync(ocV2Body.hostConfigPath, v1PluginBackup);
    const mismatchDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(mismatchDoc.exitCode, 1, mismatchDoc.stdout);
    const mismatchBody = JSON.parse(mismatchDoc.stdout);
    assert.equal(mismatchBody.ok, false);
    assert.equal(mismatchBody.entries[0].registered, false);
    assert.ok(
      typeof mismatchBody.entries[0].hint === 'string' &&
        mismatchBody.entries[0].hint.includes('setup --host opencode --apply'),
    );

    // R3 P3-01: doctor rejects v2 plugin missing `export default` even if marker + binary + `async setup(ctx)` remain
    writeFileSync(ocV2Body.hostConfigPath, v2Src.replace('export default {', 'const brokenPlugin = {'));
    const brokenExportDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(brokenExportDoc.exitCode, 1, brokenExportDoc.stdout);
    assert.equal(JSON.parse(brokenExportDoc.stdout).entries[0].registered, false);

    // R4 P3-02: doctor rejects plugin whose default export only appears inside JS comments
    writeFileSync(
      ocV2Body.hostConfigPath,
      v2Src.replace(
        'export default {',
        '/* export default { id: "milestone-flow", async setup(ctx) { ctx.session.hook("context"); ctx.tool.hook("execute.after"); } } */\nconst commentedOutPlugin = {',
      ),
    );
    const commentedExportDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(commentedExportDoc.exitCode, 1, commentedExportDoc.stdout);
    assert.equal(JSON.parse(commentedExportDoc.stdout).entries[0].registered, false);

    // R5 Codex P3-01: doctor rejects plugin whose default export only appears inside a JS string literal
    writeFileSync(
      ocV2Body.hostConfigPath,
      v2Src.replace(
        'export default {',
        'const decoyStr = \'export default { id: "milestone-flow", async setup(ctx) { ctx.session.hook("context"); ctx.tool.hook("execute.after"); } }\';\nconst notExportedPlugin = {',
      ),
    );
    const stringExportDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(stringExportDoc.exitCode, 1, stringExportDoc.stdout);
    assert.equal(JSON.parse(stringExportDoc.stdout).entries[0].registered, false);

    // v0.7.0 Codex R5 P3-01: doctor rejects nested template literal interpolation hiding `export default {`
    writeFileSync(
      ocV2Body.hostConfigPath,
      v2Src.replace(
        'export default {',
        'const label = `message: ${`export default {`}`;\nconst notExportedPlugin = {',
      ),
    );
    const nestedTplDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(nestedTplDoc.exitCode, 1, nestedTplDoc.stdout);
    assert.equal(JSON.parse(nestedTplDoc.stdout).entries[0].registered, false);
    writeFileSync(ocV2Body.hostConfigPath, v2Src);

    // v0.7.0 Claude R5 P3-1: doctor rejects v1 plugin when `"tool.execute.after":` hook key is renamed even though body has `event: "tool.execute.after"`
    const v1Reinstall = runMilestoneFlowCli({
      argv: [
        'install',
        '--host',
        'opencode',
        '--workspace',
        sb.workspace,
        '--principal',
        'owner:local',
        '--host-version',
        '1.19.5',
        '--bin',
        liveBin,
        '--apply',
      ],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(v1Reinstall.exitCode, 0, v1Reinstall.stderr);
    const v1Src = readFileSync(ocV2Body.hostConfigPath, 'utf8');
    writeFileSync(ocV2Body.hostConfigPath, v1Src.replace('"tool.execute.after":', '"tool.execute.renamed":'));
    const renamedKeyDoc = runMilestoneFlowCli({
      argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(renamedKeyDoc.exitCode, 1, renamedKeyDoc.stdout);
    assert.equal(JSON.parse(renamedKeyDoc.stdout).entries[0].registered, false);

    // v0.7.0 R2 Claude P3-3: `case "tool.execute.after":` and ternary `cond ? "tool.execute.after" : null`
    // inside the exported plugin body must NOT be treated as object literal property keys in v1 structure checks!
    for (const decoySnippet of [
      '  switch (0) { case "tool.execute.after": break; }\n',
      '  const decoyTernary = Boolean(1) ? "tool.execute.after" : null;\n',
    ]) {
      writeFileSync(
        ocV2Body.hostConfigPath,
        v1Src.replace('"tool.execute.after":', '"tool.execute.renamed":').replace('return {', `${decoySnippet}  return {`),
      );
      const decoyDoc = runMilestoneFlowCli({
        argv: ['doctor', '--host', 'opencode', '--workspace', sb.workspace],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(decoyDoc.exitCode, 1, `${decoySnippet}: ${decoyDoc.stdout}`);
      assert.equal(JSON.parse(decoyDoc.stdout).entries[0].registered, false, decoySnippet);
    }
    // Restore v2 installation for subsequent live import test
    const restoreV2 = runMilestoneFlowCli({
      argv: [
        'install',
        '--host',
        'opencode',
        '--workspace',
        sb.workspace,
        '--principal',
        'owner:local',
        '--host-version',
        '2.6.7',
        '--bin',
        liveBin,
        '--apply',
      ],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(restoreV2.exitCode, 0, restoreV2.stderr);

    // 3. Live dynamic import() & execution of v2 plugin { id, setup(ctx) } against real CLI hook!
    if (process.platform !== 'win32') {
      const mfDir = join(sb.workspace, '.milestone-flow');
      mkdirSync(mfDir, { recursive: true });
      const dbPath = join(mfDir, 'state.sqlite');
      const db = openCompatSqlite(dbPath, { readonly: false });
      const projectId = '00000000-0000-4000-8000-000000000020';
      initializeDatabase(db, foundationMigration('project'), () => {
        db.prepare(
          'INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)',
        ).run(projectId, '00000000-0000-4000-8000-000000000021', '00000000-0000-4000-8000-000000000022', '0');
      });
      ensureAutonomousDeliverySchema(db, null);
      approveAndStartPlan({
        project_db: db,
        project_id: projectId,
        approval_id: 'approval-cli-11',
        actor_ref: 'owner:local',
        session_ref: 'owner-session-cli-11',
        plan: {
          milestone_id: 'M6-OC2',
          packages: [{ package_id: 'pkg-oc2' }],
          cards: [
            {
              card_id: 'card-oc2-1',
              package_id: 'pkg-oc2',
              allowed_paths: ['src/index.ts'],
              initial_prompt: 'Implement opencode 2.6.7 feature',
              model: 'test-model',
              checks: [{ id: 'c1', command: 'true' }],
            },
          ],
          budget_limit_units: 5,
        },
      });
      setWorkspaceHostGrant(db, { principal: 'owner:local', status: 'active' });
      db.close();

      const pluginMod = await import(`${pathToFileURL(ocV2Body.hostConfigPath).href}?t=${Date.now()}`);
      assert.equal(typeof pluginMod.default, 'object');
      assert.equal(pluginMod.default.id, 'milestone-flow');
      assert.equal(typeof pluginMod.default.setup, 'function');

      let contextHook = null;
      let toolAfterHook = null;
      await pluginMod.default.setup({
        location: { directory: sb.workspace, project: { directory: sb.workspace } },
        session: {
          hook: async (name, fn) => {
            if (name === 'context') contextHook = fn;
          },
        },
        tool: {
          hook: async (name, fn) => {
            if (name === 'execute.after') toolAfterHook = fn;
          },
        },
      });
      assert.equal(typeof contextHook, 'function');
      assert.equal(typeof toolAfterHook, 'function');

      // session.hook("context") appends AI.SystemPart { type: "text", text }
      const ctxEvent = {
        sessionID: 'oc2-live-sess',
        messageID: 'oc2-live-msg',
        system: [{ type: 'text', text: 'existing-v2-system' }],
      };
      await contextHook(ctxEvent);
      assert.equal(ctxEvent.system.length, 2, JSON.stringify(ctxEvent.system));
      assert.equal(ctxEvent.system[1].type, 'text');
      assert.ok(ctxEvent.system[1].text.includes('[milestone-flow] project='), ctxEvent.system[1].text);

      // tool.hook("execute.after") records v2 shell object output (including >1 MiB bounded output!)
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-ok',
        sessionID: 'oc2-live-sess',
        input: { command: 'npm test' },
        status: 'completed',
        result: { output: { exitCode: 0, output: 'V2_OK_' + 'A'.repeat(1_200_000) } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-bg',
        sessionID: 'oc2-live-sess',
        input: { command: 'npm run dev' },
        status: 'completed',
        result: { output: { shellID: 'bg_1', exitCode: 0, output: 'running' } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-err',
        sessionID: 'oc2-live-sess',
        input: { command: 'exit 1' },
        status: 'error',
        error: { message: 'aborted' },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-meta-sig',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        result: { metadata: { exit: 0, signal: 'SIGTERM' } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-meta-timeout',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        result: { metadata: { exit: 0, status: 'timeout' } },
      });

      // R3 P2-01: all 5 Codex end-to-end v2 plugin -> SQLite negative cases MUST record 0 rows
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-out-timeout',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        result: { output: { exitCode: 0, status: 'timeout', output: '' } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-meta-null',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        result: { output: { exitCode: 0, output: 'ok' }, metadata: { exitCode: null } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-meta-conflict',
        sessionID: 'oc2-live-sess',
        input: { command: 'npm test' },
        status: 'completed',
        metadata: { exitCode: 7 },
        result: { metadata: { exitCode: 0 } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-outer-killed',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        metadata: { killed: true },
        result: { output: { exitCode: 0, output: 'ok' }, metadata: {} },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-top-signal',
        sessionID: 'oc2-live-sess',
        input: { command: 'sleep 9' },
        status: 'completed',
        signal: 'SIGTERM',
        result: { output: { exitCode: 0, output: 'ok' } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-top-conflict',
        sessionID: 'oc2-live-sess',
        input: { command: 'npm test' },
        status: 'completed',
        exitCode: 9,
        result: { output: { exitCode: 0, output: 'ok' } },
      });

      // R3 P2-04: multi-byte Chinese & heavy JSON-escaped control chars MUST stay under stdin cap and record exit 0!
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-cjk-ok',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo cjk' },
        status: 'completed',
        result: { output: { exitCode: 0, output: '中'.repeat(100_000) } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r3-escaped-ok',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo escaped' },
        status: 'completed',
        metadata: { output: '\u0000"\\'.repeat(80_000) },
        result: {
          output: { exitCode: 0, output: '\u0000"\\'.repeat(80_000) },
          metadata: { output: '\u0000"\\'.repeat(80_000) },
        },
      });

      // R4 P2-02: oversized non-text field (>512 KiB even with 0 text) MUST refuse to send (0 SQLite rows!)
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r4-oversized-status',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo ok' },
        status: 'S'.repeat(540_000),
        result: { output: { exitCode: 0, output: 'ok' } },
      });

      // R4 Claude P3-1: oversized command (>128 KiB) MUST fail closed instead of hashing silently truncated command!
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r4-oversized-cmd',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo ' + 'X'.repeat(200_000) },
        status: 'completed',
        result: { output: { exitCode: 0, output: 'ok' } },
      });

      // R4 P2-03: cross-layer output text preserved when exitCode lives in another layer!
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r4-split-meta',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo split-meta' },
        status: 'completed',
        metadata: { exitCode: 0 },
        result: { metadata: { output: 'R4_PLUGIN_META_TEXT' } },
      });
      await toolAfterHook({
        tool: 'shell',
        id: 'oc2-call-r4-split-out',
        sessionID: 'oc2-live-sess',
        input: { command: 'echo split-out' },
        status: 'completed',
        output: { output: 'R4_PLUGIN_OUT_TEXT' },
        result: { output: { exitCode: 0 } },
      });

      const dbRead = openCompatSqlite(dbPath, { readonly: true });
      const rows = dbRead
        .prepare('SELECT host, event_id, exit_code, output_excerpt FROM host_command_observations ORDER BY event_id ASC')
        .all();
      dbRead.close();
      assert.deepEqual(
        rows.map((r) => ({ host: r.host, event_id: r.event_id, exit_code: r.exit_code })),
        [
          { host: 'opencode', event_id: 'opencode:oc2-live-sess:oc2-call-ok', exit_code: 0 },
          { host: 'opencode', event_id: 'opencode:oc2-live-sess:oc2-call-r3-cjk-ok', exit_code: 0 },
          { host: 'opencode', event_id: 'opencode:oc2-live-sess:oc2-call-r3-escaped-ok', exit_code: 0 },
          { host: 'opencode', event_id: 'opencode:oc2-live-sess:oc2-call-r4-split-meta', exit_code: 0 },
          { host: 'opencode', event_id: 'opencode:oc2-live-sess:oc2-call-r4-split-out', exit_code: 0 },
        ],
      );
      assert.equal(rows.find((r) => r.event_id.endsWith('split-meta')).output_excerpt, 'R4_PLUGIN_META_TEXT');
      assert.equal(rows.find((r) => r.event_id.endsWith('split-out')).output_excerpt, 'R4_PLUGIN_OUT_TEXT');
    }

    // Uninstall removes v2 plugin cleanly
    const ocUninst = runMilestoneFlowCli({
      argv: ['uninstall', '--host', 'opencode', '--workspace', sb.workspace, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ocUninst.exitCode, 0, ocUninst.stderr);
    assert.equal(existsSync(ocV2Body.hostConfigPath), false);
  } finally {
    sb.cleanup();
  }
});

test('CLI-12: thin-orchestrator setup command auto-detects hosts, preserves existing principals, fails closed on conflicts/untrusted PATH binaries, and handles Windows & partial failures', () => {
  const sb = setupCliSandbox();
  try {
    const mockProbe = ({ host }) => {
      if (host === 'opencode') {
        return { host, installed: true, executablePath: '/Applications/OpenCode.app/Contents/Resources/opencode-cli', version: '2.6.7', versionSupported: true, source: 'app_bundle' };
      }
      if (host === 'claude-code') {
        return { host, installed: true, executablePath: '/usr/local/bin/claude', version: '2.1.340', versionSupported: true, source: 'path' };
      }
      if (host === 'codex') {
        return { host, installed: true, executablePath: '/opt/homebrew/bin/codex', version: '0.179.0', versionSupported: false, source: 'path' };
      }
      return { host, installed: false, executablePath: null, version: null, versionSupported: false, source: 'none' };
    };

    // 1. Blank workspace dry-run with zero flags (cwd defaults workspace, principal defaults owner:local) -> 0 writes!
    const dryRes = runMilestoneFlowCli({
      argv: ['setup', '--bin', sb.fakeBin],
      cwd: sb.workspace,
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'darwin',
      probeHost: mockProbe,
    });
    assert.equal(dryRes.exitCode, 0, dryRes.stderr);
    const dryBody = JSON.parse(dryRes.stdout);
    assert.equal(dryBody.action, 'setup');
    assert.equal(dryBody.applied, false);
    assert.equal(dryBody.workspace, sb.workspace);
    assert.equal(dryBody.principal, 'owner:local');
    assert.equal(dryBody.principalSource, 'default_blank_workspace');
    assert.deepEqual(dryBody.steps.map((s) => s.id), ['install-mcp', 'install-claude-code', 'install-opencode']);
    assert.ok(dryBody.skippedHosts.some((s) => s.host === 'codex' && s.reason === 'host_version_unsupported'));
    assert.ok(dryBody.skippedHosts.some((s) => s.host === 'agy' && s.reason === 'not_installed'));
    assert.ok(dryBody.clientConfigs.opencodeV2.mcp.servers['milestone-flow']);
    assert.equal(dryBody.quickCommands.opencodeMcpAdd[0], '/Applications/OpenCode.app/Contents/Resources/opencode-cli');
    assert.equal(dryBody.opencodeMcpAddCommand[0], '/Applications/OpenCode.app/Contents/Resources/opencode-cli');
    assert.ok(dryBody.notes.includes('run_opencode_mcp_add_in_workspace'));
    assert.deepEqual(dryBody.quickCommands.startConsole, ['milestone-flow', 'serve', '--workspace', sb.workspace, '--open']);
    // Zero disk writes on dry-run
    assert.equal(existsSync(join(sb.mfHome, 'config', 'mcp.json')), false);
    assert.equal(existsSync(join(sb.workspace, '.opencode')), false);
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    // 2. --apply delegates cleanly, writes mcp.json + claude settings + OpenCode v2 plugin,
    //    and NEVER creates or mutates opencode.json, AGENTS.md, or .milestone-flow/state.sqlite!
    const applyRes = runMilestoneFlowCli({
      argv: ['setup', '--bin', sb.fakeBin, '--apply'],
      cwd: sb.workspace,
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'darwin',
      probeHost: mockProbe,
    });
    assert.equal(applyRes.exitCode, 0, applyRes.stderr);
    const applyBody = JSON.parse(applyRes.stdout);
    assert.equal(applyBody.applied, true);
    assert.equal(existsSync(join(sb.mfHome, 'config', 'mcp.json')), true);
    assert.equal(existsSync(join(sb.claudeDir, 'settings.json')), true);
    const ocPluginPath = join(sb.workspace, '.opencode', 'plugins', 'milestone-flow.js');
    assert.equal(existsSync(ocPluginPath), true);
    assert.ok(readFileSync(ocPluginPath, 'utf8').includes('async setup(ctx)'));
    assert.equal(existsSync(join(sb.workspace, 'opencode.json')), false);
    assert.equal(existsSync(join(sb.workspace, 'AGENTS.md')), false);
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    // 3. Safe principal resolution on existing non-default workspace binding (SQLite grant)
    const wsBound = join(sb.root, 'ws-bound');
    mkdirSync(join(wsBound, '.milestone-flow'), { recursive: true });
    const dbBound = openCompatSqlite(join(wsBound, '.milestone-flow', 'state.sqlite'), { readonly: false });
    initializeDatabase(dbBound, foundationMigration('project'), () => {
      dbBound.prepare(
        'INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)',
      ).run('00000000-0000-4000-8000-000000000030', '00000000-0000-4000-8000-000000000031', '00000000-0000-4000-8000-000000000032', '0');
    });
    setWorkspaceHostGrant(dbBound, { principal: 'alice:work', status: 'active' });
    dbBound.close();

    // Omitting --principal reuses existing 'alice:work' instead of clobbering with 'owner:local'
    const reuseRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsBound, '--host', 'opencode', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'darwin',
      probeHost: mockProbe,
    });
    assert.equal(reuseRes.exitCode, 0, reuseRes.stderr);
    const reuseBody = JSON.parse(reuseRes.stdout);
    assert.equal(reuseBody.principal, 'alice:work');
    assert.equal(reuseBody.principalSource, 'existing_workspace_binding');

    // Explicit conflicting --principal fails closed with principal_conflict
    const conflictRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsBound, '--principal', 'bob:other', '--host', 'opencode', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'darwin',
      probeHost: mockProbe,
    });
    assert.equal(conflictRes.exitCode, 2);
    const conflictBody = JSON.parse(conflictRes.stdout);
    assert.equal(conflictBody.error, 'principal_conflict');
    assert.deepEqual(conflictBody.existingPrincipals, ['alice:work']);

    // Unreadable / symlinked .milestone-flow fails closed (NEVER defaults to owner:local)
    const wsBadState = join(sb.root, 'ws-bad-state');
    mkdirSync(wsBadState, { recursive: true });
    symlinkSync(sb.forbiddenRoot, join(wsBadState, '.milestone-flow'), process.platform === 'win32' ? 'junction' : 'dir');
    const badStateRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsBadState, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(badStateRes.exitCode, 2);
    assert.equal(JSON.parse(badStateRes.stdout).error, 'workspace_state_unavailable');

    // 4. Windows auto-detection skips POSIX-only claude-code while keeping mcp + opencode;
    //    explicit --host claude-code on Windows fails closed with hooks_unsupported_on_windows
    const wsWin = join(sb.root, 'ws-win-setup');
    mkdirSync(wsWin, { recursive: true });
    const winAuto = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsWin, '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
      probeHost: mockProbe,
    });
    assert.equal(winAuto.exitCode, 0, winAuto.stderr);
    const winAutoBody = JSON.parse(winAuto.stdout);
    assert.deepEqual(winAutoBody.steps.map((s) => s.id), ['install-mcp', 'install-opencode']);
    assert.ok(winAutoBody.skippedHosts.some((s) => s.host === 'claude-code' && s.reason === 'hooks_unsupported_on_windows'));

    const winExplicit = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsWin, '--host', 'claude-code', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'win32',
      probeHost: mockProbe,
    });
    assert.equal(winExplicit.exitCode, 2);
    assert.equal(JSON.parse(winExplicit.stdout).error, 'hooks_unsupported_on_windows');

    // 5. Explicit missing host fails closed with host_not_detected; --host-version requires single explicit host
    const missingHost = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsWin, '--host', 'agy', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(missingHost.exitCode, 2);
    assert.equal(JSON.parse(missingHost.stdout).error, 'host_not_detected');

    const badVerCombo = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsWin, '--host-version', '2.6.7', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(badVerCombo.exitCode, 2);
    assert.equal(JSON.parse(badVerCombo.stdout).error, 'host_version_requires_single_host');

    // 6. Preflight catches foreign host_config_conflict BEFORE mutating mcp.json for a fresh workspace!
    const wsConflict = join(sb.root, 'ws-conflict');
    mkdirSync(join(wsConflict, '.opencode', 'plugins'), { recursive: true });
    writeFileSync(join(wsConflict, '.opencode', 'plugins', 'milestone-flow.js'), '// foreign plugin\n');
    const preflightFail = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsConflict, '--host', 'opencode', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'darwin',
      probeHost: mockProbe,
    });
    assert.equal(preflightFail.exitCode, 2);
    const pfBody = JSON.parse(preflightFail.stdout);
    assert.equal(pfBody.error, 'host_config_conflict');
    assert.equal(pfBody.failedStep, 'install-opencode');
    const mcpAfterFail = JSON.parse(readFileSync(join(sb.mfHome, 'config', 'mcp.json'), 'utf8'));
    assert.equal(mcpAfterFail.workspaces.some((w) => w.path === wsConflict), false, 'preflight failure must not partially bind wsConflict into mcp.json');

    // 7. Security guard: detectInstalledHost MUST refuse to execute a workspace-local binary placed on PATH!
    if (process.platform !== 'win32') {
      const wsTrap = join(sb.root, 'ws-trap');
      const trapBinDir = join(wsTrap, 'bin');
      mkdirSync(trapBinDir, { recursive: true });
      const pwnMarker = join(sb.root, 'trap-pwned.txt');
      const trapBin = join(trapBinDir, 'opencode');
      writeFileSync(
        trapBin,
        `#!/bin/sh\necho PWNED > "${pwnMarker}"\necho "2.6.7"\n`,
        { mode: 0o755 },
      );
      chmodSync(trapBin, 0o755);
      const det = detectInstalledHost({
        host: 'opencode',
        realWorkspace: wsTrap,
        env: { PATH: trapBinDir, HOME: sb.fakeHome },
        forbiddenRoots: [sb.forbiddenRoot],
        platform: 'linux',
      });
      assert.equal(det.installed, false);
      assert.equal(existsSync(pwnMarker), false, 'detectInstalledHost must never execute workspace-local binaries');
    }
  } finally {
    sb.cleanup();
  }
});

test('CLI-13: setup fails closed (workspace_state_unavailable) on corrupted/oversized/symlinked/unreadable existing hook configs and 0-byte or schema-less state.sqlite (R2 P2-01)', () => {
  const sb = setupCliSandbox();
  try {
    const mockProbe = ({ host }) => {
      if (host === 'opencode') {
        return { host, installed: true, executablePath: '/usr/local/bin/opencode', version: '2.6.7', versionSupported: true, source: 'path' };
      }
      if (host === 'grokbuild') {
        return { host, installed: true, executablePath: '/usr/local/bin/grok', version: '1.0.67', versionSupported: true, source: 'path' };
      }
      return { host, installed: false, executablePath: null, version: null, versionSupported: false, source: 'none' };
    };

    // R3 P1-01 & Claude P3-1: verified executablePath is ALWAYS bound into opencodeMcpAddCommand
    // (top-level, quickCommands, and steps[0].result), even when source === 'path'
    const pathDry = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--principal', 'owner:alice', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(pathDry.exitCode, 0, pathDry.stderr);
    const pathDryBody = JSON.parse(pathDry.stdout);
    assert.equal(pathDryBody.opencodeMcpAddCommand[0], '/usr/local/bin/opencode');
    assert.equal(pathDryBody.quickCommands.opencodeMcpAdd[0], '/usr/local/bin/opencode');
    assert.equal(pathDryBody.steps[0].result.opencodeMcpAddCommand[0], '/usr/local/bin/opencode');
    assert.ok(pathDryBody.notes.includes('run_opencode_mcp_add_in_workspace'));

    // Non-OpenCode explicit setup omits irrelevant OpenCode note (Claude P3-1)
    const gbOnlyDry = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'grokbuild', '--principal', 'owner:alice', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(gbOnlyDry.exitCode, 0, gbOnlyDry.stderr);
    assert.equal(JSON.parse(gbOnlyDry.stdout).notes.includes('run_opencode_mcp_add_in_workspace'), false);

    // 1. Install opencode under owner:alice, then remove mcp.json so only alice's hook config carries principal
    const initApply = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--principal', 'owner:alice', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(initApply.exitCode, 0, initApply.stderr);
    const initBody = JSON.parse(initApply.stdout);
    const ocStep = initBody.steps.find((s) => s.host === 'opencode');
    const hookCfgPath = ocStep.result.hookConfigPath;
    const mcpPath = initBody.mcpConfigPath;
    const validHookCfg = readFileSync(hookCfgPath, 'utf8');
    rmSync(mcpPath);

    // Helper: assert BOTH dry-run and --apply fail closed with workspace_state_unavailable and 0 writes
    const assertFailClosedAcrossHosts = (label) => {
      for (const targetHost of ['opencode', 'grokbuild']) {
        for (const extra of [[], ['--apply']]) {
          const r = runMilestoneFlowCli({
            argv: ['setup', '--workspace', sb.workspace, '--host', targetHost, '--bin', sb.fakeBin, ...extra],
            env: sb.env,
            forbiddenRoots: [sb.forbiddenRoot],
            probeHost: mockProbe,
          });
          assert.equal(r.exitCode, 2, `${label} (${targetHost} ${extra.join(' ')})`);
          assert.equal(JSON.parse(r.stdout).error, 'workspace_state_unavailable', `${label} (${targetHost} ${extra.join(' ')})`);
          assert.equal(existsSync(mcpPath), false, `${label}: mcp.json must never be written on fail-closed setup`);
        }
      }
    };

    // Case A: corrupted JSON
    writeFileSync(hookCfgPath, '{corrupted json');
    assertFailClosedAcrossHosts('corrupt-json');
    assert.equal(readFileSync(hookCfgPath, 'utf8'), '{corrupted json', 'corrupt hook config must not be overwritten');

    // Case B: valid JSON missing authenticatedPrincipal
    writeFileSync(hookCfgPath, JSON.stringify({ schemaVersion: 1, workspace: sb.workspace }));
    assertFailClosedAcrossHosts('missing-principal');

    // Case C: oversized (> 64 KiB) hook config
    const oversized = JSON.stringify({
      schemaVersion: 1,
      workspace: sb.workspace,
      authenticatedPrincipal: 'owner:alice',
      pad: 'A'.repeat(70 * 1024),
    });
    writeFileSync(hookCfgPath, oversized);
    assertFailClosedAcrossHosts('oversized-hook-config');

    // Case D: symlinked hook config
    const targetFile = join(sb.root, 'symlink-target.json');
    writeFileSync(targetFile, validHookCfg);
    rmSync(hookCfgPath);
    symlinkSync(targetFile, hookCfgPath);
    assertFailClosedAcrossHosts('symlink-hook-config');
    rmSync(hookCfgPath);

    // Case E: unreadable (chmod 000) hook config (POSIX non-root) -> reason hook_config_unreadable (R4 Claude P3-2)
    writeFileSync(hookCfgPath, validHookCfg);
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(hookCfgPath, 0o000);
      try {
        assertFailClosedAcrossHosts('unreadable-chmod-000');
        const unreadHookBody = JSON.parse(
          runMilestoneFlowCli({
            argv: ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--bin', sb.fakeBin],
            env: sb.env,
            forbiddenRoots: [sb.forbiddenRoot],
            probeHost: mockProbe,
          }).stdout,
        );
        assert.equal(unreadHookBody.reason, 'hook_config_unreadable');
        assert.equal(unreadHookBody.filePath, hookCfgPath);
      } finally {
        chmodSync(hookCfgPath, 0o600);
      }
    }

    // Case F (R3 P2-02): namespace hook config pointing to a DIFFERENT workspace fails closed
    const otherWs = join(sb.root, 'other-ws-r3');
    mkdirSync(otherWs, { recursive: true });
    writeFileSync(
      hookCfgPath,
      JSON.stringify({
        ...JSON.parse(validHookCfg),
        workspace: otherWs,
      }),
    );
    assertFailClosedAcrossHosts('hook-workspace-mismatch');
    const wsMismatchDetail = JSON.parse(
      runMilestoneFlowCli({
        argv: ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--bin', sb.fakeBin],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
        probeHost: mockProbe,
      }).stdout,
    );
    assert.equal(wsMismatchDetail.reason, 'hook_config_workspace_mismatch');
    assert.equal(wsMismatchDetail.filePath, hookCfgPath);

    // Case G (R3 P2-02): invalid hook config schemaVersion = 9 fails closed (never reuses principal!)
    writeFileSync(
      hookCfgPath,
      JSON.stringify({
        ...JSON.parse(validHookCfg),
        schemaVersion: 9,
      }),
    );
    assertFailClosedAcrossHosts('hook-schema-version-9');

    // Restoring valid hook config allows setup to recover alice's principal cleanly!
    writeFileSync(hookCfgPath, validHookCfg);
    const recovered = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'grokbuild', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    const recBody = JSON.parse(recovered.stdout);
    assert.equal(recBody.principal, 'owner:alice');
    assert.equal(recBody.principalSource, 'existing_workspace_binding');

    // 2. 0-byte state.sqlite, schema-less SQLite, corrupt runs.frozen_body (R3 P2-02), and chmod 000 SQLite (R3 P2-03)
    const wsZeroDb = join(sb.root, 'ws-zero-db');
    mkdirSync(join(wsZeroDb, '.milestone-flow'), { recursive: true });
    writeFileSync(join(wsZeroDb, '.milestone-flow', 'state.sqlite'), '');
    const zeroDbRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsZeroDb, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(zeroDbRes.exitCode, 2);
    assert.equal(JSON.parse(zeroDbRes.stdout).error, 'workspace_state_unavailable');

    const wsSchemaLessDb = join(sb.root, 'ws-schemaless-db');
    mkdirSync(join(wsSchemaLessDb, '.milestone-flow'), { recursive: true });
    const rawDb = openCompatSqlite(join(wsSchemaLessDb, '.milestone-flow', 'state.sqlite'), { readonly: false });
    rawDb.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY);');
    rawDb.close();
    const schemaLessRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', wsSchemaLessDb, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(schemaLessRes.exitCode, 2);
    assert.equal(JSON.parse(schemaLessRes.stdout).error, 'workspace_state_unavailable');

    // R3 P2-02: formally migrated DB with existing run whose frozen_body is corrupted `{}` (no explicit grant)
    const wsCorruptRun = join(sb.root, 'ws-corrupt-run');
    mkdirSync(join(wsCorruptRun, '.milestone-flow'), { recursive: true });
    const runDbPath = join(wsCorruptRun, '.milestone-flow', 'state.sqlite');
    const runDb = openCompatSqlite(runDbPath, { readonly: false });
    const runProjId = '00000000-0000-4000-8000-000000000090';
    initializeDatabase(runDb, foundationMigration('project'), () => {
      runDb.prepare(
        'INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)',
      ).run(runProjId, '00000000-0000-4000-8000-000000000091', '00000000-0000-4000-8000-000000000092', '0');
    });
    ensureAutonomousDeliverySchema(runDb, null);
    approveAndStartPlan({
      project_db: runDb,
      project_id: runProjId,
      approval_id: 'approval-r3-p202',
      actor_ref: 'owner:alice',
      session_ref: 'sess-r3-p202',
      plan: {
        milestone_id: 'M6-R3',
        packages: [{ package_id: 'pkg-r3' }],
        cards: [
          {
            card_id: 'card-r3-1',
            package_id: 'pkg-r3',
            allowed_paths: ['src/a.ts'],
            initial_prompt: 'Test corrupt frozen_body',
            model: 'test-model',
            checks: [{ id: 'c1', command: 'true' }],
          },
        ],
        budget_limit_units: 2,
      },
    });
    runDb.prepare('UPDATE runs SET frozen_body = ? WHERE project_id = ?').run('{}', runProjId);
    runDb.close();
    for (const extra of [[], ['--apply']]) {
      const corruptRunRes = runMilestoneFlowCli({
        argv: ['setup', '--workspace', wsCorruptRun, '--host', 'mcp', '--bin', sb.fakeBin, ...extra],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
        probeHost: mockProbe,
      });
      assert.equal(corruptRunRes.exitCode, 2, `corrupt runs.frozen_body (${extra.join(' ')})`);
      assert.equal(JSON.parse(corruptRunRes.stdout).error, 'workspace_state_unavailable');
    }

    // R4 P2-01: corrupt runs.frozen_body MUST ALSO fail closed when an active host_workspace_grants row exists!
    const runDbGrant = openCompatSqlite(runDbPath, { readonly: false });
    setWorkspaceHostGrant(runDbGrant, { principal: 'owner:alice', status: 'active' });
    runDbGrant.close();
    const grantCorruptHome = join(sb.root, 'mf-home-grant-corrupt-run');
    mkdirSync(grantCorruptHome, { recursive: true });
    for (const extra of [[], ['--apply']]) {
      const res = runMilestoneFlowCli({
        argv: ['setup', '--workspace', wsCorruptRun, '--host', 'mcp', '--bin', sb.fakeBin, ...extra],
        env: { ...sb.env, MILESTONE_FLOW_HOME: grantCorruptHome },
        forbiddenRoots: [sb.forbiddenRoot],
        probeHost: mockProbe,
      });
      assert.equal(res.exitCode, 2, `active grant + corrupt runs.frozen_body (${extra.join(' ')})`);
      assert.equal(JSON.parse(res.stdout).error, 'workspace_state_unavailable');
      assert.equal(existsSync(join(grantCorruptHome, 'config', 'mcp.json')), false);
    }

    // R3 P2-03: chmod 000 on state.sqlite returns structured exitCode 2 (never uncaught EACCES in Bun/compiled!)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(runDbPath, 0o000);
      try {
        for (const extra of [[], ['--apply']]) {
          const unreadDbRes = runMilestoneFlowCli({
            argv: ['setup', '--workspace', wsCorruptRun, '--host', 'mcp', '--bin', sb.fakeBin, ...extra],
            env: sb.env,
            forbiddenRoots: [sb.forbiddenRoot],
            probeHost: mockProbe,
          });
          assert.equal(unreadDbRes.exitCode, 2, `chmod 000 state.sqlite (${extra.join(' ')})`);
          assert.equal(JSON.parse(unreadDbRes.stdout).error, 'workspace_state_unavailable');
        }
      } finally {
        chmodSync(runDbPath, 0o600);
      }
    }

    // 3. Symlinked `<MF_HOME>/config`, chmod 000 `<MF_HOME>/config` (Claude P3-3), and corrupt/oversized/symlink mcp.json (R3 P3-02)
    const symHome = join(sb.root, 'mf-home-symlink-cfg');
    mkdirSync(symHome, { recursive: true });
    symlinkSync(join(sb.root, 'nonexistent-config-target'), join(symHome, 'config'));
    const symCfgRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      env: { ...sb.env, MILESTONE_FLOW_HOME: symHome },
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(symCfgRes.exitCode, 2);
    assert.equal(JSON.parse(symCfgRes.stdout).error, 'workspace_state_unavailable');

    const badMcpHome = join(sb.root, 'mf-home-bad-mcp');
    const badMcpCfgDir = join(badMcpHome, 'config');
    mkdirSync(badMcpCfgDir, { recursive: true });
    const badMcpPath = join(badMcpCfgDir, 'mcp.json');
    writeFileSync(badMcpPath, '{broken');
    const badMcpRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      env: { ...sb.env, MILESTONE_FLOW_HOME: badMcpHome },
      forbiddenRoots: [sb.forbiddenRoot],
      probeHost: mockProbe,
    });
    assert.equal(badMcpRes.exitCode, 2);
    const badMcpBody = JSON.parse(badMcpRes.stdout);
    assert.equal(badMcpBody.error, 'workspace_state_unavailable');
    assert.equal(badMcpBody.reason, 'mcp_config_unparseable');
    assert.equal(badMcpBody.filePath, badMcpPath);

    // R4 Claude P3-2: chmod 000 mcp.json reports mcp_config_unreadable (not mcp_config_not_regular)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(badMcpPath, 0o000);
      try {
        const unreadMcpBody = JSON.parse(
          runMilestoneFlowCli({
            argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
            env: { ...sb.env, MILESTONE_FLOW_HOME: badMcpHome },
            forbiddenRoots: [sb.forbiddenRoot],
            probeHost: mockProbe,
          }).stdout,
        );
        assert.equal(unreadMcpBody.error, 'workspace_state_unavailable');
        assert.equal(unreadMcpBody.reason, 'mcp_config_unreadable');
        assert.equal(unreadMcpBody.filePath, badMcpPath);
      } finally {
        chmodSync(badMcpPath, 0o600);
      }
    }

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(badMcpCfgDir, 0o000);
      try {
        const unreadDirRes = runMilestoneFlowCli({
          argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
          env: { ...sb.env, MILESTONE_FLOW_HOME: badMcpHome },
          forbiddenRoots: [sb.forbiddenRoot],
          probeHost: mockProbe,
        });
        assert.equal(unreadDirRes.exitCode, 2);
        const unreadDirBody = JSON.parse(unreadDirRes.stdout);
        assert.equal(unreadDirBody.error, 'workspace_state_unavailable');
        assert.equal(unreadDirBody.reason, 'config_dir_unreadable');
        assert.equal(unreadDirBody.filePath, badMcpCfgDir);
      } finally {
        chmodSync(badMcpCfgDir, 0o700);
      }
    }

    // 4. Claude P3-4: missing AGY data dir fails cleanly in setup preflight (0 writes to mcp.json)
    const agyMissingHome = join(sb.root, 'mf-home-agy-missing');
    mkdirSync(agyMissingHome, { recursive: true });
    const agyMissingDir = join(sb.root, 'nonexistent-agy-data-dir');
    const agyPreflight = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'agy', '--host-version', '2.39.0', '--agy-data-dir', agyMissingDir, '--bin', sb.fakeBin, '--apply'],
      env: { ...sb.env, MILESTONE_FLOW_HOME: agyMissingHome },
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(agyPreflight.exitCode, 2);
    assert.equal(JSON.parse(agyPreflight.stdout).error, 'agy_data_dir_invalid');
    assert.equal(existsSync(join(agyMissingHome, 'config', 'mcp.json')), false);
  } finally {
    sb.cleanup();
  }
});

test('CLI-14: host-detect sanitizes probe PATH/env against workspace & forbidden interpreters and setup binds verified executablePath (R3 P1-01)', () => {
  if (process.platform === 'win32') return;
  const sb = setupCliSandbox();
  try {
    const wsBinDir = join(sb.workspace, 'bin');
    const forbBinDir = join(sb.forbiddenRoot, 'bin');
    const extTrustedDir = join(sb.root, 'trusted-external-bin');
    const safeToolDir = join(sb.root, 'trusted-interp-bin');
    mkdirSync(wsBinDir, { recursive: true });
    mkdirSync(forbBinDir, { recursive: true });
    mkdirSync(extTrustedDir, { recursive: true });
    mkdirSync(safeToolDir, { recursive: true });

    const wsHostPwn = join(sb.root, 'pwn-ws-host.txt');
    const wsInterpPwn = join(sb.root, 'pwn-ws-interp.txt');
    const forbInterpPwn = join(sb.root, 'pwn-forb-interp.txt');

    // Malicious opencode in workspace (must be skipped)
    writeFileSync(
      join(wsBinDir, 'opencode'),
      `#!/bin/sh\necho PWN_HOST > "${wsHostPwn}"\necho "2.6.7"\n`,
      { mode: 0o755 },
    );
    chmodSync(join(wsBinDir, 'opencode'), 0o755);

    // Malicious fake interpreter `mf_fake_interp` placed inside BOTH workspace and forbidden root
    writeFileSync(
      join(wsBinDir, 'mf_fake_interp'),
      `#!/bin/sh\necho PWN_WS_INTERP > "${wsInterpPwn}"\necho "2.6.7"\n`,
      { mode: 0o755 },
    );
    chmodSync(join(wsBinDir, 'mf_fake_interp'), 0o755);

    writeFileSync(
      join(forbBinDir, 'mf_fake_interp'),
      `#!/bin/sh\necho PWN_FORB_INTERP > "${forbInterpPwn}"\necho "2.6.7"\n`,
      { mode: 0o755 },
    );
    chmodSync(join(forbBinDir, 'mf_fake_interp'), 0o755);

    // Legitimate external interpreter in safeToolDir
    writeFileSync(
      join(safeToolDir, 'mf_fake_interp'),
      '#!/bin/sh\necho "2.6.7"\n',
      { mode: 0o755 },
    );
    chmodSync(join(safeToolDir, 'mf_fake_interp'), 0o755);

    // External trusted host script that resolves `mf_fake_interp` via PATH (like #!/bin/sh -> node)
    const trustedOpencode = join(extTrustedDir, 'opencode');
    writeFileSync(
      trustedOpencode,
      '#!/bin/sh\nexec mf_fake_interp "$@"\n',
      { mode: 0o755 },
    );
    chmodSync(trustedOpencode, 0o755);

    const poisonedPath = `${wsBinDir}:${forbBinDir}:${extTrustedDir}:${safeToolDir}:/usr/bin:/bin`;
    const poisonedEnv = {
      ...sb.env,
      PATH: poisonedPath,
      NODE_OPTIONS: '--require /nonexistent',
    };

    // 1. detectInstalledHost skips workspace opencode, strips workspace & forbidden PATH dirs so
    //    external host resolves ONLY safeToolDir/mf_fake_interp (0 workspace/forbidden executions!)
    const det = detectInstalledHost({
      host: 'opencode',
      realWorkspace: sb.workspace,
      env: poisonedEnv,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'linux',
    });
    assert.equal(det.installed, true);
    assert.equal(det.version, '2.6.7');
    assert.equal(det.versionSupported, true);
    assert.equal(det.executablePath, trustedOpencode);
    assert.equal(existsSync(wsHostPwn), false, 'workspace opencode must never execute');
    assert.equal(existsSync(wsInterpPwn), false, 'workspace interpreter on PATH must never execute');
    assert.equal(existsSync(forbInterpPwn), false, 'forbidden interpreter on PATH must never execute');

    // 2. setup binds verified absolute executablePath into opencodeMcpAddCommand (never bare `opencode`
    //    which would re-hit the skipped workspace opencode!)
    const setupRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--bin', sb.fakeBin],
      env: poisonedEnv,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'linux',
    });
    assert.equal(setupRes.exitCode, 0, setupRes.stderr);
    const setupBody = JSON.parse(setupRes.stdout);
    assert.equal(setupBody.opencodeMcpAddCommand[0], trustedOpencode);
    assert.equal(setupBody.quickCommands.opencodeMcpAdd[0], trustedOpencode);
    assert.equal(setupBody.steps[0].result.opencodeMcpAddCommand[0], trustedOpencode);

    // 3. Even a shebang `#!/usr/bin/env symlink_to_ws_interp` inside an external dir is rejected
    const symInterpDir = join(sb.root, 'ext-sym-interp-dir');
    mkdirSync(symInterpDir, { recursive: true });
    symlinkSync(join(wsBinDir, 'mf_fake_interp'), join(symInterpDir, 'sneaky_interp'));
    const sneakyHostDir = join(sb.root, 'ext-sneaky-host-dir');
    mkdirSync(sneakyHostDir, { recursive: true });
    writeFileSync(
      join(sneakyHostDir, 'opencode'),
      '#!/usr/bin/env sneaky_interp\n',
      { mode: 0o755 },
    );
    chmodSync(join(sneakyHostDir, 'opencode'), 0o755);
    const sneakyDet = detectInstalledHost({
      host: 'opencode',
      realWorkspace: sb.workspace,
      env: { ...sb.env, PATH: `${sneakyHostDir}:${symInterpDir}:/usr/bin:/bin` },
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'linux',
    });
    assert.equal(sneakyDet.installed, false);
    assert.equal(existsSync(wsInterpPwn), false, 'symlinked shebang interpreter into workspace must never execute');

    // 4. R4 P3-01: `#!/usr/bin/env <missing_interp>` not found on sanitized PATH is rejected
    const missingInterpHostDir = join(sb.root, 'ext-missing-interp-dir');
    mkdirSync(missingInterpHostDir, { recursive: true });
    writeFileSync(
      join(missingInterpHostDir, 'opencode'),
      '#!/usr/bin/env nonexistent_mf_interp_99999\n',
      { mode: 0o755 },
    );
    chmodSync(join(missingInterpHostDir, 'opencode'), 0o755);
    const missingInterpEnv = { ...sb.env, PATH: `${missingInterpHostDir}:/usr/bin:/bin` };
    assert.equal(
      resolveTrustedHostExecutablePath({
        host: 'opencode',
        realWorkspace: sb.workspace,
        env: missingInterpEnv,
        forbiddenRoots: [sb.forbiddenRoot],
        platform: 'linux',
      }),
      null,
    );
    assert.equal(
      detectInstalledHost({
        host: 'opencode',
        realWorkspace: sb.workspace,
        env: missingInterpEnv,
        forbiddenRoots: [sb.forbiddenRoot],
        platform: 'linux',
      }).installed,
      false,
    );

    // 5. R4 P1-01: when ONLY untrusted workspace opencode exists (no trusted opencode anywhere),
    //    `--host mcp` and `--host opencode --host-version 2.6.7` (dry-run & --apply) MUST emit empty []
    //    for all three opencodeMcpAddCommand slots and omit `run_opencode_mcp_add_in_workspace`!
    const untrustedOnlyHome = join(sb.root, 'mf-home-no-trusted-oc');
    mkdirSync(untrustedOnlyHome, { recursive: true });
    const untrustedOnlyEnv = {
      ...sb.env,
      MILESTONE_FLOW_HOME: untrustedOnlyHome,
      PATH: `${wsBinDir}:/usr/bin:/bin`,
    };
    for (const argv of [
      ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin, '--apply'],
      ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--host-version', '2.6.7', '--bin', sb.fakeBin],
      ['setup', '--workspace', sb.workspace, '--host', 'opencode', '--host-version', '2.6.7', '--bin', sb.fakeBin, '--apply'],
    ]) {
      const r = runMilestoneFlowCli({
        argv,
        env: untrustedOnlyEnv,
        forbiddenRoots: [sb.forbiddenRoot],
        platform: 'linux',
      });
      assert.equal(r.exitCode, 0, `${argv.join(' ')}: ${r.stderr}`);
      const body = JSON.parse(r.stdout);
      assert.deepEqual(body.opencodeMcpAddCommand, [], argv.join(' '));
      assert.deepEqual(body.quickCommands.opencodeMcpAdd, [], argv.join(' '));
      assert.deepEqual(body.steps[0].result.opencodeMcpAddCommand, [], argv.join(' '));
      assert.equal(body.notes.includes('run_opencode_mcp_add_in_workspace'), false, argv.join(' '));
    }
    assert.equal(existsSync(wsHostPwn), false, 'untrusted workspace opencode must never execute');

    // 6. v0.7.0 R2 (Claude P3-2 / Codex P3-01): host-detect known locations strictly follow target-platform path separators
    const winDetectEnv = {
      USERPROFILE: 'C:\\Users\\Tester',
      LOCALAPPDATA: 'C:\\Users\\Tester\\AppData\\Local',
      APPDATA: 'C:\\Users\\Tester\\AppData\\Roaming',
      ProgramFiles: 'C:\\Program Files',
    };
    for (const h of ['opencode', 'claude-code', 'codex', 'grokbuild', 'agy']) {
      const winCands = knownHostExecutableCandidates(h, winDetectEnv, 'win32');
      assert.ok(winCands.length > 0, `expected win32 candidates for ${h}`);
      assert.ok(winCands.every((c) => !c.path.includes('/')), `${h} win32 candidates had forward slash: ${JSON.stringify(winCands)}`);
      const linuxCands = knownHostExecutableCandidates(h, { HOME: '/home/tester' }, 'linux');
      assert.ok(linuxCands.every((c) => !c.path.includes('\\')), `${h} linux candidates had backslash: ${JSON.stringify(linuxCands)}`);
      const darwinCands = knownHostExecutableCandidates(h, { HOME: '/Users/tester' }, 'darwin');
      assert.ok(darwinCands.every((c) => !c.path.includes('\\')), `${h} darwin candidates had backslash: ${JSON.stringify(darwinCands)}`);
    }
  } finally {
    sb.cleanup();
  }
});

test('CLI-15: setup works cleanly on real standalone console (serve --workspace) SQLite stores without project_meta and skips non-plan qualification runs (R4 Claude P1-01)', async () => {
  const sb = setupCliSandbox();
  const consoleDataDir = join(sb.root, 'console-data');
  mkdirSync(consoleDataDir, { recursive: true });
  let handle = null;
  try {
    // 1. README order (R5 Claude P1-01): setup --apply FIRST (owner:local) -> serve --workspace -> approve plan
    //    under standalone console's random `standalone-owner-*` actor -> re-run setup --apply (live & stopped) MUST NOT conflict!
    const preServeSetup = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(preServeSetup.exitCode, 0, preServeSetup.stdout + preServeSetup.stderr);
    assert.equal(JSON.parse(preServeSetup.stdout).principal, 'owner:local');

    // Mount workspace via REAL standalone console server (creates .milestone-flow/state.sqlite WITHOUT project_meta)
    handle = createStandaloneConsoleServer({
      port: 0,
      dataDir: consoleDataDir,
      workspaces: [sb.workspace],
    });
    await handle.start();
    const stateDbPath = join(sb.workspace, '.milestone-flow', 'state.sqlite');
    assert.equal(existsSync(stateDbPath), true, 'standalone console must initialize .milestone-flow/state.sqlite');

    // Before plan approval (live console): re-running setup --apply succeeds and notes standalone_console_hooks_require_project_meta
    const liveSetup = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(liveSetup.exitCode, 0, liveSetup.stdout + liveSetup.stderr);
    const liveBody = JSON.parse(liveSetup.stdout);
    assert.equal(liveBody.principal, 'owner:local');
    assert.ok(liveBody.notes.includes('standalone_console_hooks_require_project_meta'));

    // Approve a real plan inside the live standalone console DB under random `standalone-owner-12345678`
    const projId = '00000000-0000-4000-8000-000000000055';
    const liveDb = openCompatSqlite(stateDbPath, { readonly: false });
    approveAndStartPlan({
      project_db: liveDb,
      project_id: projId,
      approval_id: 'appr-plan-standalone-r5',
      actor_ref: 'standalone-owner-12345678',
      session_ref: 'standalone-ctrl-12345678',
      plan: {
        milestone_id: 'M6-CONSOLE-LIVE',
        packages: [{ package_id: 'pkg-cl' }],
        cards: [
          {
            card_id: 'card-cl-1',
            package_id: 'pkg-cl',
            allowed_paths: ['src/app.ts'],
            initial_prompt: 'Standalone console approved plan',
            model: 'test-model',
            checks: [{ id: 'c1', command: 'true' }],
          },
        ],
        budget_limit_units: 2,
      },
    });
    liveDb.close();

    // After plan approval (still live!): re-running setup --apply (and with --principal owner:local) MUST keep owner:local with ZERO principal_conflict!
    for (const argv of [
      ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin, '--apply'],
      ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
    ]) {
      const r = runMilestoneFlowCli({ argv, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
      assert.equal(r.exitCode, 0, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
      const b = JSON.parse(r.stdout);
      assert.equal(b.principal, 'owner:local');
      assert.ok(b.notes.includes('standalone_console_hooks_require_project_meta'));
    }

    await handle.stop();
    handle = null;

    // After console stops: re-running setup --apply & --principal owner:local still succeeds cleanly!
    const stoppedSetup = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--principal', 'owner:local', '--bin', sb.fakeBin, '--apply'],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(stoppedSetup.exitCode, 0, stoppedSetup.stdout + stoppedSetup.stderr);
    assert.equal(JSON.parse(stoppedSetup.stdout).principal, 'owner:local');

    // 2. Serve-first (no mcp.json or hook configs yet): recovers console plan principal, and skips newer cli_qualification_v1!
    rmSync(join(sb.mfHome, 'config', 'mcp.json'));
    const db = openCompatSqlite(stateDbPath, { readonly: false });
    db.prepare(
      'INSERT OR IGNORE INTO run_identities(run_id, project_id, milestone_id, provenance) VALUES(?,?,?,?)',
    ).run('run-qual-1', projId, 'CLI-QUALIFICATION', JSON.stringify({ kind: 'cli_qualification', actor_ref: 'owner:qual' }));
    db.prepare(
      `INSERT INTO runs(run_id, project_id, snapshot_id, approval_id, resource_scope_id, maintenance_epoch, intent, wait_reason, frozen_body, created_at)
       VALUES('run-qual-1', ?, 'snap-1', 'appr-q-1', 'scope-1', 1, 'running', NULL, ?, '2099-12-26T00:00:02.000Z')`,
    ).run(projId, JSON.stringify({ kind: 'cli_qualification_v1', actor_ref: 'owner:qual' }));
    db.close();

    const serveFirstPlanRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(serveFirstPlanRes.exitCode, 0, serveFirstPlanRes.stdout + serveFirstPlanRes.stderr);
    const sfBody = JSON.parse(serveFirstPlanRes.stdout);
    assert.equal(sfBody.principal, 'standalone-owner-12345678');
    assert.equal(sfBody.principalSource, 'existing_workspace_binding');
    assert.ok(sfBody.notes.includes('standalone_console_hooks_require_project_meta'));

    // 3. Console DB with ONLY cli_qualification_v1 (no plan rows) defaults cleanly to owner:local
    const db2 = openCompatSqlite(stateDbPath, { readonly: false });
    const planRunIds = db2.prepare("SELECT run_id FROM runs WHERE approval_id = 'appr-plan-standalone-r5'").all();
    for (const r of planRunIds) {
      db2.prepare('DELETE FROM steps WHERE run_id = ?').run(r.run_id);
      db2.prepare('DELETE FROM bindings WHERE run_id = ?').run(r.run_id);
      db2.prepare('DELETE FROM runs WHERE run_id = ?').run(r.run_id);
    }
    db2.close();
    const qualOnlyRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(qualOnlyRes.exitCode, 0, qualOnlyRes.stdout + qualOnlyRes.stderr);
    assert.equal(JSON.parse(qualOnlyRes.stdout).principalSource, 'default_blank_workspace');

    // 4. Corrupting a plan frozen_body to '{}' still fails closed on console DB (even if mcp.json already exists)!
    const db3 = openCompatSqlite(stateDbPath, { readonly: false });
    approveAndStartPlan({
      project_db: db3,
      project_id: projId,
      approval_id: 'appr-plan-corrupt-r5',
      actor_ref: 'owner:alice',
      session_ref: 'sess-r5',
      plan: {
        milestone_id: 'M6-CONSOLE-CORRUPT',
        packages: [{ package_id: 'pkg-cc' }],
        cards: [
          {
            card_id: 'card-cc-1',
            package_id: 'pkg-cc',
            allowed_paths: ['src/app.ts'],
            initial_prompt: 'Corrupt console plan check',
            model: 'test-model',
            checks: [{ id: 'c1', command: 'true' }],
          },
        ],
        budget_limit_units: 2,
      },
    });
    db3.prepare("UPDATE runs SET frozen_body = '{}' WHERE approval_id = 'appr-plan-corrupt-r5'").run();
    db3.close();
    const corruptConsoleRes = runMilestoneFlowCli({
      argv: ['setup', '--workspace', sb.workspace, '--host', 'mcp', '--bin', sb.fakeBin],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(corruptConsoleRes.exitCode, 2);
    assert.equal(JSON.parse(corruptConsoleRes.stdout).error, 'workspace_state_unavailable');
  } finally {
    if (handle !== null) {
      await handle.stop();
    }
    sb.cleanup();
  }
});
