import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildContainerRunArgs,
  buildSanitizedContainerEnv,
  buildWslContainerArgs,
  CONTAINER_REMOTE_OVERRIDE_ENV_KEYS,
  createWsl2ContainerExecutor,
  hasUntrustedContainerEnvOverride,
  isPinnedImageRef,
  isTrustedLocalEndpointUri,
  isValidCheckArgv,
  isValidContainerName,
  isValidHiddenSubdirName,
  isValidWslDistroName,
  parseWslListVerbose,
  prepareWorkspaceContainerMount,
  probeWsl2ContainerReadiness,
  redactContainerOutput,
  runHardenedContainerCheck,
  truncateUtf8,
  windowsPathToWslPath,
} from '../../src/platform/container/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..', '..');

const PINNED_IMG = `node:24-alpine@sha256:${'a'.repeat(64)}`;

test('M2-CONT-01: pinned image, argv, container name, endpoint URI validation, and zero RegExp constructors in src/platform/container/', () => {
  assert.equal(isPinnedImageRef(PINNED_IMG), true);
  assert.equal(isPinnedImageRef(`ghcr.io/org/runner@sha256:${'0123456789abcdef'.repeat(4)}`), true);
  assert.equal(isPinnedImageRef('node:24-alpine'), false);
  assert.equal(isPinnedImageRef(`node:24-alpine@sha256:${'A'.repeat(64)}`), false);
  assert.equal(isPinnedImageRef(`node:24-alpine@sha256:${'a'.repeat(63)}`), false);
  assert.equal(isPinnedImageRef(`-bad@sha256:${'a'.repeat(64)}`), false);
  assert.equal(isPinnedImageRef(`node:24 alpine@sha256:${'a'.repeat(64)}`), false);
  assert.equal(isPinnedImageRef(`node/../evil@sha256:${'a'.repeat(64)}`), false);

  assert.equal(isValidCheckArgv(['npm', 'test']), true);
  assert.equal(isValidCheckArgv([]), false);
  assert.equal(isValidCheckArgv(['-c', 'echo hi']), false);
  assert.equal(isValidCheckArgv(['node', 'bad\narg']), false);
  assert.equal(isValidCheckArgv(Array.from({ length: 33 }, () => 'a')), false);

  assert.equal(isValidContainerName('mf-check-01'), true);
  assert.equal(isValidContainerName('-leading'), false);
  assert.equal(isValidContainerName('UPPER'), false);
  assert.equal(isValidContainerName('bad_name'), false);

  assert.equal(isValidHiddenSubdirName('.milestone-flow'), true);
  assert.equal(isValidHiddenSubdirName('..'), false);
  assert.equal(isValidHiddenSubdirName('a/b'), false);
  assert.equal(isValidHiddenSubdirName('a,b'), false);

  assert.equal(isTrustedLocalEndpointUri('unix:///var/run/docker.sock'), true);
  assert.equal(isTrustedLocalEndpointUri('npipe:////./pipe/docker_engine'), true);
  assert.equal(isTrustedLocalEndpointUri('tcp://127.0.0.1:2375'), false);
  assert.equal(isTrustedLocalEndpointUri('ssh://user@host'), false);
  assert.equal(isTrustedLocalEndpointUri('unix:///var/../etc/docker.sock'), false);

  const dirtyEnv = { PATH: '/usr/bin', DOCKER_HOST: 'tcp://evil:2375', CONTAINER_HOST: 'ssh://evil' };
  assert.equal(hasUntrustedContainerEnvOverride(dirtyEnv), true);
  const cleanEnv = buildSanitizedContainerEnv(dirtyEnv);
  assert.equal(cleanEnv.PATH, '/usr/bin');
  for (const k of CONTAINER_REMOTE_OVERRIDE_ENV_KEYS) {
    assert.equal(cleanEnv[k], undefined);
  }

  for (const name of ['container-runner.ts', 'wsl2.ts', 'index.ts']) {
    const src = readFileSync(join(pkgRoot, 'src', 'platform', 'container', name), 'utf8');
    assert.equal(src.includes('RegExp('), false, `RegExp( forbidden in src/platform/container/${name}`);
  }
});

test('M2-CONT-02: buildContainerRunArgs requires branded verified mount, enforces hardened flags, and prepareWorkspaceContainerMount rejects unsafe paths', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-mount-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    const wsComma = join(tmp, 'ws,inject');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(ws, '.milestone-flow'), { recursive: true });
    mkdirSync(join(ws, '.git'), { recursive: true });
    mkdirSync(wsComma, { recursive: true });

    // Forged plain mount object without module-private brand MUST be rejected!
    assert.throws(
      () =>
        buildContainerRunArgs({
          runtime: 'docker',
          image: PINNED_IMG,
          mount: { ok: true, workspaceHostPath: ws, hiddenSubdirs: [] },
          argv: ['node', '--test'],
          timeoutMs: 10_000,
          containerName: 'mf-check-forged',
        }),
      /unverified_mount/,
    );

    const prep = prepareWorkspaceContainerMount(ws, {
      extraHiddenSubdirs: ['.git', 'nonexistent-optional'],
      env: { HOME: fakeHome },
    });
    assert.equal(prep.ok, true);
    assert.equal(prep.workspaceHostPath, ws);
    assert.deepEqual(prep.hiddenSubdirs, ['.milestone-flow', '.git']);

    // loopback_only rejected in buildContainerRunArgs too
    assert.throws(
      () =>
        buildContainerRunArgs({
          runtime: 'docker',
          networkPolicy: 'loopback_only',
          image: PINNED_IMG,
          mount: prep,
          argv: ['node', '--test'],
          timeoutMs: 10_000,
          containerName: 'mf-check-loop',
        }),
      /unsupported_network_policy/,
    );

    const args = buildContainerRunArgs({
      runtime: 'docker',
      image: PINNED_IMG,
      mount: prep,
      argv: ['node', '--test'],
      timeoutMs: 10_000,
      containerName: 'mf-check-test01',
    });
    assert.ok(args.includes('--rm'));
    assert.ok(args.includes('--init'));
    assert.ok(args.includes('--pull=never'));
    assert.ok(args.includes('--network=none'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    assert.ok(args.includes('--pids-limit=128'));
    assert.ok(args.includes('--memory=512m'));
    assert.ok(args.includes('--cpus=1'));
    assert.ok(args.includes('65534:65534'));
    assert.ok(args.includes(`type=bind,source=${ws},target=/workspace,readonly`));
    assert.ok(args.includes('type=tmpfs,destination=/workspace/.milestone-flow,readonly'));
    assert.ok(args.includes('type=tmpfs,destination=/workspace/.git,readonly'));

    assert.deepEqual(prepareWorkspaceContainerMount(fakeHome, { env: { HOME: fakeHome } }), {
      ok: false,
      reason: 'workspace_not_mountable',
    });
    assert.deepEqual(prepareWorkspaceContainerMount(tmp, { env: { HOME: fakeHome } }), {
      ok: false,
      reason: 'workspace_not_mountable',
    });
    assert.deepEqual(prepareWorkspaceContainerMount(wsComma, { env: { HOME: fakeHome } }), {
      ok: false,
      reason: 'workspace_not_mountable',
    });

    const wsBadMf = join(tmp, 'ws-bad-mf');
    mkdirSync(wsBadMf, { recursive: true });
    writeFileSync(join(wsBadMf, '.milestone-flow'), 'not a dir');
    assert.deepEqual(prepareWorkspaceContainerMount(wsBadMf, { env: { HOME: fakeHome } }), {
      ok: false,
      reason: 'workspace_not_mountable',
    });

    const wsSymMf = join(tmp, 'ws-sym-mf');
    const outsideDir = join(tmp, 'outside-state');
    mkdirSync(wsSymMf, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    let symlinkCreated = false;
    try {
      symlinkSync(outsideDir, join(wsSymMf, '.milestone-flow'), 'dir');
      symlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
    }
    if (symlinkCreated) {
      assert.deepEqual(prepareWorkspaceContainerMount(wsSymMf, { env: { HOME: fakeHome } }), {
        ok: false,
        reason: 'workspace_not_mountable',
      });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-CONT-03: runHardenedContainerCheck handles unavailable runtime, Podman local vs remote endpoints, exit 125, timeout+kill cleanup, UTF-8 truncation, and secret redaction', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-run-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(ws, '.milestone-flow'), { recursive: true });

    const baseReq = {
      runtime: 'podman',
      image: PINNED_IMG,
      workspacePath: ws,
      argv: ['node', '-v'],
      timeoutMs: 5000,
      containerName: 'mf-check-run01',
      env: { HOME: fakeHome },
    };

    // 1. Runtime daemon unavailable
    const unavail = runHardenedContainerCheck(baseReq, () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      spawnError: 'not_found',
    }));
    assert.deepEqual(unavail, { ok: false, reason: 'runtime_unavailable', cleanupConfirmed: true });

    // 2. Remote Podman SSH endpoint MUST fail closed as untrusted_endpoint
    const remotePodman = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'info') {
        return { status: 0, stdout: 'true|ssh://user@remote/run/podman.sock\n', stderr: '', timedOut: false, spawnError: null };
      }
      return { status: 0, stdout: '5.0.0\n', stderr: '', timedOut: false, spawnError: null };
    });
    assert.deepEqual(remotePodman, { ok: false, reason: 'untrusted_endpoint', cleanupConfirmed: true });

    // 3. Container start failed (exit 125) on local Podman
    let calls = [];
    const startFail = runHardenedContainerCheck(baseReq, (args) => {
      calls.push(args);
      if (args[0] === 'info') return { status: 0, stdout: 'false|/run/user/1000/podman/podman.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '5.0.0\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 125, stdout: '', stderr: 'image not found locally', timedOut: false, spawnError: null };
    });
    assert.deepEqual(startFail, { ok: false, reason: 'container_start_failed', cleanupConfirmed: true });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1].slice(0, 2), ['--remote=false', 'version']);
    assert.deepEqual(calls[2].slice(0, 2), ['--remote=false', 'run']);

    // 4. Timeout triggers explicit pinned `kill <containerName>` and reports cleanupConfirmed
    calls = [];
    const timedOut = runHardenedContainerCheck(baseReq, (args) => {
      calls.push(args);
      if (args[0] === 'info') return { status: 0, stdout: 'false|\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '5.0.0\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: 'partial', stderr: '', timedOut: true, spawnError: null };
      return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
    });
    assert.deepEqual(timedOut, { ok: false, reason: 'timeout', cleanupConfirmed: true });
    assert.deepEqual(calls[3], ['--remote=false', 'kill', 'mf-check-run01']);

    // 5. Success scrubs control chars, redacts secrets, and truncates safely on UTF-8 boundaries
    const fakeCtrl = ['mf-', 'ctrl-', '1234567890ab'].join('');
    const fakeEff = ['mf-', 'eff-', 'abcdefgh1234'].join('');
    const fakeSk = ['sk', '-', 'ant', '-', 'SecretTokenValue123456'].join('');
    const fakeBearer = ['Bearer ', 'tok_abcdefghijklm999'].join('');
    const fakePem = [
      '-----BEGIN ',
      'PRIVATE ',
      'KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END ',
      'PRIVATE ',
      'KEY-----',
    ].join('');
    const redacted = redactContainerOutput(
      `ok task-123456789012345678 ${fakeCtrl} ${fakeEff} ${fakeSk} ${fakeBearer}\n${fakePem}\ndone`,
    );
    assert.ok(redacted.includes('task-123456789012345678'), 'normal hyphenated words must not be corrupted');
    assert.equal(redacted.includes(fakeCtrl), false);
    assert.equal(redacted.includes(fakeEff), false);
    assert.equal(redacted.includes(fakeSk), false);
    assert.equal(redacted.includes('tok_abcdefghijklm999'), false);
    assert.equal(redacted.includes('MIIEvQIBADANBgkqhkiG9w0'), false);

    const okRes = runHardenedContainerCheck(
      { ...baseReq, maxOutputBytes: 24 },
      (args) => {
        if (args[0] === 'info') return { status: 0, stdout: 'false|\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '5.0.0\n', stderr: '', timedOut: false, spawnError: null };
        return {
          status: 0,
          stdout: `hello\x00world ${fakeCtrl} 中文测试字符`,
          stderr: '',
          timedOut: false,
          spawnError: null,
        };
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.truncated, true);
    assert.ok(Buffer.byteLength(okRes.outputExcerpt, 'utf8') <= 24);
    assert.equal(okRes.outputExcerpt.includes('\x00'), false);
    assert.equal(okRes.outputExcerpt.includes(fakeCtrl), false);

    const multibyteCut = truncateUtf8('你好世界', 7);
    assert.equal(multibyteCut.text, '你好');
    assert.equal(multibyteCut.truncated, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-CONT-04: WSL2 path translation, UTF-16LE distro table parsing, local endpoint check, and bridged container execution', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-wsl-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(ws, '.milestone-flow'), { recursive: true });

    assert.equal(windowsPathToWslPath('C:\\work\\dev\\my-repo'), '/mnt/c/work/dev/my-repo');
    assert.equal(windowsPathToWslPath('D:/work/app/'), '/mnt/d/work/app');
    assert.equal(windowsPathToWslPath('C:\\'), null);
    assert.equal(windowsPathToWslPath('C:/'), null);
    assert.equal(windowsPathToWslPath('C:relative\\repo'), null);
    assert.equal(windowsPathToWslPath('\\\\server\\share\\repo'), null);
    assert.equal(windowsPathToWslPath('C:\\work\\dev\\..\\escape'), null);
    assert.equal(windowsPathToWslPath('C:\\work\\dev\\a,b'), null);
    assert.equal(windowsPathToWslPath('C:\\work\\dev\\bad\npath'), null);
    assert.equal(windowsPathToWslPath('/already/posix'), null);

    assert.equal(isValidWslDistroName('Ubuntu-24.04'), true);
    assert.equal(isValidWslDistroName('-bad'), false);
    assert.equal(isValidWslDistroName('Ubuntu..evil'), false);
    assert.equal(isValidWslDistroName('Ubuntu;rm'), false);

    // UTF-16LE-style NUL-interleaved output from wsl.exe --list --verbose
    const rawTable = '  NAME              STATE           VERSION\r\n* Ubuntu-24.04      Running         2\r\n  Legacy-WSL1       Stopped         1\r\n';
    const utf16Like = rawTable.split('').join('\u0000');
    assert.deepEqual(parseWslListVerbose(utf16Like), [
      { name: 'Ubuntu-24.04', state: 'Running', version: 2, isDefault: true },
      { name: 'Legacy-WSL1', state: 'Stopped', version: 1, isDefault: false },
    ]);

    const wslArgs = buildWslContainerArgs({ distro: 'Ubuntu-24.04', runtime: 'docker', containerArgs: ['version'] });
    assert.deepEqual(wslArgs.slice(0, 4), ['-d', 'Ubuntu-24.04', '--', 'env']);
    assert.ok(wslArgs.includes('-u') && wslArgs.includes('DOCKER_HOST'));
    assert.deepEqual(wslArgs.slice(-2), ['docker', 'version']);

    // Readiness probe: WSL unavailable
    assert.deepEqual(
      probeWsl2ContainerReadiness({
        distro: 'Ubuntu-24.04',
        wslExecutor: () => ({ status: null, stdout: '', stderr: '', timedOut: false, spawnError: 'not_found' }),
      }),
      { available: false, reason: 'wsl_unavailable' },
    );

    // Readiness probe: missing distro
    assert.deepEqual(
      probeWsl2ContainerReadiness({
        distro: 'NoSuchDistro',
        wslExecutor: () => ({ status: 0, stdout: rawTable, stderr: '', timedOut: false, spawnError: null }),
      }),
      { available: false, reason: 'distro_not_found' },
    );

    // Readiness probe: remote TCP endpoint inside WSL2 MUST be rejected
    assert.deepEqual(
      probeWsl2ContainerReadiness({
        distro: 'Ubuntu-24.04',
        wslExecutor: (args) => {
          if (args.includes('--list')) return { status: 0, stdout: rawTable, stderr: '', timedOut: false, spawnError: null };
          if (args.includes('context')) return { status: 0, stdout: 'tcp://10.0.0.9:2375\n', stderr: '', timedOut: false, spawnError: null };
          return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
        },
      }),
      { available: false, reason: 'untrusted_endpoint_in_wsl' },
    );

    // Readiness probe + bridged hardened execution end-to-end
    const seenWslArgs = [];
    const fakeWslExec = (args) => {
      seenWslArgs.push(args);
      if (args.includes('--list')) {
        return { status: 0, stdout: utf16Like, stderr: '', timedOut: false, spawnError: null };
      }
      if (args.includes('context')) {
        return { status: 0, stdout: 'unix:///var/run/docker.sock\u0000\n', stderr: '', timedOut: false, spawnError: null };
      }
      if (args.includes('version')) {
        return { status: 0, stdout: '27.3.1\u0000\n', stderr: '', timedOut: false, spawnError: null };
      }
      return { status: 0, stdout: 'tests passed\n', stderr: '', timedOut: false, spawnError: null };
    };

    const ready = probeWsl2ContainerReadiness({ runtime: 'docker', wslExecutor: fakeWslExec });
    assert.deepEqual(ready, {
      available: true,
      runtime: 'docker',
      distro: 'Ubuntu-24.04',
      wslVersion: 2,
      endpoint: 'unix:///var/run/docker.sock',
      serverVersion: '27.3.1',
      targetHostArgvVerified: false,
    });
    // Version probe inside WSL2 MUST also pin -H <verifiedEndpoint>
    const wslVersionCall = seenWslArgs.find((a) => a.includes('version'));
    assert.ok(wslVersionCall, 'wsl version probe must run');
    const hIdx = wslVersionCall.indexOf('-H');
    assert.ok(hIdx > 0 && wslVersionCall[hIdx + 1] === 'unix:///var/run/docker.sock');

    const wslExecutor = createWsl2ContainerExecutor({ distro: ready.distro, runtime: 'docker', wslExecutor: fakeWslExec });
    const runRes = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        env: { HOME: fakeHome },
        argv: ['npm', 'test'],
        timeoutMs: 10_000,
        containerName: 'mf-wsl-check-01',
      },
      wslExecutor,
    );
    assert.equal(runRes.ok, true);
    assert.equal(runRes.exitCode, 0);
    assert.equal(runRes.outputExcerpt, 'tests passed\n');
    const runCall = seenWslArgs.at(-1);
    assert.deepEqual(runCall.slice(0, 4), ['-d', 'Ubuntu-24.04', '--', 'env']);
    assert.ok(runCall.includes('docker') && runCall.includes('-H') && runCall.includes('unix:///var/run/docker.sock') && runCall.includes('run'));
    assert.ok(runCall.includes(`type=bind,source=${ws},target=/workspace,readonly`));
    assert.ok(runCall.includes('type=tmpfs,destination=/workspace/.milestone-flow,readonly'));
    assert.ok(runCall.includes('--network=none'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-CONT-05: execution entry enforces mount prep and network policy, rejects remote endpoints and WSL1, and reports cleanupConfirmed', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-r2-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(ws, '.milestone-flow'), { recursive: true });

    // 1. P1-1: Passing workspacePath with .milestone-flow MUST auto-mask .milestone-flow even when caller omits hiddenSubdirs.
    const seenArgs = [];
    const okExec = (args) => {
      seenArgs.push(args);
      if (args[0] === 'context') {
        return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      }
      if (args.includes('version')) {
        return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
      }
      return { status: 0, stdout: 'ok\n', stderr: '', timedOut: false, spawnError: null };
    };
    const autoMasked = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-auto01',
        env: { HOME: fakeHome },
      },
      okExec,
    );
    assert.equal(autoMasked.ok, true);
    const runArgv = seenArgs.find((a) => a.includes('run'));
    assert.ok(runArgv, 'docker run must be invoked');
    assert.ok(
      runArgv.includes('type=tmpfs,destination=/workspace/.milestone-flow,readonly'),
      'execution entry MUST auto-mask .milestone-flow',
    );

    // 2. P1-1: loopback_only network policy MUST be explicitly rejected in container v1 before spawning anything.
    let spawnedForLoopback = 0;
    const loopRes = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        networkPolicy: 'loopback_only',
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-loop01',
        env: { HOME: fakeHome },
      },
      () => {
        spawnedForLoopback += 1;
        return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.equal(loopRes.ok, false);
    assert.equal(loopRes.reason, 'unsupported_network_policy');
    assert.equal(spawnedForLoopback, 0);

    // 3. P1-2: Remote TCP/SSH daemon endpoint or ambient DOCKER_HOST override MUST fail closed as untrusted_endpoint.
    const remoteCtx = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-rem01',
        env: { HOME: fakeHome },
      },
      (args) => {
        if (args[0] === 'context') {
          return { status: 0, stdout: 'tcp://10.0.0.5:2375\n', stderr: '', timedOut: false, spawnError: null };
        }
        return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.equal(remoteCtx.ok, false);
    assert.equal(remoteCtx.reason, 'untrusted_endpoint');

    let spawnedForEnvOverride = 0;
    const remoteEnv = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-rem02',
        env: { HOME: fakeHome, DOCKER_HOST: 'ssh://remote-host' },
      },
      () => {
        spawnedForEnvOverride += 1;
        return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.equal(remoteEnv.ok, false);
    assert.equal(remoteEnv.reason, 'untrusted_endpoint');
    assert.equal(spawnedForEnvOverride, 0);

    // 4. P1-2 (WSL2): Selected distro running WSL 1 MUST be rejected with wsl2_version_required.
    const wsl1Res = probeWsl2ContainerReadiness({
      distro: 'Legacy-Ubuntu',
      wslExecutor: (args) => {
        if (args.includes('--list')) {
          return {
            status: 0,
            stdout: '  NAME              STATE           VERSION\r\n* Ubuntu-24.04      Running         2\r\n  Legacy-Ubuntu     Running         1\r\n',
            stderr: '',
            timedOut: false,
            spawnError: null,
          };
        }
        return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
      },
    });
    assert.deepEqual(wsl1Res, { available: false, reason: 'wsl2_version_required' });

    // 5. P2-1: Timeout cleanup explicitly distinguishes cleanupConfirmed=false vs cleanupConfirmed=true.
    const unconfirmedTimeout = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-to01',
        env: { HOME: fakeHome },
      },
      (args) => {
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        return { status: 1, stdout: '', stderr: 'daemon timeout during kill', timedOut: false, spawnError: null };
      },
    );
    assert.deepEqual(unconfirmedTimeout, { ok: false, reason: 'timeout', cleanupConfirmed: false });

    const confirmedTimeout = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-to02',
        env: { HOME: fakeHome },
      },
      (args) => {
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        return { status: 0, stdout: 'mf-check-to02\n', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.deepEqual(confirmedTimeout, { ok: false, reason: 'timeout', cleanupConfirmed: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-CONT-06: WeakMap rejects shallow-copied mount forgery, pins verified endpoint across version/run/kill, and catches all exceptions cleanly', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-r3-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(ws, '.milestone-flow'), { recursive: true });

    // 1. P1-1: Shallow-copying a real verified mount object (which copies enumerable Symbol props!) MUST be rejected.
    const realPrep = prepareWorkspaceContainerMount(ws, { env: { HOME: fakeHome } });
    assert.equal(realPrep.ok, true);
    const clonedForgery = { ...realPrep, workspaceHostPath: '/etc' };
    assert.throws(
      () =>
        buildContainerRunArgs({
          runtime: 'docker',
          image: PINNED_IMG,
          mount: clonedForgery,
          argv: ['node', '-v'],
          timeoutMs: 5000,
          containerName: 'mf-check-clone01',
        }),
      /unverified_mount/,
    );

    // 2. P1-1: WSL2 target rejects non-Windows POSIX paths instead of accepting an arbitrary caller translator.
    if (process.platform !== 'win32') {
      assert.deepEqual(prepareWorkspaceContainerMount(ws, { target: 'wsl2', env: { HOME: fakeHome } }), {
        ok: false,
        reason: 'workspace_not_mountable',
      });
    }

    // 3. P1-2: Verified local Docker endpoint MUST be explicitly pinned via `-H <endpoint>` on version, run, AND timeout kill.
    const dockerCalls = [];
    const pinnedDockerTimeout = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-pin01',
        env: { HOME: fakeHome },
      },
      (args) => {
        dockerCalls.push(args);
        if (args[0] === 'context') {
          return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('version')) {
          return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('run')) {
          return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        }
        return { status: 0, stdout: 'mf-check-pin01\n', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.deepEqual(pinnedDockerTimeout, { ok: false, reason: 'timeout', cleanupConfirmed: true });
    assert.equal(dockerCalls.length, 4);
    assert.deepEqual(dockerCalls[1].slice(0, 3), ['-H', 'unix:///var/run/docker.sock', 'version']);
    assert.deepEqual(dockerCalls[2].slice(0, 3), ['-H', 'unix:///var/run/docker.sock', 'run']);
    assert.deepEqual(dockerCalls[3], ['-H', 'unix:///var/run/docker.sock', 'kill', 'mf-check-pin01']);

    // 4. P1-2 (Podman remote local socket): `--remote --url <endpoint>` pinned across version, run, and kill.
    const podmanCalls = [];
    const pinnedPodmanTimeout = runHardenedContainerCheck(
      {
        runtime: 'podman',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-pod01',
        env: { HOME: fakeHome },
      },
      (args) => {
        podmanCalls.push(args);
        if (args[0] === 'info') {
          return { status: 0, stdout: 'true|unix:///run/user/1000/podman/podman.sock\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('version')) {
          return { status: 0, stdout: '5.0.0\n', stderr: '', timedOut: false, spawnError: null };
        }
        if (args.includes('run')) {
          return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
        }
        return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.deepEqual(pinnedPodmanTimeout, { ok: false, reason: 'timeout', cleanupConfirmed: true });
    assert.equal(podmanCalls.length, 4);
    assert.deepEqual(podmanCalls[1].slice(0, 4), ['--remote', '--url', 'unix:///run/user/1000/podman/podman.sock', 'version']);
    assert.deepEqual(podmanCalls[2].slice(0, 4), ['--remote', '--url', 'unix:///run/user/1000/podman/podman.sock', 'run']);
    assert.deepEqual(podmanCalls[3], ['--remote', '--url', 'unix:///run/user/1000/podman/podman.sock', 'kill', 'mf-check-pod01']);

    // 5. P2-1: Throwing getter pre-launch or throwing executor mid-run MUST return structured internal_error (never throw).
    const throwingReq = {
      get runtime() {
        throw new Error('boom_getter');
      },
    };
    const caughtPre = runHardenedContainerCheck(throwingReq);
    assert.deepEqual(caughtPre, { ok: false, reason: 'internal_error', cleanupConfirmed: true });

    const midRunKillCalls = [];
    const caughtMidRun = runHardenedContainerCheck(
      {
        runtime: 'docker',
        image: PINNED_IMG,
        workspacePath: ws,
        argv: ['node', '-v'],
        timeoutMs: 5000,
        containerName: 'mf-check-throw01',
        env: { HOME: fakeHome },
      },
      (args) => {
        if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('version')) return { status: 0, stdout: '27.3.1\n', stderr: '', timedOut: false, spawnError: null };
        if (args.includes('run')) throw new Error('unexpected_exec_crash');
        midRunKillCalls.push(args);
        return { status: 0, stdout: 'mf-check-throw01\n', stderr: '', timedOut: false, spawnError: null };
      },
    );
    assert.deepEqual(caughtMidRun, { ok: false, reason: 'internal_error', cleanupConfirmed: true });
    assert.deepEqual(midRunKillCalls, [['-H', 'unix:///var/run/docker.sock', 'kill', 'mf-check-throw01']]);

    // Object.create(realPrep) prototype forgery MUST also be rejected by WeakMap
    assert.throws(
      () =>
        buildContainerRunArgs({
          runtime: 'docker',
          image: PINNED_IMG,
          mount: Object.create(realPrep),
          argv: ['node', '-v'],
          timeoutMs: 5000,
          containerName: 'mf-check-proto01',
        }),
      /unverified_mount/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-CONT-07: timeout cleanup confirms absence via pinned rm -f and ps -a when --rm already reaped the container', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cont-r3-')));
  try {
    const fakeHome = join(tmp, 'home');
    const ws = join(tmp, 'workspace');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(ws, { recursive: true });

    const baseReq = {
      runtime: 'docker',
      image: PINNED_IMG,
      workspacePath: ws,
      argv: ['/bin/sh', '-c', 'sleep 30'],
      timeoutMs: 1500,
      containerName: 'mf-check-wsl-race01',
      env: { HOME: fakeHome },
    };

    // 1. WSL2/Docker --rm already reaped the container before `kill` ran -> kill/rm exit 1, ps -a confirms absence -> cleanupConfirmed: true
    const calls1 = [];
    const alreadyGone = runHardenedContainerCheck(baseReq, (args) => {
      calls1.push(args);
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill')) return { status: 1, stdout: '', stderr: 'Error response from daemon: No such container: mf-check-wsl-race01', timedOut: false, spawnError: null };
      if (args.includes('rm')) return { status: 1, stdout: '', stderr: 'Error response from daemon: No such container: mf-check-wsl-race01', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'other-service\ngitlab\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(alreadyGone, { ok: false, reason: 'timeout', cleanupConfirmed: true });
    assert.deepEqual(calls1[3], ['-H', 'unix:///var/run/docker.sock', 'kill', 'mf-check-wsl-race01']);
    assert.deepEqual(calls1[4], ['-H', 'unix:///var/run/docker.sock', 'rm', '-f', 'mf-check-wsl-race01']);
    assert.deepEqual(calls1[5], ['-H', 'unix:///var/run/docker.sock', 'ps', '-a', '--format', '{{.Names}}']);

    // 2. Container stuck in Created state -> kill exits 1, rm -f removes it and exits 0, ps -a confirms absence -> cleanupConfirmed: true
    const calls2 = [];
    const removedByRm = runHardenedContainerCheck(baseReq, (args) => {
      calls2.push(args);
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill')) return { status: 1, stdout: '', stderr: 'container is not running', timedOut: false, spawnError: null };
      if (args.includes('rm')) return { status: 0, stdout: 'mf-check-wsl-race01\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'other-service\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(removedByRm, { ok: false, reason: 'timeout', cleanupConfirmed: true });
    assert.deepEqual(calls2[5], ['-H', 'unix:///var/run/docker.sock', 'ps', '-a', '--format', '{{.Names}}']);

    // 3. Container STILL present in `ps -a` after failed kill & rm -f -> MUST remain cleanupConfirmed: false!
    const stillPresent = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill') || args.includes('rm')) return { status: 1, stdout: '', stderr: 'permission denied', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'gitlab\nmf-check-wsl-race01\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(stillPresent, { ok: false, reason: 'timeout', cleanupConfirmed: false });

    // 4. Daemon unreachable on kill, rm -f, and ps -a -> MUST remain cleanupConfirmed: false!
    const daemonDown = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      return { status: 1, stdout: '', stderr: 'cannot connect to daemon', timedOut: false, spawnError: null };
    });
    assert.deepEqual(daemonDown, { ok: false, reason: 'timeout', cleanupConfirmed: false });

    // 5. CRLF + leading `/` name prefix match MUST detect presence (cleanupConfirmed: false), while substring/prefix non-matches confirm absence.
    const crlfLeadingSlash = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill') || args.includes('rm')) return { status: 1, stdout: '', stderr: 'busy', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'other\r\n/mf-check-wsl-race01\r\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(crlfLeadingSlash, { ok: false, reason: 'timeout', cleanupConfirmed: false });

    const crlfSubstringOnly = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill') || args.includes('rm')) return { status: 1, stdout: '', stderr: 'No such container', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'mf-check-wsl-race011\r\nxmf-check-wsl-race01\r\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(crlfSubstringOnly, { ok: false, reason: 'timeout', cleanupConfirmed: true });

    // 6. Truncated ps output (status: null / ENOBUFS) MUST fail closed (cleanupConfirmed: false).
    const psEnobufs = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill') || args.includes('rm')) return { status: 1, stdout: '', stderr: 'busy', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOBUFS' };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(psEnobufs, { ok: false, reason: 'timeout', cleanupConfirmed: false });

    // 7. Comma-separated legacy --link aliases (`mf-check-wsl-race01,web/x`) and rm=0 with container still in ps -a MUST both fail closed!
    const commaLinkStillPresent = runHardenedContainerCheck(baseReq, (args) => {
      if (args[0] === 'context') return { status: 0, stdout: 'unix:///var/run/docker.sock\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('version')) return { status: 0, stdout: '29.7.2\n', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('run')) return { status: null, stdout: '', stderr: '', timedOut: true, spawnError: null };
      if (args.includes('kill')) return { status: 1, stdout: '', stderr: 'not running', timedOut: false, spawnError: null };
      if (args.includes('rm')) return { status: 0, stdout: '', stderr: '', timedOut: false, spawnError: null };
      if (args.includes('ps')) return { status: 0, stdout: 'mf-check-wsl-race01,web/x\n', stderr: '', timedOut: false, spawnError: null };
      return { status: 1, stdout: '', stderr: 'unexpected', timedOut: false, spawnError: null };
    });
    assert.deepEqual(commaLinkStillPresent, { ok: false, reason: 'timeout', cleanupConfirmed: false });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
