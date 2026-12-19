import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { runMilestoneFlowCli } from '../../src/cli/main.ts';
import { createMilestoneFlowStdioMcpServer } from '../../src/mcp/stdio-server.ts';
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
    assert.equal(lines[0], 'milestone-flow 0.3.0');
    assert.ok(lines[1].startsWith('claude-code mf-claude-code-matrix-2026-12-10-v2: 2.1.340'));
    assert.ok(lines[2].startsWith('codex mf-codex-cli-matrix-2026-12-10-v2: 0.174.0-alpha.17'));
    assert.ok(lines[3].startsWith('agy mf-agy-matrix-2026-12-10-v2: 1.4.10, 2.39.0'));

    for (const badArgv of [
      [],
      ['unknown-cmd'],
      ['version', '--extra'],
      ['install', '--host', 'claude-code'],
      ['install', '--host', 'codex', '--workspace', sb.workspace, '--agy-data-dir', sb.agyDataDir],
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
    const badClaudeHook = runMilestoneFlowCli({
      argv: ['hook', 'claude-code', '--config', '/nonexistent/cfg.json'],
      stdinText: '{}',
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(badClaudeHook.exitCode, 0);
    assert.equal(badClaudeHook.stderr, '');
    assert.equal(badClaudeHook.stdout, '');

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
    assert.ok(pairErr.stderr.includes('doctor --host <claude-code|codex|agy|mcp> --workspace <W>'));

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
