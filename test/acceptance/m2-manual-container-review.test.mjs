import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runIsolatedManualChecks } from '../../src/application/manual-decisions.ts';
import {
  materializeManualVerificationSnapshot,
  validateFrozenSnapshotSymlinks,
} from '../../src/application/manual-runtime.ts';
import { runMilestoneFlowCliAsync } from '../../src/cli/main.ts';
import { readSqliteViaConsistentSnapshot } from '../../src/application/workspace-occupancy.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, '..', '..');

const PINNED_IMG = `node@sha256:${'b'.repeat(64)}`;

function setupFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-man-cont-')));
  const home = join(root, 'home');
  const mfHome = join(root, 'mf-home');
  const controlRoot = join(mfHome, 'manual', 'ns-test');
  const ws = join(root, 'workspace');
  for (const d of [home, mfHome, controlRoot, ws]) {
    mkdirSync(d, { recursive: true });
  }
  const env = { HOME: home, USERPROFILE: home, MILESTONE_FLOW_HOME: mfHome };
  const frozenSnap = {
    candidate_digest: `sha256:${'1'.repeat(64)}`,
    verification_input_digest: `sha256:${'2'.repeat(64)}`,
    filesByPath: new Map([
      ['src/app.txt', { bytes: Buffer.from('hello-container\n', 'utf8'), mode: 0o600 }],
      ['scripts/run.sh', { bytes: Buffer.from('#!/bin/sh\nexit 0\n', 'utf8'), mode: 0o700 }],
    ]),
    dirsByPath: new Map([
      ['src', 0o700],
      ['scripts', 0o700],
    ]),
    symlinksByPath: new Map(),
  };
  return {
    root,
    home,
    mfHome,
    controlRoot,
    ws,
    env,
    frozenSnap,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('M2-MAN-CONT-01: Linux and Windows without pinned container image fail closed with 0 child processes and reject unpinned tags or loopback_only', async () => {
  const f = setupFixture();
  try {
    let calls = 0;
    const countingExec = () => {
      calls += 1;
      return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
    };

    for (const platform of ['linux', 'win32']) {
      const missing = await runIsolatedManualChecks({
        realWs: f.ws,
        manualControlRoot: f.controlRoot,
        mfHome: f.mfHome,
        env: f.env,
        frozenSnap: f.frozenSnap,
        checks: [{ id: 'c1', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
        platform,
        containerExecutor: countingExec,
      });
      assert.equal(missing.ok, false);
      assert.equal(missing.kind, 'preflight');
      assert.equal(missing.error, 'check_isolation_unavailable');
      assert.equal(missing.extra?.platform, platform);
      assert.equal(missing.extra?.reason, 'container_image_required');
    }

    // Unpinned tag rejected with 0 probes
    const unpinned = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'c1', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
      platform: 'linux',
      checkImage: 'node:24-slim',
      containerExecutor: countingExec,
    });
    assert.equal(unpinned.ok, false);
    assert.equal(unpinned.kind, 'preflight');
    assert.equal(unpinned.error, 'check_isolation_unavailable');
    assert.equal(unpinned.extra?.reason, 'invalid_container_image');

    // loopback_only rejected before container launch (0 probes)
    const loopback = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'net', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5, network_policy: 'loopback_only' }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: countingExec,
    });
    assert.equal(loopback.ok, false);
    assert.equal(loopback.kind, 'preflight');
    assert.equal(loopback.error, 'unsupported_network_policy');
    assert.equal(calls, 0, 'all preflight rejections must spawn 0 container commands');

    // CLI rejects --check-image combined with --changes
    const cliBad = await runMilestoneFlowCliAsync({
      argv: ['review', '--workspace', f.ws, '--principal', 'owner:local', '--changes', 'Fix it', '--check-image', PINNED_IMG],
      env: f.env,
    });
    assert.equal(cliBad.exitCode, 2);
  } finally {
    f.cleanup();
  }
});

test('M2-MAN-CONT-02: Linux Docker and Podman execute frozen snapshot checks with pinned endpoint, remapped /workspace path, and containerMountMode permissions', async () => {
  const f = setupFixture();
  try {
    const dockerCalls = [];
    const okDocker = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-ws', executable: join(f.ws, 'scripts/run.sh'), argv: ['--ok'], timeout_seconds: 10 }],
      platform: 'linux',
      planCheckRuntime: { container_image: PINNED_IMG, runtime: 'docker' },
      containerExecutor: (args) => {
        dockerCalls.push(args);
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '29.10.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) {
          assert.ok(args.includes('--pull=never'));
          assert.ok(args.includes('--network=none'));
          assert.ok(args.includes('--read-only'));
          assert.ok(args.includes('65534:65534'));
          const epIdx = args.indexOf('--entrypoint');
          assert.equal(args[epIdx + 1], '/workspace/scripts/run.sh');
          assert.equal(args[epIdx + 2], PINNED_IMG);
          assert.equal(args[epIdx + 3], '--ok');
          return { status: 0, stdout: 'container-check-passed\n', stderr: '', timedOut: false, spawnError: null };
        }
        return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
      },
    });
    assert.equal(okDocker.ok, true);
    assert.equal(okDocker.results.length, 1);
    assert.equal(okDocker.results[0].passed, true);
    assert.equal(okDocker.results[0].exit_code, 0);
    assert.equal(okDocker.results[0].sandbox_applied, true);
    assert.ok(okDocker.results[0].stdout_excerpt.includes('container-check-passed'));
    assert.equal(dockerCalls.length, 3);

    // Podman local mode with CLI --check-image override and nonzero check exit -> check_failed
    const podmanFail = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-fail', executable: '/bin/sh', argv: ['-c', 'exit 3'], timeout_seconds: 5 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      checkRuntime: 'podman',
      containerExecutor: (args) => {
        if (args[0] === 'info') return { status: 0, stdout: 'false|\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '5.2.0\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) return { status: 3, stdout: '', stderr: 'assertion failed\n', timedOut: false, spawnError: null };
        return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
      },
    });
    assert.equal(podmanFail.ok, false);
    assert.equal(podmanFail.kind, 'check_failed');
    assert.equal(podmanFail.timedOut, false);
    assert.equal(podmanFail.failedChecks[0].exit_code, 3);
  } finally {
    f.cleanup();
  }
});

test('M2-MAN-CONT-03: container timeout distinguishes confirmed cleanup (check_failed) from unconfirmed cleanup (check_isolation_unavailable) and rejects unsafe symlinks pre-probe', async () => {
  const f = setupFixture();
  try {
    // 1. Timeout with confirmed cleanup -> check_failed (timedOut: true)
    const timedOutClean = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-slow', executable: '/bin/sh', argv: ['-c', 'sleep 30'], timeout_seconds: 2 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: (args) => {
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '29.10.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        if (args.includes('kill')) return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
        return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
      },
    });
    assert.equal(timedOutClean.ok, false);
    assert.equal(timedOutClean.kind, 'check_failed');
    assert.equal(timedOutClean.timedOut, true);

    // 2. Timeout with unconfirmed cleanup -> check_isolation_unavailable / container_cleanup_unconfirmed
    const timedOutDirty = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-stuck', executable: '/bin/sh', argv: ['-c', 'sleep 30'], timeout_seconds: 2 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: (args) => {
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '29.10.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        return { status: 1, stdout: '', stderr: 'daemon unreachable', timedOut: false, spawnError: null };
      },
    });
    assert.equal(timedOutDirty.ok, false);
    assert.equal(timedOutDirty.kind, 'preflight');
    assert.equal(timedOutDirty.error, 'check_isolation_unavailable');
    assert.equal(timedOutDirty.extra?.reason, 'container_cleanup_unconfirmed');

    // 3. Unsafe escaping symlink rejected BEFORE probing Docker (0 container calls)
    let probeCalls = 0;
    const unsafeSnap = {
      ...f.frozenSnap,
      symlinksByPath: new Map([['escape', '/etc/passwd']]),
    };
    const badLink = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: unsafeSnap,
      checks: [{ id: 'chk-1', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: () => {
        probeCalls += 1;
        return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      },
    });
    assert.equal(badLink.ok, false);
    assert.equal(badLink.kind, 'preflight');
    assert.equal(badLink.error, 'check_snapshot_unsafe_symlink');
    assert.equal(probeCalls, 0);
  } finally {
    f.cleanup();
  }
});

test('M2-MAN-CONT-04: Windows WSL2 bridge fails closed with exact WSL2 diagnostics when WSL1 or daemon is unavailable', async () => {
  const f = setupFixture();
  try {
    // 1. WSL1 distro rejected
    const wsl1 = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-win', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
      platform: 'win32',
      checkImage: PINNED_IMG,
      wslExecutor: (args) => {
        if (args[0] === '--list') {
          return {
            status: 0,
            stdout: '  NAME      STATE           VERSION\r\n* Ubuntu    Running         1\r\n',
            stderr: '',
            timedOut: false,
            spawnError: null,
          };
        }
        return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
      },
    });
    assert.equal(wsl1.ok, false);
    assert.equal(wsl1.kind, 'preflight');
    assert.equal(wsl1.error, 'check_isolation_unavailable');
    assert.equal(wsl1.extra?.platform, 'win32');
    assert.equal(wsl1.extra?.reason, 'wsl2_version_required');

    // 2. WSL2 present, docker daemon missing inside guest -> runtime_unavailable_in_wsl
    const noDaemon = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-win', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
      platform: 'win32',
      checkImage: PINNED_IMG,
      wslExecutor: (args) => {
        if (args[0] === '--list') {
          return {
            status: 0,
            stdout: '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n',
            stderr: '',
            timedOut: false,
            spawnError: null,
          };
        }
        return { status: 1, stdout: '', stderr: 'permission denied /var/run/docker.sock', timedOut: false, spawnError: null };
      },
    });
    assert.equal(noDaemon.ok, false);
    assert.equal(noDaemon.kind, 'preflight');
    assert.equal(noDaemon.error, 'check_isolation_unavailable');
    assert.equal(noDaemon.extra?.platform, 'win32');
    assert.equal(noDaemon.extra?.reason, 'runtime_unavailable_in_wsl');

    // 3. Invalid --wsl-distro name rejected with 0 probes
    const badDistro = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-win', executable: '/bin/sh', argv: ['-c', 'true'], timeout_seconds: 5 }],
      platform: 'win32',
      checkImage: PINNED_IMG,
      wslDistro: '../bad',
    });
    assert.equal(badDistro.ok, false);
    assert.equal(badDistro.kind, 'preflight');
    assert.equal(badDistro.error, 'check_isolation_unavailable');
    assert.equal(badDistro.extra?.reason, 'invalid_distro');
  } finally {
    f.cleanup();
  }
});

test('M2-MAN-CONT-05: Windows drive/backslash paths remap to /workspace, 301s timeout clamps to 300s, and container receipts record exact isolation_mode', async () => {
  const f = setupFixture();
  try {
    // 1. Windows drive-letter + backslash path validation & remapping via real materializer & check runner
    const winRoot = 'C:\\Work\\repo';
    const winSnapOk = {
      candidate_digest: `sha256:${'3'.repeat(64)}`,
      verification_input_digest: `sha256:${'4'.repeat(64)}`,
      filesByPath: new Map([
        ['src/a.ts', { bytes: Buffer.from('export const a = 1;\n'), mode: 0o644 }],
        ['scripts/check.sh', { bytes: Buffer.from('#!/bin/sh\nexit 0\n'), mode: 0o755 }],
      ]),
      dirsByPath: new Map([['src', 0o755], ['sub', 0o755], ['scripts', 0o755]]),
      symlinksByPath: new Map([
        ['link-abs', 'C:\\Work\\repo\\src\\a.ts'],
        ['link-case', 'c:/work/REPO\\src\\a.ts'],
        ['sub/link-rel', '..\\src\\a.ts'],
      ]),
    };
    assert.deepEqual(validateFrozenSnapshotSymlinks(winRoot, winSnapOk), { ok: true });
    if (process.platform !== 'win32') {
      const matWin = materializeManualVerificationSnapshot(f.controlRoot, winRoot, winSnapOk, { containerMountMode: true });
      assert.equal(matWin.ok, true, JSON.stringify(matWin));
      try {
        assert.equal(readlinkSync(join(matWin.snapshotDir, 'link-abs')), '/workspace/src/a.ts');
        assert.equal(readlinkSync(join(matWin.snapshotDir, 'link-case')), '/workspace/src/a.ts');
        assert.equal(readlinkSync(join(matWin.snapshotDir, 'sub/link-rel')), '../src/a.ts');
      } finally {
        matWin.cleanup();
      }
    }
    let capturedWinEntrypoint = null;
    const winExecRes = await runIsolatedManualChecks({
      realWs: winRoot,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: {
        ...winSnapOk,
        symlinksByPath: new Map(), // keep Windows host test symlink-free
      },
      checks: [{ id: 'chk-win-ep', executable: 'C:\\Work\\repo\\scripts\\check.sh', argv: ['--ok'], timeout_seconds: 10 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: (args) => {
        if (args[0] === 'context') {
          return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('version')) {
          return { status: 0, stdout: '27.0.0\n', stderr: '', timedOut: false, spawnError: null };
        }
        const epIdx = args.indexOf('--entrypoint');
        if (epIdx >= 0) capturedWinEntrypoint = args[epIdx + 1];
        return { status: 0, stdout: 'ok\n', stderr: '', timedOut: false, spawnError: null };
      },
    });
    assert.equal(winExecRes.ok, true, JSON.stringify(winExecRes));
    assert.equal(capturedWinEntrypoint, '/workspace/scripts/check.sh');

    // Out-of-workspace Windows drive targets & traversals MUST be rejected
    for (const badTarget of [
      'C:\\Other\\secret.txt',
      'D:\\Work\\repo\\src\\a.ts',
      'C:\\Work\\repo\\sub\\..\\..\\outside.txt',
      '\\\\server\\share\\file.txt',
    ]) {
      const badRes = validateFrozenSnapshotSymlinks(winRoot, {
        filesByPath: winSnapOk.filesByPath,
        dirsByPath: winSnapOk.dirsByPath,
        symlinksByPath: new Map([['escape', badTarget]]),
      });
      assert.equal(badRes.ok, false, `must reject out-of-root Windows target ${badTarget}`);
    }

    // 2. timeout_seconds = 301 clamps to 300_000ms (CONTAINER_TIMEOUT_MAX_MS) instead of failing invalid_request
    let capturedRunTimeoutMs = null;
    const clampedRes = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-301', executable: '/bin/sh', argv: ['-c', 'echo ok'], timeout_seconds: 301 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: (args, opts) => {
        if (args[0] === 'context') {
          return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('version')) {
          return { status: 0, stdout: '27.0.0\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('run')) {
          capturedRunTimeoutMs = opts?.timeoutMs ?? null;
          return { status: 0, stdout: 'ok\n', stderr: '', timedOut: false, spawnError: null };
        }
        return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      },
    });
    assert.equal(clampedRes.ok, true, JSON.stringify(clampedRes));
    assert.equal(clampedRes.isolationMode, 'container_docker');
    assert.equal(capturedRunTimeoutMs, 300_000);

    // 2b. Failing container check (exit 3) also carries exact isolationMode: "container_docker"
    const failDirect = await runIsolatedManualChecks({
      realWs: f.ws,
      manualControlRoot: f.controlRoot,
      mfHome: f.mfHome,
      env: f.env,
      frozenSnap: f.frozenSnap,
      checks: [{ id: 'chk-fail-3', executable: '/bin/sh', argv: ['-c', 'exit 3'], timeout_seconds: 10 }],
      platform: 'linux',
      checkImage: PINNED_IMG,
      containerExecutor: (args) => {
        if (args[0] === 'context') {
          return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('version')) {
          return { status: 0, stdout: '27.0.0\n', stderr: '', timedOut: false, spawnError: null };
        }
        return { status: 3, stdout: 'boom\n', stderr: '', timedOut: false, spawnError: null };
      },
    });
    assert.equal(failDirect.ok, false);
    assert.equal(failDirect.kind, 'check_failed');
    assert.equal(failDirect.isolationMode, 'container_docker');

    // 3. On POSIX (with python3 PTY), exercise full real runManualReviewCommand fail (exit 3) & pass (exit 0)
    //    and verify BOTH persisted verification_receipts rows record isolation_mode === "container_docker"!
    if (process.platform !== 'win32') {
      const pyCheck = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
      if (pyCheck.status === 0) {
        const forbidden = join(f.root, 'forbidden');
        mkdirSync(forbidden, { recursive: true });
        mkdirSync(join(f.ws, 'src'), { recursive: true });
        writeFileSync(join(f.ws, 'src', 'item.ts'), 'export const v = 1;\n', 'utf8');
        const planPath = join(f.root, 'plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            milestone_id: 'M-CONT-REC',
            title: 'Container Receipt Check',
            goal: 'Verify isolation_mode persisted on pass and fail receipts',
            budget_limit_units: 4,
            check_runtime: { container_image: PINNED_IMG, runtime: 'docker' },
            packages: [{ package_id: 'pkg-1', title: 'Pkg 1' }],
            cards: [
              {
                card_id: 'C1',
                package_id: 'pkg-1',
                title: 'Card 1',
                allowed_paths: ['src/item.ts'],
                initial_prompt: 'Edit src/item.ts',
                model: 'offline',
                checks: [{ id: 'chk-c1', executable: '/bin/sh', argv: ['-c', 'echo ok'], timeout_seconds: 301 }],
              },
            ],
          }),
          'utf8',
        );

        const driverPath = join(f.root, 'pty-driver.mjs');
        const manualDecUrl = pathToFileURL(join(pkgRoot, 'src', 'application', 'manual-decisions.ts')).href;
        const cliMainUrl = pathToFileURL(join(pkgRoot, 'src', 'cli', 'main.ts')).href;
        const stdioUrl = pathToFileURL(join(pkgRoot, 'src', 'mcp', 'stdio-server.ts')).href;
        writeFileSync(
          driverPath,
          `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runManualInitCommand, runManualApproveCommand, runManualReviewCommand } from ${JSON.stringify(manualDecUrl)};
import { runMilestoneFlowCli } from ${JSON.stringify(cliMainUrl)};
import { createMilestoneFlowStdioMcpServer } from ${JSON.stringify(stdioUrl)};

const ws = ${JSON.stringify(f.ws)};
const mfHome = ${JSON.stringify(f.mfHome)};
const forbidden = ${JSON.stringify(forbidden)};
const planPath = ${JSON.stringify(planPath)};
const principal = 'owner:container-receipt';
const env = { HOME: ${JSON.stringify(f.home)}, MILESTONE_FLOW_HOME: mfHome };

const instMcp = runMilestoneFlowCli({
  argv: ['install', '--host', 'mcp', '--workspace', ws, '--principal', principal, '--bin', process.execPath, '--apply'],
  env,
  forbiddenRoots: [forbidden],
});
assert.equal(instMcp.exitCode, 0, instMcp.stdout + instMcp.stderr);

const initRes = runManualInitCommand({ workspace: ws, principal, apply: true, env, forbiddenRoots: [forbidden] });
assert.equal(initRes.exitCode, 0, initRes.stdout + initRes.stderr);

const appRes = runManualApproveCommand({ workspace: ws, principal, planPath, apply: true, env, forbiddenRoots: [forbidden] });
assert.equal(appRes.exitCode, 0, appRes.stdout + appRes.stderr);

const srv = createMilestoneFlowStdioMcpServer({
  configPath: join(mfHome, 'config', 'mcp.json'),
  workspace: ws,
  env,
  forbiddenRoots: [forbidden],
});
await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }));
const callTool = async (name, args) => {
  const raw = await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  const resp = JSON.parse(raw ?? '{}');
  return JSON.parse(resp?.result?.content?.[0]?.text ?? '{}');
};
const claimed = await callTool('mf_claim_card', { idempotency_key: 'idem-c1' });
assert.ok(claimed.attempt_id, JSON.stringify(claimed));
writeFileSync(join(ws, 'src', 'item.ts'), 'export const v = 2;\\n', 'utf8');
const submitted = await callTool('mf_submit_candidate', { attempt_id: claimed.attempt_id, scope_paths: ['src/item.ts'], summary: 'updated' });
assert.ok(submitted.candidate_digest, JSON.stringify(submitted));
const requested = await callTool('mf_request_review', {
  attempt_id: claimed.attempt_id,
  candidate_digest: submitted.candidate_digest,
});
assert.equal(requested.error, undefined, JSON.stringify(requested));

const makeMockDocker = (code) => (args) => {
  if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\\n', stderr: '', timedOut: false, spawnError: null };
  if (args.includes('version')) return { status: 0, stdout: '27.0.0\\n', stderr: '', timedOut: false, spawnError: null };
  return { status: code, stdout: code === 0 ? 'ok\\n' : 'boom\\n', stderr: '', timedOut: false, spawnError: null };
};

const failRev = await runManualReviewCommand({
  workspace: ws, principal, decision: 'pass', apply: true, platform: 'linux', env, forbiddenRoots: [forbidden],
  containerExecutor: makeMockDocker(3),
});
assert.equal(failRev.exitCode, 2, failRev.stdout);
assert.equal(JSON.parse(failRev.stdout).error, 'card_check_failed');

const passRev = await runManualReviewCommand({
  workspace: ws, principal, decision: 'pass', apply: true, platform: 'linux', env, forbiddenRoots: [forbidden],
  containerExecutor: makeMockDocker(0),
});
assert.equal(passRev.exitCode, 0, passRev.stdout + passRev.stderr);
console.log('PTY_CONTAINER_RECEIPT_OK');
`,
          'utf8',
        );

        const pyScript = `
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
proc = subprocess.Popen([sys.argv[1], sys.argv[2]], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
buf = b""
sent = 0
marker = b"Type 'yes' to confirm:"
while True:
  r, _, _ = select.select([master], [], [], 0.2)
  if r:
    try:
      chunk = os.read(master, 4096)
    except OSError:
      break
    if not chunk:
      break
    buf += chunk
    while buf.count(marker) > sent:
      os.write(master, b"yes\\n")
      sent += 1
  if proc.poll() is not None:
    while True:
      r2, _, _ = select.select([master], [], [], 0.05)
      if not r2:
        break
      try:
        c2 = os.read(master, 4096)
        if not c2:
          break
        buf += c2
      except OSError:
        break
    break
os.close(master)
sys.stdout.buffer.write(buf)
sys.exit(proc.wait())
`;
        const runPty = spawnSync('python3', ['-c', pyScript, process.execPath, driverPath], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: f.home, MILESTONE_FLOW_HOME: f.mfHome },
          timeout: 30_000,
        });
        assert.equal(runPty.status, 0, `PTY container review failed: ${runPty.stdout}\n${runPty.stderr}`);
        assert.ok(runPty.stdout.includes('PTY_CONTAINER_RECEIPT_OK'), runPty.stdout);

        const projDb = openCompatSqlite(join(f.ws, '.milestone-flow', 'state.sqlite'), { readonly: true });
        try {
          const rows = projDb
            .prepare('SELECT passed, summary FROM verification_receipts ORDER BY rowid ASC')
            .all();
          assert.equal(rows.length, 2, `expected 2 receipts (fail + pass), got ${rows.length}`);
          assert.equal(rows[0].passed, 0);
          assert.equal(JSON.parse(rows[0].summary).isolation_mode, 'container_docker');
          assert.equal(rows[1].passed, 1);
          assert.equal(JSON.parse(rows[1].summary).isolation_mode, 'container_docker');
        } finally {
          projDb.close();
        }
      }
    }

    // 4. Deterministic PERSIST_WAL snapshot positive + negative controls (both Node and Bun)
    {
      const srcDir = join(f.root, 'persist-wal-src');
      const snapDir = join(f.root, 'persist-wal-snap');
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(snapDir, { recursive: true });
      const srcDbPath = join(srcDir, 'state.sqlite');
      const snapDbPath = join(snapDir, 'state.sqlite');
      const liveDb = openCompatSqlite(srcDbPath);
      try {
        liveDb.pragma('journal_mode = WAL');
        liveDb.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES (42);');
        liveDb.prepare('PRAGMA wal_checkpoint(FULL)').get();
        // Copy live main DB + fully-backfilled -shm (mxFrame > 0, nBackfill === mxFrame) and pair with 0-byte -wal
        copyFileSync(srcDbPath, snapDbPath);
        copyFileSync(`${srcDbPath}-shm`, `${snapDbPath}-shm`);
        writeFileSync(`${snapDbPath}-wal`, Buffer.alloc(0));
      } finally {
        liveDb.close();
      }
      // Positive: fully-backfilled 0-byte -wal + matching -shm is accepted
      const posRes = readSqliteViaConsistentSnapshot(snapDbPath, (d) => d.prepare('SELECT x FROM t').get());
      assert.equal(posRes.ok, true, JSON.stringify(posRes));
      assert.equal(posRes.value.x, 42);

      // Negative A: 0-byte -wal with nBackfill < mxFrame (uncheckpointed frames missing) MUST be rejected
      const origShm = readFileSync(`${snapDbPath}-shm`);
      const unckptShm = Buffer.from(origShm);
      unckptShm.writeUInt32LE(0, 96);
      writeFileSync(`${snapDbPath}-shm`, unckptShm);
      const negUnckpt = readSqliteViaConsistentSnapshot(snapDbPath, () => true);
      assert.equal(negUnckpt.ok, false, JSON.stringify(negUnckpt));
      assert.equal(negUnckpt.reason, 'shm_expects_wal_frames', JSON.stringify(negUnckpt));

      // Negative B: missing -wal with non-zero -shm MUST be rejected even when nBackfill === mxFrame
      writeFileSync(`${snapDbPath}-shm`, origShm);
      unlinkSync(`${snapDbPath}-wal`);
      const negMissingWal = readSqliteViaConsistentSnapshot(snapDbPath, () => true);
      assert.equal(negMissingWal.ok, false, JSON.stringify(negMissingWal));
      assert.equal(negMissingWal.reason, 'shm_expects_wal_frames', JSON.stringify(negMissingWal));
    }
  } finally {
    f.cleanup();
  }
});
