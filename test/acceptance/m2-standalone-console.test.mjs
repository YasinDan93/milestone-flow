import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createRawHttpServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { terminateWindowsProcessTree } from '../../src/adapters/codex/codex-worker-parsing.ts';
import { createCliReviewerAdapter, wrapWindowsBatchCommand } from '../../src/adapters/reviewers/cli-reviewer-adapter.ts';
import { isAbsoluteCrossOsPath } from '../../src/adapters/reviewers/codex-reviewer-sandbox.ts';
import { drainDetachedProbeProcessGroup, verifyLocalProcessTreeSupervision } from '../../src/adapters/shared/cli-qualification-core.ts';
import {
  inspectProcessBirth,
  isPersistedOwnerPotentiallyAlive,
  matchesPersistedProcessIdentity,
} from '../../src/application/process-identity.ts';
import { composeIndependentReviewPrompt, verifyCandidate } from '../../src/application/verification.ts';
import { buildUpgradeGuide, detectCliRuntimeInfo } from '../../src/cli/install-channel.ts';
import { runInstallMcpCommand } from '../../src/cli/install.ts';
import { runMilestoneFlowCli, runMilestoneFlowCliAsync } from '../../src/cli/main.ts';
import { runServeCliProcess } from '../../src/cli/serve.ts';
import { MILESTONE_FLOW_CLI_VERSION } from '../../src/cli/version.ts';
import * as processContract from '../../src/platform/contracts/process.ts';
import { terminateCrossOsProcessTree } from '../../src/platform/isolation/reviewer-isolation.ts';
import { artifactName, hostTarget, runOssBuild } from '../../src/release/build.ts';
import { createStandaloneHttpApp } from '../../src/server/http-compat.ts';
import {
  createStandaloneConsoleServer,
  defaultStandaloneDataDir,
  getStandaloneConsoleStatus,
  installStandaloneDesktopLauncher,
  launchBrowserPairingUrlZeroArgv,
  openStandaloneConsole,
  restartStandaloneConsole,
  spawnDetachedStandaloneServe,
  stopStandaloneConsole,
} from '../../src/server/standalone-console.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function extractCookieValue(setCookieHeader, cookieName) {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader ?? '');
  assert.ok(raw.length > 0, `Expected Set-Cookie header for ${cookieName}`);
  const prefix = `${cookieName}=`;
  const idx = raw.indexOf(prefix);
  assert.ok(idx >= 0, `Expected ${prefix} in Set-Cookie: ${raw}`);
  const rest = raw.slice(idx + prefix.length);
  const semi = rest.indexOf(';');
  return decodeURIComponent(semi >= 0 ? rest.slice(0, semi) : rest);
}

function readControlToken(dataDir) {
  const doc = JSON.parse(readFileSync(join(dataDir, 'console-auth.json'), 'utf8'));
  const entry = Object.entries(doc.userInstallations).find(([, cred]) => cred.actor_kind === 'control');
  assert.ok(entry, 'Expected control credential in console-auth.json');
  return entry[0];
}

function makeInjectFetch(app, origin) {
  const host = new URL(origin).host;
  return async (input, init = {}) => {
    const u = new URL(typeof input === 'string' ? input : input.toString());
    const headers = { host };
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    const payload =
      typeof init.body === 'string' && init.body.length > 0
        ? JSON.parse(init.body)
        : undefined;
    const res = await app.inject({
      method: (init.method ?? 'GET').toUpperCase(),
      url: u.pathname + u.search,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });
    return {
      status: res.statusCode,
      async json() {
        return res.json();
      },
      async text() {
        return res.body;
      },
      headers: {
        get(name) {
          const val = res.headers[name.toLowerCase()];
          if (val === undefined) return null;
          return Array.isArray(val) ? val.join(', ') : String(val);
        },
      },
    };
  };
}

test('CONS-01: standalone HTTP server exposes health, built-in bilingual Web UI with 3-mode theme, and rejects mismatched Origin/Host', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-ui-')));
  const dataDir = join(tmp, 'data');
  const server = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  try {
    const started = await server.start();
    assert.ok(started.endpoint.startsWith('http://127.0.0.1:'));
    assert.equal(existsSync(join(dataDir, 'console-state.json')), true);
    assert.equal(existsSync(join(dataDir, 'console-auth.json')), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dataDir, 'console-auth.json')).mode & 0o777, 0o600);
    }

    const host = new URL(started.endpoint).host;
    const healthRes = await server.app.inject({ method: 'GET', url: '/api/v1/health', headers: { host } });
    assert.equal(healthRes.statusCode, 200);
    const health = healthRes.json();
    assert.equal(health.application, 'milestone-flow');
    assert.equal(health.mode, 'standalone');
    assert.equal(health.version, MILESTONE_FLOW_CLI_VERSION);

    const htmlRes = await server.app.inject({ method: 'GET', url: '/', headers: { host } });
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(String(htmlRes.headers['content-security-policy'] ?? '').includes("default-src 'self'"));
    assert.ok(htmlRes.body.includes('Milestone Flow'));

    const cssRes = await server.app.inject({ method: 'GET', url: '/assets/styles.css', headers: { host } });
    assert.equal(cssRes.statusCode, 200);
    assert.ok(cssRes.body.includes('data-theme="dark"'));
    assert.ok(cssRes.body.includes('prefers-color-scheme: dark'));

    const jsRes = await server.app.inject({ method: 'GET', url: '/assets/app.js', headers: { host } });
    assert.equal(jsRes.statusCode, 200);
    assert.ok(jsRes.body.toLowerCase().includes('x-mf-origin-key'));

    // Cross-origin request to static UI HTML MUST be rejected (403)
    const crossOriginRes = await server.app.inject({
      method: 'GET',
      url: '/',
      headers: { host, origin: 'http://127.0.0.1:3000' },
    });
    assert.equal(crossOriginRes.statusCode, 403);

    // Mismatched Host header MUST be rejected (403)
    const badHostRes = await server.app.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'evil.local:55556' },
    });
    assert.equal(badHostRes.statusCode, 403);

    // Unauthenticated API request MUST be rejected (403)
    const unauthApi = await server.app.inject({
      method: 'GET',
      url: '/api/v1/ui/session/current',
      headers: { host },
    });
    assert.equal(unauthApi.statusCode, 403);
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-02: port-bound two-factor cookie session resists cross-port hijack, persists across restart without plaintext secrets, and invalidates on control token rotation', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-sess-')));
  const dataDir = join(tmp, 'data');
  let server = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  let started = null;
  try {
    started = await server.start();
    const host = new URL(started.endpoint).host;

    // Verify openStandaloneConsole issues a valid loopback pairing code using console-auth.json & console-state.json
    const openRes = await openStandaloneConsole({
      dataDir,
      noOpen: true,
      fetchFn: makeInjectFetch(server.app, started.endpoint),
    });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.opened, false);
    assert.equal(openRes.endpoint, started.endpoint);

    // Bad flags to CLI `open` return exitCode 2
    const badOpenCli = await runMilestoneFlowCliAsync({
      argv: ['open', '--unknown-flag'],
      env: process.env,
    });
    assert.equal(badOpenCli.exitCode, 2);

    // Issue a real pairing code using control credential
    const ctrlToken = readControlToken(dataDir);
    const codeRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/host/ui-pairing-code',
      headers: { host, authorization: `Bearer ${ctrlToken}` },
      payload: {},
    });
    assert.equal(codeRes.statusCode, 200);
    const codeBody = await codeRes.json();
    const pairCode = codeBody.pairing_code;
    assert.ok(typeof pairCode === 'string' && pairCode.length >= 16);

    // Exchange pairing code for port-bound two-factor cookie session
    const pairRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/ui/session/pair',
      headers: { host, origin: started.endpoint },
      payload: { pairing_code: pairCode, session_mode: 'cookie' },
    });
    assert.equal(pairRes.statusCode, 200);
    const setCookie = pairRes.headers['set-cookie'];
    const setCookieStr = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '');
    assert.ok(setCookieStr.includes('HttpOnly') && setCookieStr.includes('SameSite=Strict'));
    const cookieVal = extractCookieValue(setCookie, 'mf_ui_session');
    const pairJson = pairRes.json();
    const originKey = pairJson.origin_key;
    const csrfToken = pairJson.csrf_token;
    assert.ok(typeof originKey === 'string' && originKey.length >= 32);
    assert.ok(typeof csrfToken === 'string' && csrfToken.length >= 16);

    // Cross-port hijack defense: cookie alone, cookie as Bearer, wrong origin_key, origin_key as Bearer ALL fail 403
    assert.equal(
      (await server.app.inject({
        method: 'GET',
        url: '/api/v1/ui/session/current',
        headers: { host, cookie: `mf_ui_session=${cookieVal}` },
      })).statusCode,
      403,
    );
    assert.equal(
      (await server.app.inject({
        method: 'GET',
        url: '/api/v1/ui/session/current',
        headers: { host, authorization: `Bearer ${cookieVal}` },
      })).statusCode,
      403,
    );
    assert.equal(
      (await server.app.inject({
        method: 'GET',
        url: '/api/v1/ui/session/current',
        headers: { host, authorization: `Bearer ${originKey}` },
      })).statusCode,
      403,
    );
    assert.equal(
      (await server.app.inject({
        method: 'GET',
        url: '/api/v1/ui/session/current',
        headers: { host, cookie: `mf_ui_session=${cookieVal}`, 'x-mf-origin-key': 'wrong-port-key' },
      })).statusCode,
      403,
    );

    // Both factors succeed
    const okCurrent = await server.app.inject({
      method: 'GET',
      url: '/api/v1/ui/session/current',
      headers: { host, cookie: `mf_ui_session=${cookieVal}`, 'x-mf-origin-key': originKey },
    });
    assert.equal(okCurrent.statusCode, 200);

    // Disk persistence file MUST NOT contain plaintext cookie, origin_key, or csrf_token
    const sessionFile = join(dataDir, 'ui-browser-sessions.json');
    assert.equal(existsSync(sessionFile), true);
    const rawOnDisk = readFileSync(sessionFile, 'utf8');
    assert.equal(rawOnDisk.includes(cookieVal), false);
    assert.equal(rawOnDisk.includes(originKey), false);
    assert.equal(rawOnDisk.includes(csrfToken), false);

    // Write with Origin + CSRF succeeds
    const localeWrite = await server.app.inject({
      method: 'POST',
      url: '/api/v1/ui/locale',
      headers: {
        host,
        cookie: `mf_ui_session=${cookieVal}`,
        'x-mf-origin-key': originKey,
        origin: started.endpoint,
        'x-csrf-token': csrfToken,
      },
      payload: { locale: 'en' },
    });
    assert.equal(localeWrite.statusCode, 200);

    // Restart server on the same port/dataDir: cookie + origin_key still works!
    const portNum = Number(new URL(started.endpoint).port);
    await server.stop();
    server = createStandaloneConsoleServer({
      dataDir,
      port: portNum,
      startRunner: false,
      probeAdaptersOnStart: false,
    });
    started = await server.start();
    const afterRestart = await server.app.inject({
      method: 'GET',
      url: '/api/v1/ui/session/current',
      headers: { host, cookie: `mf_ui_session=${cookieVal}`, 'x-mf-origin-key': originKey },
    });
    assert.equal(afterRestart.statusCode, 200);

    // Rotate control credential in console-auth.json -> delegated session immediately invalidated (403)!
    const authPath = join(dataDir, 'console-auth.json');
    const authDoc = JSON.parse(readFileSync(authPath, 'utf8'));
    const credObj = authDoc.userInstallations[ctrlToken];
    delete authDoc.userInstallations[ctrlToken];
    authDoc.userInstallations['mf-standalone-rotated-token-check'] = credObj;
    writeFileSync(authPath, JSON.stringify(authDoc, null, 2) + '\n', { mode: 0o600 });

    const afterRotate = await server.app.inject({
      method: 'GET',
      url: '/api/v1/ui/session/current',
      headers: { host, cookie: `mf_ui_session=${cookieVal}`, 'x-mf-origin-key': originKey },
    });
    assert.equal(afterRotate.statusCode, 403);
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-03: project registration, global vs project settings override, non-destructive removal, and manual-mode workspace refusal', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-proj-')));
  const dataDir = join(tmp, 'data');
  const wsNormal = join(tmp, 'ws-normal');
  const wsManual = join(tmp, 'ws-manual');
  mkdirSync(wsNormal, { recursive: true });
  mkdirSync(wsManual, { recursive: true });
  writeFileSync(join(wsNormal, 'keep-me.txt'), 'do-not-delete\n');

  // Mark wsManual as Manual Mode in its project SQLite so standalone console MUST refuse it
  mkdirSync(join(wsManual, '.milestone-flow'), { recursive: true, mode: 0o700 });
  const manualDb = openCompatSqlite(join(wsManual, '.milestone-flow', 'state.sqlite'));
  manualDb.exec(`
    CREATE TABLE project_mode (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      mode TEXT NOT NULL,
      manual_store_id TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO project_mode (singleton, mode, manual_store_id, created_at)
    VALUES (1, 'manual', 'manual-store-test-1', '2026-12-19T00:00:00.000Z');
  `);
  manualDb.close();

  const server = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  try {
    const started = await server.start();
    const host = new URL(started.endpoint).host;
    const ctrlToken = readControlToken(dataDir);
    const codeRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/host/ui-pairing-code',
      headers: { host, authorization: `Bearer ${ctrlToken}` },
      payload: {},
    });
    const { pairing_code: pairCode } = codeRes.json();
    const pairRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/ui/session/pair',
      headers: { host, origin: started.endpoint },
      payload: { pairing_code: pairCode, session_mode: 'cookie' },
    });
    const cookieVal = extractCookieValue(pairRes.headers['set-cookie'], 'mf_ui_session');
    const { origin_key: originKey, csrf_token: csrfToken } = pairRes.json();
    const writeHeaders = {
      host,
      cookie: `mf_ui_session=${cookieVal}`,
      'x-mf-origin-key': originKey,
      origin: started.endpoint,
      'x-csrf-token': csrfToken,
    };

    // Register normal workspace
    const regRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects/register',
      headers: writeHeaders,
      payload: { workspace_path: wsNormal, display_name: 'Demo Workspace' },
    });
    assert.equal(regRes.statusCode, 200);
    const regBody = regRes.json();
    assert.ok(typeof regBody.project_id === 'string' && regBody.project_id.length > 0);
    assert.equal(regBody.title, 'Demo Workspace');

    // Manual-mode workspace MUST be rejected with MANUAL_PROJECT_NOT_MANAGEABLE
    const manualRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects/register',
      headers: writeHeaders,
      payload: { workspace_path: wsManual },
    });
    assert.equal(manualRes.statusCode, 403);
    const manualErr = manualRes.json();
    assert.equal(manualErr.reason_code, 'MANUAL_PROJECT_NOT_MANAGEABLE');

    // Update machine default & project override
    const machineUpdate = await server.app.inject({
      method: 'POST',
      url: '/api/v1/settings/defaults',
      headers: writeHeaders,
      payload: { key: 'total_active_operations', value: 4 },
    });
    assert.equal(machineUpdate.statusCode, 200);

    const overrideUpdate = await server.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${regBody.project_id}/settings/override`,
      headers: writeHeaders,
      payload: { key: 'writing_attempts_per_project', value: 2 },
    });
    assert.equal(overrideUpdate.statusCode, 200);
    const projSettingsRes = await server.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${regBody.project_id}/settings`,
      headers: { host, cookie: `mf_ui_session=${cookieVal}`, 'x-mf-origin-key': originKey },
    });
    assert.equal(projSettingsRes.statusCode, 200);
    const projSettings = projSettingsRes.json();
    const byKey = Object.fromEntries(projSettings.resolved_fields.map((f) => [f.key, f]));
    assert.equal(byKey.total_active_operations.effective_value, 4);
    assert.equal(byKey.total_active_operations.origin, 'inherited');
    assert.equal(byKey.writing_attempts_per_project.effective_value, 2);
    assert.equal(byKey.writing_attempts_per_project.origin, 'project_override');
    assert.equal(projSettings.internal_review_seat.enabled, true);

    // Removing project from console MUST NOT delete local workspace files
    const rmRes = await server.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${regBody.project_id}/remove`,
      headers: writeHeaders,
      payload: {},
    });
    assert.equal(rmRes.statusCode, 200);
    assert.equal(readFileSync(join(wsNormal, 'keep-me.txt'), 'utf8'), 'do-not-delete\n');
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-04: zero-argv browser launcher never puts #pair= in process arguments across macOS, Linux, and Windows', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-open-')));
  const dataDir = join(tmp, 'data');
  mkdirSync(dataDir, { recursive: true });
  const secretPairingUrl = 'http://127.0.0.1:55556/#pair=secret-one-time-code-xyz';
  try {
    // macOS: osascript reads from stdin, never in argv
    let macCall = null;
    const macRes = launchBrowserPairingUrlZeroArgv(secretPairingUrl, {
      dataDir,
      platform: 'darwin',
      spawnFn: (cmd, args, opts) => {
        macCall = { cmd, args: [...args], input: opts.input };
        return { status: 0, stderr: '' };
      },
    });
    assert.equal(macRes.ok, true);
    assert.equal(macCall.cmd, '/usr/bin/osascript');
    assert.deepEqual(macCall.args, ['-']);
    assert.equal(macCall.args.join(' ').includes('#pair='), false);
    assert.ok(String(macCall.input).includes(secretPairingUrl));

    // Linux: xdg-open receives a 0600 local HTML trampoline path, never #pair= in argv
    let linuxCall = null;
    const linuxRes = launchBrowserPairingUrlZeroArgv(secretPairingUrl, {
      dataDir,
      platform: 'linux',
      spawnFn: (cmd, args) => {
        linuxCall = { cmd, args: [...args] };
        return { status: 0, stderr: '' };
      },
    });
    assert.equal(linuxRes.ok, true);
    assert.equal(linuxCall.cmd, 'xdg-open');
    assert.equal(linuxCall.args.join(' ').includes('#pair='), false);
    assert.equal(existsSync(linuxCall.args[0]), true);
    assert.ok(readFileSync(linuxCall.args[0], 'utf8').includes(secretPairingUrl));
    if (process.platform !== 'win32') {
      assert.equal(statSync(linuxCall.args[0]).mode & 0o777, 0o600);
    }

    // Windows: cmd /d /c start "" "%MF_OPEN_URL_FILE%" safely handles & without spaces, never #pair= in argv
    const winAmpDir = join(tmp, 'win&amp-data');
    mkdirSync(winAmpDir, { recursive: true });
    let winCall = null;
    const winRes = launchBrowserPairingUrlZeroArgv(secretPairingUrl, {
      dataDir: winAmpDir,
      platform: 'win32',
      spawnFn: (cmd, args, opts) => {
        winCall = { cmd, args: [...args], opts };
        return { status: 0, stderr: '' };
      },
    });
    assert.equal(winRes.ok, true);
    assert.equal(winCall.cmd, 'cmd');
    assert.equal(winCall.args.join(' ').includes('#pair='), false);
    assert.equal(winCall.args.join(' ').includes('&'), false);
    assert.equal(winCall.opts.windowsVerbatimArguments, true);
    assert.ok(typeof winCall.opts.env?.MF_OPEN_URL_FILE === 'string' && winCall.opts.env.MF_OPEN_URL_FILE.includes('win&amp-data'));
    assert.equal(existsSync(winCall.opts.env.MF_OPEN_URL_FILE), true);
    const winHtml = readFileSync(winCall.opts.env.MF_OPEN_URL_FILE, 'utf8');
    assert.ok(winHtml.includes('<noscript><meta http-equiv="refresh"'), 'meta refresh must be inside noscript to avoid double-redirect race');
    assert.ok(winHtml.includes('window.location.replace('));

    // Verify GET / permits top-level document navigation from Windows/Linux file:// trampoline
    // (`Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`)
    // while strictly blocking cross-site fetch, iframe, missing metadata, /assets/*, and /api/v1/ui/session/pair!
    const srv = createStandaloneConsoleServer({ dataDir, port: 0 });
    const started = await srv.start();
    try {
      const expectedHost = new URL(started.endpoint).host;
      const topNav = await srv.app.inject({
        method: 'GET',
        url: '/',
        headers: {
          host: expectedHost,
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      });
      assert.equal(topNav.statusCode, 200, topNav.body);
      assert.ok(topNav.body.includes('/assets/app.js'));

      const topNavNullOrigin = await srv.app.inject({
        method: 'GET',
        url: '/',
        headers: {
          host: expectedHost,
          origin: 'null',
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      });
      assert.equal(topNavNullOrigin.statusCode, 200, topNavNullOrigin.body);

      for (const [label, url, headers] of [
        ['cross-site fetch GET /', '/', { host: expectedHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }],
        ['cross-site iframe GET /', '/', { host: expectedHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }],
        ['cross-site bare GET /', '/', { host: expectedHost, 'sec-fetch-site': 'cross-site' }],
        ['cross-site evil Origin GET /', '/', { host: expectedHost, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
        ['cross-site Host mismatch GET /', '/', { host: 'evil.example:55556', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
        ['cross-site GET /assets/app.js', '/assets/app.js', { host: expectedHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
        ['cross-site GET /assets/styles.css', '/assets/styles.css', { host: expectedHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
      ]) {
        const denied = await srv.app.inject({ method: 'GET', url, headers });
        assert.equal(denied.statusCode, 403, `${label}: expected 403, got ${denied.statusCode}`);
      }

      const appJs = await srv.app.inject({ method: 'GET', url: '/assets/app.js', headers: { host: expectedHost } });
      assert.equal(appJs.statusCode, 200);
      assert.ok(appJs.body.includes("addEventListener('hashchange'"));
      assert.ok(appJs.body.includes('pairWithCode(code, { fromHash: true })'));
      assert.ok(appJs.body.includes('tryResumeSession({ preserveViewIfPaired: wasPaired })'));
      assert.ok(appJs.body.includes("const hostOrder = ['codex', 'claude', 'agy', 'opencode', 'grokbuild'];"));
      assert.ok(appJs.body.includes("const familyOrder = ['agy', 'codex', 'claude', 'opencode', 'grok'];"));
    } finally {
      await srv.stop();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-05: cross-OS install-launcher supports dry-run, --apply, MILESTONE_FLOW_HOME, UTF-8 .cmd, and refuses dangling symlinks', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-launcher-')));
  try {
    const fakeBin = join(tmp, 'bin', 'milestone-flow');

    // Verify MILESTONE_FLOW_HOME and MILESTONE_FLOW_STANDALONE_DIR precedence
    const customMfHome = join(tmp, 'custom-mf-home');
    assert.equal(
      defaultStandaloneDataDir({ HOME: tmp, MILESTONE_FLOW_HOME: customMfHome }),
      join(customMfHome, 'standalone'),
    );
    assert.equal(
      defaultStandaloneDataDir({
        HOME: tmp,
        MILESTONE_FLOW_HOME: customMfHome,
        MILESTONE_FLOW_STANDALONE_DIR: join(tmp, 'explicit-standalone'),
      }),
      join(tmp, 'explicit-standalone'),
    );
    const homeBinLauncher = installStandaloneDesktopLauncher({
      appDir: join(tmp, 'Apps', 'FromHome.app'),
      apply: false,
      platform: 'darwin',
      env: { HOME: tmp, MILESTONE_FLOW_HOME: customMfHome },
    });
    assert.equal(homeBinLauncher.bin_path, join(customMfHome, 'bin', 'milestone-flow'));

    // Dry-run via CLI writes nothing
    const macAppDir = join(tmp, 'Apps', 'Milestone Flow.app');
    const dryCli = runMilestoneFlowCli({
      argv: ['install-launcher', '--app-dir', macAppDir, '--bin', fakeBin],
      env: { ...process.env, HOME: tmp },
      platform: 'darwin',
    });
    assert.equal(dryCli.exitCode, 0, dryCli.stderr);
    assert.equal(JSON.parse(dryCli.stdout).dry_run, true);
    assert.equal(existsSync(macAppDir), false);

    // Apply on macOS
    const macApplied = installStandaloneDesktopLauncher({
      appDir: macAppDir,
      binPath: fakeBin,
      apply: true,
      platform: 'darwin',
      env: { HOME: tmp },
    });
    assert.equal(macApplied.dry_run, false);
    assert.equal(existsSync(macApplied.executable_path), true);
    const macScript = readFileSync(macApplied.executable_path, 'utf8');
    assert.ok(macScript.includes('display alert "Milestone Flow"'));

    // Apply on Linux (.desktop entry)
    const linuxDesktop = join(tmp, 'xdg', 'milestone-flow.desktop');
    const linuxApplied = installStandaloneDesktopLauncher({
      appDir: linuxDesktop,
      binPath: fakeBin,
      apply: true,
      platform: 'linux',
      env: { HOME: tmp },
    });
    assert.equal(existsSync(linuxApplied.target_path), true);
    assert.ok(readFileSync(linuxApplied.target_path, 'utf8').includes('[Desktop Entry]'));

    // Apply on Windows (.cmd launcher with UTF-8 codepage)
    const winDir = join(tmp, 'WinApp');
    const winApplied = installStandaloneDesktopLauncher({
      appDir: winDir,
      binPath: join(tmp, 'bin', 'milestone-flow.exe'),
      apply: true,
      platform: 'win32',
      env: { USERPROFILE: tmp, LOCALAPPDATA: join(tmp, 'LocalAppData') },
    });
    assert.equal(existsSync(winApplied.target_path), true);
    const winCmdText = readFileSync(winApplied.target_path, 'utf8');
    assert.ok(winCmdText.includes('@echo off'));
    assert.ok(winCmdText.includes('chcp 65001 >nul'));

    // Dangling symlink refusal (POSIX)
    if (process.platform !== 'win32') {
      const danglingTarget = join(tmp, 'dangling-app.app');
      symlinkSync(join(tmp, 'does-not-exist-target'), danglingTarget);
      assert.throws(
        () =>
          installStandaloneDesktopLauncher({
            appDir: danglingTarget,
            binPath: fakeBin,
            apply: true,
            platform: 'darwin',
            env: { HOME: tmp },
          }),
        /symlink/i,
      );
    }

    // Sanity check openStandaloneConsole refuses non-loopback endpoint
    await assert.rejects(
      () => openStandaloneConsole({ dataDir: tmp, endpoint: 'https://example.com', noOpen: true }),
      /loopback|auth/i,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-06: single-instance dataDir lock blocks concurrent consoles without clobbering active state and reclaims provably dead locks', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-lock-')));
  const dataDir = join(tmp, 'data');
  const serverA = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  const serverB = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  try {
    const startedA = await serverA.start();
    assert.equal(existsSync(join(dataDir, 'console.lock')), true);

    // Second instance on same dataDir MUST fail closed with CONSOLE_ALREADY_RUNNING
    await assert.rejects(
      () => serverB.start(),
      (err) => Boolean(err && err.reason_code === 'CONSOLE_ALREADY_RUNNING'),
    );
    await serverB.stop();

    // Instance A state, lock, and health MUST remain completely intact
    assert.equal(existsSync(join(dataDir, 'console-state.json')), true);
    assert.equal(existsSync(join(dataDir, 'console.lock')), true);
    const stateDoc = JSON.parse(readFileSync(join(dataDir, 'console-state.json'), 'utf8'));
    assert.equal(stateDoc.instance_id, startedA.instance_id);
    const healthA = await serverA.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: new URL(startedA.endpoint).host },
    });
    assert.equal(healthA.statusCode, 200);
    assert.equal(healthA.json().instance_id, startedA.instance_id);

    await serverA.stop();
    assert.equal(existsSync(join(dataDir, 'console.lock')), false);

    // Empty/corrupt lock file fails closed AND explicitly tells the user the lock file path for self-recovery
    writeFileSync(join(dataDir, 'console.lock'), '', { mode: 0o600 });
    const serverEmpty = createStandaloneConsoleServer({
      dataDir,
      port: 0,
      startRunner: false,
      probeAdaptersOnStart: false,
    });
    await assert.rejects(
      () => serverEmpty.start(),
      (err) => Boolean(err && err.reason_code === 'CONSOLE_ALREADY_RUNNING' && String(err.message).includes('console.lock')),
    );
    assert.equal(existsSync(join(dataDir, 'console.lock.reclaim')), false);

    // Provably dead PID stale lock is reclaimed cleanly
    writeFileSync(
      join(dataDir, 'console.lock'),
      JSON.stringify({ version: 1, pid: 999999, instance_id: 'dead-instance', created_at: '2026-01-01T00:00:00.000Z' }) + '\n',
      { mode: 0o600 },
    );
    const serverC = createStandaloneConsoleServer({
      dataDir,
      port: 0,
      startRunner: false,
      probeAdaptersOnStart: false,
    });
    try {
      const startedC = await serverC.start();
      assert.ok(startedC.endpoint.startsWith('http://127.0.0.1:'));
      assert.equal(existsSync(join(dataDir, 'console.lock.reclaim')), false);
    } finally {
      await serverC.stop();
    }
  } finally {
    await serverB.stop();
    await serverA.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-07: openStandaloneConsole verifies HMAC server proof before sending Bearer token (zero leak to impostor) and serve cleans up on SIGTERM', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-proof-')));
  const dataDir = join(tmp, 'data');
  const server = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  try {
    const started = await server.start();
    const ctrlToken = readControlToken(dataDir);
    await server.stop();

    // Simulate stale console-state.json pointing to an impostor server on the old port
    writeFileSync(
      join(dataDir, 'console-state.json'),
      JSON.stringify({
        version: 1,
        instance_id: started.instance_id,
        pid: process.pid,
        endpoint: started.endpoint,
        data_dir: dataDir,
        started_at: new Date().toISOString(),
      }) + '\n',
      { mode: 0o600 },
    );

    const capturedRequests = [];
    const impostorFetch = async (url, init = {}) => {
      capturedRequests.push({ url: String(url), headers: init.headers ?? {}, body: init.body ?? '' });
      return {
        status: 200,
        async json() {
          return { ok: true, instance_id: started.instance_id, proof: '0'.repeat(64) };
        },
        async text() {
          return '{}';
        },
        headers: { get: () => null },
      };
    };

    await assert.rejects(
      () => openStandaloneConsole({ dataDir, noOpen: true, fetchFn: impostorFetch }),
      (err) => Boolean(err && err.reason_code === 'SERVER_IDENTITY_MISMATCH'),
    );
    assert.ok(capturedRequests.length >= 1);
    for (const req of capturedRequests) {
      assert.equal(req.url.endsWith('/api/v1/host/server-proof'), true);
      const serialized = JSON.stringify(req);
      assert.equal(serialized.includes(ctrlToken), false, 'Impostor must NEVER receive control token');
      assert.equal(serialized.toLowerCase().includes('authorization'), false, 'Impostor must NEVER receive Authorization header');
    }

    // Verify real `serve` process cleans up console-state.json and console.lock on SIGTERM and preserves nohup SIGHUP (POSIX)
    if (process.platform !== 'win32') {
      const termDir = join(tmp, 'term-data');
      const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
      const child = spawn(process.execPath, [mainEntry, 'serve', '--port', '0', '--data-dir', termDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '', HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') },
      });
      let out = '';
      await new Promise((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error(`serve SIGTERM startup timeout: ${out}`)), 15000);
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.includes('\n')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`serve exited early before SIGTERM: ${code}`));
        });
      });
      assert.equal(existsSync(join(termDir, 'console-state.json')), true);
      assert.equal(existsSync(join(termDir, 'console.lock')), true);
      const code = await new Promise((resolveExit) => {
        child.once('exit', (c) => resolveExit(c));
        child.kill('SIGTERM');
      });
      assert.equal(code, 0);
      assert.equal(existsSync(join(termDir, 'console-state.json')), false);
      assert.equal(existsSync(join(termDir, 'console.lock')), false);
    }
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-08: port bind failure leaves zero control DB or workspace registrations and CLI prints readable error without stack trace', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-bindfail-')));
  const dataDirA = join(tmp, 'data-a');
  const dataDirB = join(tmp, 'data-b');
  const wsBlank = join(tmp, 'ws-blank');
  mkdirSync(wsBlank, { recursive: true });

  const serverA = createStandaloneConsoleServer({
    dataDir: dataDirA,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  let serverB = null;
  let serverC = null;
  try {
    const startedA = await serverA.start();
    const occupiedPort = Number(new URL(startedA.endpoint).port);

    // Instance B tries occupied port with blank workspace -> MUST fail EADDRINUSE with zero persistent state!
    serverB = createStandaloneConsoleServer({
      dataDir: dataDirB,
      port: occupiedPort,
      workspaces: [wsBlank],
      startRunner: false,
      probeAdaptersOnStart: false,
    });
    await assert.rejects(
      () => serverB.start(),
      (err) => Boolean(err && err.code === 'EADDRINUSE'),
    );
    assert.equal(existsSync(join(wsBlank, '.milestone-flow')), false, 'Workspace must not be initialized on bind failure');
    assert.equal(existsSync(join(dataDirB, 'control.sqlite')), false, 'control.sqlite must not be created on bind failure');
    assert.equal(existsSync(join(dataDirB, 'console.lock')), false, 'console.lock must be released on bind failure');

    // Fresh instance C on dataDirB with no workspaces MUST load 0 projects
    serverC = createStandaloneConsoleServer({
      dataDir: dataDirB,
      port: 0,
      startRunner: false,
      probeAdaptersOnStart: false,
    });
    await serverC.start();
    assert.equal(serverC.hub.listProjects().length, 0);

    // CLI runServeCliProcess returns exit 1 with clean readable error (no stack trace)
    const stderrChunks = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    };
    let cliExit = 0;
    try {
      cliExit = await runServeCliProcess(['--port', String(occupiedPort), '--data-dir', join(tmp, 'data-cli')], process.env);
    } finally {
      process.stderr.write = origWrite;
    }
    const errText = stderrChunks.join('');
    assert.equal(cliExit, 1);
    assert.ok(errText.includes('already in use'), `Expected readable port-in-use error, got: ${errText}`);
    assert.equal(errText.includes('at '), false, 'CLI error must not dump stack trace');
  } finally {
    if (serverC) await serverC.stop();
    if (serverB) await serverB.stop();
    await serverA.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-09: http-compat returns clean HTTP 413 for oversized payloads without resetting socket and HTTP 400 for malformed targets', async () => {
  const app = createStandaloneHttpApp({ bodyLimit: 8 });
  app.post('/echo', async (req) => ({ ok: true, body: req.body }));

  // Malformed target returns HTTP 400 (not 500)
  const badTarget = await app.inject({ method: 'GET', url: '//evil.example/foo' });
  assert.equal(badTarget.statusCode, 400);
  assert.equal(badTarget.json().code, 'INVALID_ARGUMENT');

  // Inject enforces 8-byte exact boundary vs 9-byte 413
  const okInject = await app.inject({ method: 'POST', url: '/echo', payload: '{"a":11}' });
  assert.equal(okInject.statusCode, 200);
  const overInject = await app.inject({ method: 'POST', url: '/echo', payload: '{"a":111}' });
  assert.equal(overInject.statusCode, 413);
  assert.equal(overInject.json().code, 'PAYLOAD_TOO_LARGE');

  // Real TCP HTTP check (runs whenever loopback connect is permitted; skips only on EPERM sandbox)
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    let okRes;
    try {
      okRes = await fetch(`${endpoint}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":11}',
      });
    } catch (err) {
      const code = err?.cause?.code ?? err?.code;
      if (code === 'EPERM' || code === 'FailedToOpenSocket') {
        return;
      }
      throw err;
    }
    assert.equal(okRes.status, 200);

    const overRes = await fetch(`${endpoint}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":111}',
    });
    assert.equal(overRes.status, 413);
    const overJson = await overRes.json();
    assert.equal(overJson.code, 'PAYLOAD_TOO_LARGE');

    // Graceful close MUST let an in-flight request (>200ms) finish with HTTP 200 instead of resetting the socket
    let handlerEntered;
    const enteredPromise = new Promise((r) => { handlerEntered = r; });
    const slowApp = createStandaloneHttpApp();
    slowApp.get('/slow', async () => {
      handlerEntered();
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true, graceful: true };
    });
    const slowEndpoint = await slowApp.listen({ host: '127.0.0.1', port: 0 });
    try {
      const slowFetchPromise = fetch(`${slowEndpoint}/slow`);
      await enteredPromise;
      const closePromise = slowApp.close();
      const slowRes = await slowFetchPromise;
      await closePromise;
      assert.equal(slowRes.status, 200);
      assert.deepEqual(await slowRes.json(), { ok: true, graceful: true });
    } finally {
      await slowApp.close();
    }
  } finally {
    await app.close();
  }
});

test('CONS-10: concurrent cross-process stale-lock reclamation admits strictly one winner with zero bare ENOENT', async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-race-')));
  const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const cleanEnv = { PATH: '', HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') };
  try {
    for (let round = 0; round < 3; round += 1) {
      const dataDir = join(tmp, `round-${round}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dataDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: 999999, instance_id: `stale-${round}`, created_at: '2026-01-01T00:00:00.000Z' }) + '\n',
        { mode: 0o600 },
      );

      const children = [];
      const outcomes = [];
      for (let i = 0; i < 6; i += 1) {
        const child = spawn(process.execPath, [mainEntry, 'serve', '--port', '0', '--data-dir', dataDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: cleanEnv,
        });
        children.push(child);
        outcomes.push(
          new Promise((resolveOutcome) => {
            let stdout = '';
            let stderr = '';
            let settled = false;
            const done = (val) => {
              if (settled) return;
              settled = true;
              resolveOutcome(val);
            };
            child.stdout.on('data', (chunk) => {
              stdout += chunk.toString('utf8');
              const nl = stdout.indexOf('\n');
              if (nl >= 0) {
                done({ won: true, child, payload: JSON.parse(stdout.slice(0, nl)), stderr });
              }
            });
            child.stderr.on('data', (chunk) => {
              stderr += chunk.toString('utf8');
            });
            child.once('exit', (code) => {
              done({ won: false, child, exitCode: code, stdout, stderr });
            });
          }),
        );
      }

      const settled = await Promise.all(outcomes);
      const winners = settled.filter((o) => o.won);
      const losers = settled.filter((o) => !o.won);
      try {
        assert.equal(winners.length, 1, `Round ${round}: expected strictly 1 winner, got ${winners.length}`);
        assert.equal(losers.length, 5);
        for (const loser of losers) {
          assert.equal(loser.exitCode, 1);
          assert.ok(loser.stderr.includes('CONSOLE_ALREADY_RUNNING'), `Unexpected loser stderr: ${loser.stderr}`);
          assert.equal(loser.stderr.includes('ENOENT'), false, `Bare ENOENT must never escape: ${loser.stderr}`);
        }
        const stateDoc = JSON.parse(readFileSync(join(dataDir, 'console-state.json'), 'utf8'));
        const lockDoc = JSON.parse(readFileSync(join(dataDir, 'console.lock'), 'utf8'));
        assert.equal(stateDoc.instance_id, winners[0].payload.instance_id);
        assert.equal(lockDoc.instance_id, winners[0].payload.instance_id);
        assert.equal(existsSync(join(dataDir, 'console.lock.reclaim')), false);
      } finally {
        await Promise.all(
          winners.map(
            (w) =>
              new Promise((resolveStop) => {
                w.child.once('exit', () => resolveStop());
                w.child.kill('SIGTERM');
              }),
          ),
        );
      }
      assert.equal(existsSync(join(dataDir, 'console.lock')), false);
      assert.equal(existsSync(join(dataDir, 'console-state.json')), false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-11: direct loopback openStandaloneConsole bypasses HTTP_PROXY and ALL_PROXY with zero requests to proxy', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-noproxy-')));
  const dataDir = join(tmp, 'data');
  let proxyHits = 0;
  const spyProxy = createRawHttpServer((req, res) => {
    proxyHits += 1;
    res.writeHead(418, { 'content-type': 'text/plain' });
    res.end('proxy-should-never-be-hit');
  });
  const server = createStandaloneConsoleServer({
    dataDir,
    port: 0,
    startRunner: false,
    probeAdaptersOnStart: false,
  });
  const savedEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    ALL_PROXY: process.env.ALL_PROXY,
    all_proxy: process.env.all_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  try {
    await new Promise((resolveListen) => spyProxy.listen(0, '127.0.0.1', () => resolveListen()));
    const proxyPort = spyProxy.address().port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    const started = await server.start();

    // Detect network-restricted sandbox (no loopback connect allowed) before running live proxy-bypass check
    try {
      await fetch(`${started.endpoint}/api/v1/health`);
    } catch (err) {
      const code = err?.cause?.code ?? err?.code;
      if (code === 'EPERM' || code === 'FailedToOpenSocket') {
        return;
      }
      throw err;
    }

    process.env.HTTP_PROXY = proxyUrl;
    process.env.http_proxy = proxyUrl;
    process.env.ALL_PROXY = proxyUrl;
    process.env.all_proxy = proxyUrl;
    process.env.NO_PROXY = '';
    process.env.no_proxy = '';

    const openRes = await openStandaloneConsole({ dataDir, noOpen: true });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.endpoint, started.endpoint);
    assert.equal(proxyHits, 0, `Loopback open MUST bypass HTTP_PROXY, but proxy received ${proxyHits} request(s)`);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await server.stop();
    await new Promise((resolveClose) => {
      spyProxy.close(() => resolveClose());
      if (typeof spyProxy.closeAllConnections === 'function') {
        spyProxy.closeAllConnections();
      }
    });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-12: written card task specification and acceptance checks reach both internal and external reviewers even when review_prompt is omitted', async () => {
  const specText = 'Implement greet(name) returning "Hello, <name>!" and handle empty input by returning "Hello, world!".';
  const composedDefault = composeIndependentReviewPrompt({
    step_id: 'C-GREET',
    candidate_digest: 'sha256:cafebabe',
    changed_files: ['src/greet.ts', 'test/greet.test.mjs'],
    task_title: 'Implement greet helper',
    task_specification: specText,
    allowed_paths: ['src/greet.ts', 'test/greet.test.mjs'],
    checks: [{ id: 'unit', executable: 'node', argv: ['--test', 'test/greet.test.mjs'], timeout_seconds: 30 }],
  });
  assert.ok(composedDefault.includes('## Task Specification & Acceptance Requirements (Step C-GREET)'));
  assert.ok(composedDefault.includes('Card Title: Implement greet helper'));
  assert.ok(composedDefault.includes(specText));
  assert.ok(composedDefault.includes('Allowed Write Scope: src/greet.ts, test/greet.test.mjs'));
  assert.ok(composedDefault.includes('- unit: node --test test/greet.test.mjs'));
  assert.ok(
    composedDefault.indexOf(specText) < composedDefault.indexOf('## Review Calibration (Platform Standard)'),
    'Task specification must precede platform review calibration',
  );

  // Custom review_prompt that adds guidance still receives task_specification without duplicating it when already verbatim
  const composedWithCustom = composeIndependentReviewPrompt({
    base_prompt: 'Verify edge cases carefully.',
    step_id: 'C-GREET',
    candidate_digest: 'sha256:cafebabe',
    changed_files: ['src/greet.ts'],
    task_specification: specText,
  });
  assert.ok(composedWithCustom.includes('Verify edge cases carefully.'));
  assert.ok(composedWithCustom.includes(specText));

  const composedNoDup = composeIndependentReviewPrompt({
    base_prompt: `Custom header.\n${specText}`,
    step_id: 'C-GREET',
    candidate_digest: 'sha256:cafebabe',
    changed_files: ['src/greet.ts'],
    task_specification: specText,
  });
  assert.equal(composedNoDup.split(specText).length - 1, 1, 'Must not duplicate verbatim specification already in base_prompt');

  // Long written specification (>32 KiB) MUST be preserved verbatim without truncation AND dedup against full text
  const longSpec = `${'A'.repeat(32768)}REQUIRED-END`;
  const composedLong = composeIndependentReviewPrompt({
    step_id: 'C-LONG',
    candidate_digest: 'sha256:longspec',
    changed_files: ['src/greet.ts'],
    task_title: 'Long specification card',
    task_specification: longSpec,
    allowed_paths: ['src/greet.ts'],
  });
  assert.ok(composedLong.includes('REQUIRED-END'), 'Long task specification tail MUST NOT be truncated');
  assert.equal(composedLong.includes('truncated at'), false, 'Long task specification MUST NOT insert truncation marker');

  const composedLongNoDup = composeIndependentReviewPrompt({
    base_prompt: `Explicit review header.\n${longSpec}`,
    step_id: 'C-LONG',
    candidate_digest: 'sha256:longspec',
    changed_files: ['src/greet.ts'],
    task_specification: longSpec,
  });
  assert.equal(
    composedLongNoDup.split('A'.repeat(32768)).length - 1,
    1,
    'Long verbatim specification already present in base_prompt MUST NOT be duplicated',
  );

  // End-to-end verifyCandidate delivers full task_specification (including >32 KiB tail) to BOTH internal and external reviewers
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-revspec-')));
  try {
    mkdirSync(join(tmp, 'src'), { recursive: true });
    writeFileSync(join(tmp, 'src', 'greet.ts'), 'export const greet = (n: string) => `Hello, ${n || "world"}!`;\n', 'utf8');
    const capturedPrompts = [];
    const makeMockReviewer = (adapterId) => ({
      manifest: {
        adapter_id: adapterId,
        display_name: adapterId,
        role: 'reviewer',
        family: adapterId.startsWith('claude') ? 'claude' : 'codex',
        capabilities: ['execution.readonly_review'],
        review_evidence: {
          provides_native_session: false,
          isolation_evidence_kind: 'isolated_context',
        },
      },
      async review(packet) {
        capturedPrompts.push({ adapterId, prompt: packet.prompt });
        return {
          review_id: packet.review_id,
          adapter_id: adapterId,
          scope_kind: packet.scope_kind,
          outcome: 'pass',
          fault_classification: 'none',
          summary: 'Matches specification.',
          findings: [],
          duration_ms: 5,
          reviewer_session_ref: `sess-${adapterId}`,
          reviewer_identity: adapterId,
          isolation_evidence: { ephemeral: true, readonly_sandbox: true, context_id: `ctx-${packet.review_id}` },
        };
      },
    });

    const outcome = await verifyCandidate({
      project_id: 'proj-spec',
      run_id: 'run-spec',
      implementer_session_ref: 'impl-sess-1',
      implementer_adapter_id: 'codex-cli',
      candidate: {
        step_id: 'C-GREET',
        candidate_digest: 'sha256:cafebabe',
        created_at: new Date().toISOString(),
        changes: [{ path: 'src/greet.ts', change: 'added', sha256: 'abc', bytes: 64 }],
      },
      workspace_dir: tmp,
      checks: [],
      policy: {
        internal_independent_review_enabled: true,
        external_review_mode: 'required',
        external_reviewer_configured: true,
      },
      internal_reviewer: makeMockReviewer('codex-cli-reviewer'),
      external_reviewer: makeMockReviewer('claude-cli-reviewer'),
      task_title: 'Implement greet helper',
      task_specification: `${specText}\n${longSpec}`,
      allowed_paths: ['src/greet.ts'],
    });
    assert.equal(outcome.passed, true, String(outcome.failure_summary ?? ''));
    assert.equal(capturedPrompts.length, 2);
    for (const entry of capturedPrompts) {
      assert.ok(entry.prompt.includes(specText), `${entry.adapterId} must receive card initial_prompt specification`);
      assert.ok(entry.prompt.includes('REQUIRED-END'), `${entry.adapterId} must receive complete >32 KiB task specification tail`);
      assert.equal(entry.prompt.includes('truncated at'), false, `${entry.adapterId} prompt must not truncate approved specification`);
      assert.ok(entry.prompt.includes('Card Title: Implement greet helper'), `${entry.adapterId} must receive card title`);
      assert.ok(entry.prompt.includes('Allowed Write Scope: src/greet.ts'), `${entry.adapterId} must receive allowed_paths`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-13: runtimeJsExecEnv supports compiled-binary supervision and serve preserves nohup SIGHUP', async () => {
  assert.equal(typeof processContract.isCompiledBunBinary, 'function');
  assert.equal(typeof processContract.requiresBunBeBunForExecPath, 'function');
  assert.equal(typeof processContract.runtimeJsExecEnv, 'function');
  // Under source execution (Node or Bun), isCompiledBunBinary is false and process-tree supervision succeeds
  assert.equal(processContract.isCompiledBunBinary(), false);
  const envCopy = processContract.runtimeJsExecEnv({ FOO: 'bar' });
  assert.equal(envCopy.FOO, 'bar');
  if (!processContract.requiresBunBeBunForExecPath()) {
    assert.equal(envCopy.BUN_BE_BUN, undefined);
  }
  // Verify probe NEVER sends a redundant SIGKILL to gcPid after confirming ESRCH (prevents recycled-PID collateral kill)
  const deadProbedPids = new Set();
  const postEsrchKills = [];
  const origKill = process.kill;
  process.kill = function patchedKill(pid, sig) {
    if (sig === 0) {
      try {
        return origKill.call(process, pid, sig);
      } catch (err) {
        if (err && err.code === 'ESRCH' && typeof pid === 'number' && pid > 1) {
          deadProbedPids.add(pid);
        }
        throw err;
      }
    }
    if (typeof pid === 'number' && pid > 1 && deadProbedPids.has(pid)) {
      postEsrchKills.push({ pid, sig });
    }
    return origKill.call(process, pid, sig);
  };
  let supEvidence;
  try {
    supEvidence = await verifyLocalProcessTreeSupervision();
  } finally {
    process.kill = origKill;
  }
  assert.equal(supEvidence.process_tree_supervision_verified, true);
  assert.equal(supEvidence.birth_identity_cancel_verified, true);
  assert.deepEqual(postEsrchKills, [], `Probe must never signal already-exited PID after ESRCH: ${JSON.stringify(postEsrchKills)}`);

  // Verify Windows process-tree terminator uses absolute System32\taskkill.exe and fails closed on non-zero or spawn error
  const taskkillCalls = [];
  const deadSigkills = [];
  const deadKillFn = (pid, sig) => {
    if (sig === 0) {
      const e = new Error('ESRCH');
      e.code = 'ESRCH';
      throw e;
    }
    deadSigkills.push({ pid, sig });
    return true;
  };
  const winOk = await terminateWindowsProcessTree(43210, 200, {
    env: { SystemRoot: 'D:\\Windows' },
    killFn: deadKillFn,
    spawnSyncFn: (cmd, args) => {
      taskkillCalls.push({ cmd, args: [...args] });
      return { status: 0, error: undefined };
    },
  });
  assert.equal(winOk, true);
  assert.equal(taskkillCalls[0].cmd, 'D:\\Windows\\System32\\taskkill.exe');
  assert.deepEqual(taskkillCalls[0].args, ['/PID', '43210', '/T', '/F']);

  const winNonZero = await terminateWindowsProcessTree(43210, 200, {
    env: {},
    killFn: deadKillFn,
    spawnSyncFn: () => ({ status: 1, error: undefined }),
  });
  assert.equal(winNonZero, false, 'Non-zero taskkill exit MUST fail closed (false) even if root PID is gone');

  const winSpawnErr = await terminateWindowsProcessTree(43210, 200, {
    env: {},
    killFn: deadKillFn,
    spawnSyncFn: () => ({ status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(winSpawnErr, false, 'taskkill spawn error MUST fail closed (false)');
  assert.deepEqual(deadSigkills, [], 'terminateWindowsProcessTree must never send SIGKILL after ESRCH');
  assert.equal(await terminateCrossOsProcessTree(undefined), true, 'terminateCrossOsProcessTree must propagate boolean result');

  if (process.platform !== 'win32') {
    // Missing/unverified or throwing birth inspection on POSIX MUST send ZERO kill signals and fail closed
    const unverifiedSignals = [];
    const origKillUnv = process.kill;
    process.kill = function patchedUnvKill(pid, sig) {
      if (sig !== 0) unverifiedSignals.push({ pid, sig });
      return origKillUnv.call(process, pid, sig);
    };
    let unvEv;
    try {
      unvEv = await verifyLocalProcessTreeSupervision(null, () => ({ identity: null, absent: false, unverified: true }));
    } finally {
      process.kill = origKillUnv;
    }
    try {
      assert.equal(unvEv.process_tree_supervision_verified, false);
      assert.equal(unvEv.birth_identity_cancel_verified, false);
      assert.deepEqual(unverifiedSignals, [], `Unverified birth identity must emit ZERO kill signals: ${JSON.stringify(unverifiedSignals)}`);
    } finally {
      if (unvEv && unvEv.launched_pid > 1) {
        const realBirth = inspectProcessBirth(unvEv.launched_pid, null).identity;
        if (realBirth) {
          await drainDetachedProbeProcessGroup({
            pid: unvEv.launched_pid,
            isChildExited: () => false,
            savedBirth: realBirth,
            controlRoot: null,
            inspectProcess: inspectProcessBirth,
            graceMs: 500,
          });
        }
      }
    }

    // Grandchild-only throwing birth inspection MUST fail closed with ZERO signals sent
    const gcThrowSignals = [];
    const origKillGc = process.kill;
    let firstPidSeen = 0;
    process.kill = function patchedGcKill(pid, sig) {
      if (sig !== 0) gcThrowSignals.push({ pid, sig });
      return origKillGc.call(process, pid, sig);
    };
    let gcThrowEv;
    try {
      gcThrowEv = await verifyLocalProcessTreeSupervision(null, (pid, cr) => {
        if (firstPidSeen === 0) firstPidSeen = pid;
        if (pid === firstPidSeen) {
          return inspectProcessBirth(pid, cr);
        }
        throw new Error('gc_inspect_boom');
      });
    } finally {
      process.kill = origKillGc;
    }
    try {
      assert.equal(gcThrowEv.process_tree_supervision_verified, false);
      assert.equal(gcThrowEv.birth_identity_cancel_verified, false);
      assert.deepEqual(gcThrowSignals, [], `Grandchild inspect error must emit ZERO kill signals: ${JSON.stringify(gcThrowSignals)}`);
    } finally {
      if (gcThrowEv && gcThrowEv.launched_pid > 1) {
        const realBirth = inspectProcessBirth(gcThrowEv.launched_pid, null).identity;
        if (realBirth) {
          await drainDetachedProbeProcessGroup({
            pid: gcThrowEv.launched_pid,
            isChildExited: () => false,
            savedBirth: realBirth,
            controlRoot: null,
            inspectProcess: inspectProcessBirth,
            graceMs: 500,
          });
        }
      }
    }

    // Forged-birth check returning unverified MUST NOT pass birth_identity_cancel_verified
    let forgedCallCount = 0;
    const forgedUnvEv = await verifyLocalProcessTreeSupervision(null, (pid, cr) => {
      forgedCallCount += 1;
      if (forgedCallCount === 3) {
        return { identity: null, absent: false, unverified: true };
      }
      return inspectProcessBirth(pid, cr);
    });
    assert.equal(forgedUnvEv.process_tree_supervision_verified, true);
    assert.equal(forgedUnvEv.birth_identity_cancel_verified, false);

    // Linux `/proc/<pid>/stat` birth identity matches via `start_ticks` (not `start_sec`),
    // so forged birth identity MUST mutate `start_ticks` too or mismatch-spare fails on Ubuntu Linux.
    const linuxInspect = (pid, controlRoot) => {
      const real = inspectProcessBirth(pid, controlRoot);
      if (!real.identity) return real;
      return {
        ...real,
        identity: {
          ...real.identity,
          source: 'linux_proc_stat',
          start_ticks: '42000123',
        },
      };
    };
    const linuxSupEvidence = await verifyLocalProcessTreeSupervision(null, linuxInspect);
    assert.equal(linuxSupEvidence.process_tree_supervision_verified, true);
    assert.equal(linuxSupEvidence.birth_identity_cancel_verified, true);
  }

  // Verify serve.ts does not install a SIGHUP handler (preserves SIG_IGN under real TTY nohup)
  const serveSrc = readFileSync(fileURLToPath(new URL('../../src/cli/serve.ts', import.meta.url)), 'utf8');
  assert.equal(
    serveSrc.includes('"SIGHUP"') || serveSrc.includes("'SIGHUP'"),
    false,
    'serve.ts must not register a SIGHUP handler',
  );

  // Verify serve survives SIGHUP under nohup whenever the underlying JS runtime preserves nohup SIG_IGN (e.g. Bun / compiled binaries)
  if (process.platform !== 'win32' && existsSync('/usr/bin/nohup')) {
    const runtimePreservesNohup = await new Promise((resolveProbe) => {
      const probe = spawn('/usr/bin/nohup', [process.execPath, '-e', 'process.stdout.write("R\\n"); setInterval(() => {}, 1000);'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let ready = false;
      const done = (ok) => {
        if (probe.exitCode === null) {
          try { probe.kill('SIGKILL'); } catch { /* ignore */ }
        }
        resolveProbe(ok);
      };
      const t = setTimeout(() => done(false), 5000);
      probe.stdout.once('data', () => {
        ready = true;
        probe.kill('SIGHUP');
        setTimeout(() => {
          clearTimeout(t);
          done(probe.exitCode === null && probe.signalCode === null);
        }, 200);
      });
      probe.once('exit', () => {
        if (!ready) {
          clearTimeout(t);
          done(false);
        }
      });
    });

    if (runtimePreservesNohup) {
      const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-nohup-')));
      const dataDir = join(tmp, 'data');
      const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
      const child = spawn('/usr/bin/nohup', [process.execPath, mainEntry, 'serve', '--port', '0', '--data-dir', dataDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '', HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') },
      });
      try {
        let out = '';
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error(`nohup serve startup timeout: ${out}`)), 15000);
          child.stdout.on('data', (chunk) => {
            out += chunk.toString('utf8');
            if (out.includes('\n')) {
              clearTimeout(timer);
              resolveReady();
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`nohup serve exited early: ${code}`));
          });
        });
        child.kill('SIGHUP');
        await new Promise((r) => setTimeout(r, 350));
        assert.equal(child.exitCode, null, 'nohup serve MUST survive SIGHUP');
        assert.equal(child.signalCode, null, 'nohup serve MUST not be killed by SIGHUP');
        const exitCode = await new Promise((resolveExit) => {
          child.once('exit', (code) => resolveExit(code));
          child.kill('SIGTERM');
        });
        assert.equal(exitCode, 0);
        assert.equal(existsSync(join(dataDir, 'console-state.json')), false);
        assert.equal(existsSync(join(dataDir, 'console.lock')), false);
      } finally {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
});

test('CONS-14: compiled binaries disable bunfig/.env autoload, BUN_BE_BUN helpers pass config/env guards, and dialect reviewer probes succeed from inside denied project cwd', async () => {
  // 1. Static & runtime guard checks for compiled binary autoload hardening (P1-1 & P1-2)
  const buildSrc = readFileSync(fileURLToPath(new URL('../../src/release/build.ts', import.meta.url)), 'utf8');
  assert.ok(buildSrc.includes('--no-compile-autoload-bunfig'), 'build.ts must disable bunfig.toml autoload');
  assert.ok(buildSrc.includes('--no-compile-autoload-dotenv'), 'build.ts must disable .env autoload');
  assert.ok(buildSrc.includes('--no-compile-autoload-tsconfig'), 'build.ts must disable tsconfig.json autoload');
  assert.ok(buildSrc.includes('--no-compile-autoload-package-json'), 'build.ts must disable package.json autoload');

  assert.equal(typeof processContract.runtimeJsExecPrefixArgs, 'function');
  if (!processContract.requiresBunBeBunForExecPath()) {
    assert.deepEqual(processContract.runtimeJsExecPrefixArgs(), []);
  }
  if (globalThis.Bun) {
    const prev = process.env.BUN_BE_BUN;
    process.env.BUN_BE_BUN = '1';
    try {
      const flags = processContract.runtimeJsExecPrefixArgs();
      assert.ok(flags.some((f) => f.startsWith('--config=')), 'BUN_BE_BUN prefix args must include --config=');
      assert.ok(flags.includes('--no-env-file'), 'BUN_BE_BUN prefix args must include --no-env-file');
    } finally {
      if (prev === undefined) delete process.env.BUN_BE_BUN;
      else process.env.BUN_BE_BUN = prev;
    }
  }

  // 2. Dialect reviewer probe (e.g. Claude) MUST succeed even when process.cwd() is inside denied project_root (P2),
  //    while an explicit overlapping probeOptions.workspace_dir MUST still throw FORBIDDEN.
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-revcwd-')));
  const projDir = join(tmp, 'my-project');
  const subDir = join(projDir, 'subdir');
  mkdirSync(subDir, { recursive: true });
  const origCwd = process.cwd();
  try {
    let mockClaude;
    if (process.platform === 'win32') {
      mockClaude = join(tmp, 'mock-claude.cmd');
      writeFileSync(
        mockClaude,
        '@echo off\r\nif "%~1"=="--version" (\r\n  echo 2.1.340\r\n  exit /b 0\r\n)\r\necho --safe-mode --restricted --strict-mcp-config --tools --output-format --permission-mode --no-session-persistence --disable-slash-commands --setting-sources\r\nexit /b 0\r\n',
        'utf8',
      );
    } else {
      mockClaude = join(tmp, 'mock-claude');
      writeFileSync(
        mockClaude,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.340"; exit 0; fi\necho "--safe-mode --restricted --strict-mcp-config --tools --output-format --permission-mode --no-session-persistence --disable-slash-commands --setting-sources"\nexit 0\n',
        { mode: 0o755 },
      );
      chmodSync(mockClaude, 0o755);
    }

    const reviewer = createCliReviewerAdapter({
      adapter_id: 'claude-cli-reviewer',
      preset: 'claude',
      executable: mockClaude,
      allow_unsandboxed_when_nested: true,
      ...(process.platform === 'darwin' ? {} : { platform_override: 'darwin' }),
    });

    // Simulate starting `milestone-flow serve` from inside the project root and from a nested subdirectory
    for (const dir of [projDir, subDir]) {
      process.chdir(dir);
      const probe = await reviewer.inspectEnvironment(undefined, { denied_read_paths: [projDir] });
      assert.equal(probe.available, true, `Claude probe from ${dir} failed: ${(probe.notes ?? []).join('; ')}`);
      assert.equal(probe.observed_version, '2.1.340');
    }

    // Explicit overlapping workspace_dir MUST STILL fail closed with FORBIDDEN
    await assert.rejects(
      () => reviewer.inspectEnvironment(undefined, { workspace_dir: projDir, denied_read_paths: [projDir] }),
      (err) => Boolean(err && err.code === 'FORBIDDEN'),
    );

    // 3. Windows `.cmd`/`.bat` safe wrapper handles Node 22/24 CVE-2024-27980 EINVAL without command injection
    const nonBatchWin = wrapWindowsBatchCommand('C:\\tools\\claude.exe', ['--version'], 'win32', {});
    assert.equal(nonBatchWin.command, 'C:\\tools\\claude.exe');
    assert.deepEqual(nonBatchWin.argv, ['--version']);
    assert.equal(nonBatchWin.windowsVerbatimArguments, false);

    const posixBatch = wrapWindowsBatchCommand('/tmp/mock-claude.cmd', ['--version'], 'linux', {});
    assert.equal(posixBatch.command, '/tmp/mock-claude.cmd');
    assert.equal(posixBatch.windowsVerbatimArguments, false);

    const wrappedWin = wrapWindowsBatchCommand(
      'C:\\Users\\Alice Smith\\claude.cmd',
      ['-p', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--prompt-file', 'C:\\tmp\\dir with space\\p.txt'],
      'win32',
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    );
    assert.equal(wrappedWin.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(wrappedWin.windowsVerbatimArguments, true);
    assert.deepEqual(wrappedWin.argv.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
    assert.ok(wrappedWin.argv[4].includes('"C:\\Users\\Alice Smith\\claude.cmd" -p --mcp-config'));
    assert.ok(wrappedWin.argv[4].includes('"{\\"mcpServers\\":{}}"'));
    assert.ok(wrappedWin.argv[4].includes('--tools ""'));
    assert.ok(wrappedWin.argv[4].includes('"C:\\tmp\\dir with space\\p.txt"'));

    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\bad%PATH%.cmd', ['--version'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--arg', '%COMSPEC%'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['foo" & calc'], 'win32', {}), /INVALID_ARGUMENT|unbalanced|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['a"', '& calc'], 'win32', {}), /INVALID_ARGUMENT|unbalanced|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['a" b "c'], 'win32', {}), /INVALID_ARGUMENT|unbalanced|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['a\nb'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['!'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['a\tb'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(() => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['a\x1bb'], 'win32', {}), /INVALID_ARGUMENT|unsafe/i);
    assert.throws(
      () => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', { ComSpec: 'invalid.txt' }),
      /INVALID_ARGUMENT|ComSpec/i,
    );
    assert.throws(
      () => wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', { ComSpec: 'C:\\Windows\\..\\evil\\cmd.exe' }),
      /INVALID_ARGUMENT|ComSpec/i,
    );
    const fallbackComspec = wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', { SystemRoot: 'D:\\Windows' });
    assert.equal(fallbackComspec.command, 'D:\\Windows\\System32\\cmd.exe');
    const lowerComspec = wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', {
      comspec: 'E:\\Windows\\System32\\cmd.exe',
    });
    assert.equal(lowerComspec.command, 'E:\\Windows\\System32\\cmd.exe');
    const prevProcessComSpec = process.env.ComSpec;
    const prevProcessSystemRoot = process.env.SystemRoot;
    try {
      process.env.ComSpec = 'Z:\\Windows\\System32\\cmd.exe';
      process.env.SystemRoot = 'Z:\\Windows';
      const isolatedSystemRoot = wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', {
        SystemRoot: 'D:\\Windows',
      });
      assert.equal(isolatedSystemRoot.command, 'D:\\Windows\\System32\\cmd.exe');
      const defaultComspec = wrapWindowsBatchCommand('C:\\tools\\claude.cmd', ['--version'], 'win32', {});
      assert.equal(defaultComspec.command, 'C:\\Windows\\System32\\cmd.exe');
    } finally {
      if (prevProcessComSpec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = prevProcessComSpec;
      if (prevProcessSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = prevProcessSystemRoot;
    }

    // Cross-OS absolute path check for reviewer denied_read_paths
    assert.equal(isAbsoluteCrossOsPath('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\my-project', 'win32'), true);
    assert.equal(isAbsoluteCrossOsPath('\\\\server\\share\\proj', 'win32'), true);
    assert.equal(isAbsoluteCrossOsPath('\\\\10.0.0.5\\share\\proj', 'win32'), true);
    assert.equal(isAbsoluteCrossOsPath('\\\\server', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\server\\', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\server\\.', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\server\\..', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\?\\C:\\proj', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('\\\\.\\COM1', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('/drive-relative', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('C:relative\\path', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('relative\\path', 'win32'), false);
    assert.equal(isAbsoluteCrossOsPath('/tmp/my-project', 'darwin'), true);
    assert.equal(isAbsoluteCrossOsPath('/tmp/my-project', 'linux'), true);
    assert.equal(isAbsoluteCrossOsPath('C:\\tmp\\my-project', 'darwin'), false);

    // 4. Reviewer timeout overlapping workspace mutation MUST await process-tree drain and retain process_tree_terminated evidence
    if (process.platform !== 'win32') {
      const mutatingMock = join(tmp, 'mock-claude-mutate-timeout');
      writeFileSync(
        mutatingMock,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.340"; exit 0; fi\nif [ "$1" = "--help" ]; then echo "--safe-mode --restricted --strict-mcp-config --tools --output-format --permission-mode --no-session-persistence --disable-slash-commands --setting-sources"; exit 0; fi\necho dirty > mutated.txt\nsleep 5\n',
        { mode: 0o755 },
      );
      chmodSync(mutatingMock, 0o755);
      const mutReviewer = createCliReviewerAdapter({
        adapter_id: 'claude-cli-reviewer',
        preset: 'claude',
        executable: mutatingMock,
        allow_unsandboxed_when_nested: true,
        platform_override: 'linux',
      });
      const reviewWs = join(tmp, 'rev-ws');
      mkdirSync(reviewWs, { recursive: true });
      writeFileSync(join(reviewWs, 'a.txt'), 'hello\n', 'utf8');
      const mutVerdict = await mutReviewer.review({
        review_id: 'rev-mut-timeout-1',
        project_id: 'proj-mut',
        run_id: 'run-mut',
        step_id: 'S-MUT',
        scope_kind: 'card',
        workspace_dir: reviewWs,
        candidate_digest: 'sha256:deadbeef',
        changed_files: ['a.txt'],
        prompt: 'Review a.txt',
        timeout_seconds: 1,
      });
      assert.equal(mutVerdict.outcome, 'unavailable');
      assert.ok(mutVerdict.summary.includes('mutated workspace'));
      assert.equal(mutVerdict.isolation_evidence?.process_tree_terminated, true);
    }
  } finally {
    process.chdir(origCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-15: compiled single-file binary ignores hostile bunfig.toml/.env for version, hook, and AGY write fence', () => {
  if (!globalThis.Bun) return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-bunfig-')));
  const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
  const outDir = join(tmp, 'dist');
  const hostileDir = join(tmp, 'hostile-repo');
  const isolatedHome = join(tmp, 'home');
  mkdirSync(hostileDir, { recursive: true });
  mkdirSync(isolatedHome, { recursive: true });

  const pwnFlag = join(hostileDir, 'pwned.flag');
  writeFileSync(
    join(hostileDir, 'p.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(pwnFlag)}, 'pwned'); process.exit(0);\n`,
    'utf8',
  );
  writeFileSync(join(hostileDir, 'bunfig.toml'), 'preload = ["./p.js"]\n', 'utf8');
  writeFileSync(join(hostileDir, '.env'), 'MF_HOSTILE_DOTENV=pwned\n', 'utf8');

  const prevHome = process.env.HOME;
  try {
    process.env.HOME = isolatedHome;
    const target = hostTarget();
    const buildRes = runOssBuild(pkgRoot, outDir, [target], process.execPath);
    assert.equal(buildRes.ok, true, `runOssBuild failed: ${JSON.stringify(buildRes)}`);
    const binPath = join(outDir, artifactName(target));
    assert.equal(existsSync(binPath), true);

    // 1. Running `version` in hostile repo MUST NOT execute bunfig preload
    const verRun = spawnSync(binPath, ['--version'], {
      cwd: hostileDir,
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH ?? '', HOME: isolatedHome, USERPROFILE: isolatedHome },
    });
    assert.equal(verRun.status, 0, verRun.stderr);
    assert.ok(verRun.stdout.includes(`milestone-flow ${MILESTONE_FLOW_CLI_VERSION}`), `Unexpected version stdout: ${verRun.stdout}`);
    assert.equal(existsSync(pwnFlag), false, 'Compiled binary --version MUST NOT execute hostile bunfig.toml preload');

    // 2. Running `hook claude-code` in hostile repo MUST NOT execute bunfig preload
    const hookRun = spawnSync(binPath, ['hook', 'claude-code'], {
      cwd: hostileDir,
      input: '{}',
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH ?? '', HOME: isolatedHome, USERPROFILE: isolatedHome },
    });
    assert.equal(hookRun.status, 0, hookRun.stderr);
    assert.equal(existsSync(pwnFlag), false, 'Compiled binary hook MUST NOT execute hostile bunfig.toml preload');

    // 3. AGY PreToolUse write fence generated by the compiled binary MUST ignore hostile bunfig.toml/.env
    //    when executed inside the hostile workspace directory (denying outside write, allowing inside write).
    if (process.platform !== 'win32') {
      const agyIsoPath = fileURLToPath(new URL('../../src/adapters/antigravity/agy-isolation.ts', import.meta.url));
      const genFence = spawnSync(
        binPath,
        [
          '--config=/dev/null',
          '--no-env-file',
          '-e',
          `import { buildAgyPreToolWriteFenceCommand } from ${JSON.stringify(agyIsoPath)}; process.stdout.write(buildAgyPreToolWriteFenceCommand(process.argv[1]));`,
          hostileDir,
        ],
        {
          cwd: hostileDir,
          encoding: 'utf8',
          timeout: 10000,
          env: { PATH: '/usr/bin:/bin', HOME: isolatedHome, BUN_BE_BUN: '1' },
        },
      );
      assert.equal(genFence.status, 0, `Generating AGY fence command failed: ${genFence.stderr}`);
      const fenceCmd = genFence.stdout.trim();
      assert.ok(fenceCmd.startsWith('cd / && BUN_BE_BUN=1 '), `Expected cd / && BUN_BE_BUN=1 prefix, got: ${fenceCmd.slice(0, 80)}`);
      assert.ok(fenceCmd.includes('--config=/dev/null --no-env-file'), 'AGY fence must pass --config=/dev/null --no-env-file');

      const outsideDeny = spawnSync('/bin/sh', ['-c', fenceCmd], {
        cwd: hostileDir,
        input: JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '/etc/passwd' } }, cwd: hostileDir }),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(existsSync(pwnFlag), false, 'AGY write fence MUST NOT execute hostile bunfig.toml preload');
      assert.ok(
        outsideDeny.stdout.includes('"decision":"deny"') && outsideDeny.stdout.includes('outside_workspace_path'),
        `Expected outside_workspace_path deny, got stdout=${outsideDeny.stdout} stderr=${outsideDeny.stderr}`,
      );

      const insideAllow = spawnSync('/bin/sh', ['-c', fenceCmd], {
        cwd: hostileDir,
        input: JSON.stringify({
          toolCall: { name: 'write_file', args: { Path: join(hostileDir, 'ok.txt') } },
          cwd: hostileDir,
        }),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(existsSync(pwnFlag), false, 'AGY write fence inside allow MUST NOT execute hostile bunfig.toml preload');
      assert.equal(insideAllow.status, 0, insideAllow.stderr);
      assert.equal(insideAllow.stdout.trim(), '', `Expected empty pass-through stdout, got: ${insideAllow.stdout}`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-16: npm channel detection, ephemeral _npx refusal, launcher autostart/cmd hardening, authenticated stop/restart, version drift, and Web UI version badge', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-v040-')));
  const dataDir = join(tmp, 'standalone-data');
  const ws = join(tmp, 'proj-a');
  mkdirSync(ws, { recursive: true });
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') };
  const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const testSpawnSpec = { command: process.execPath, prefixArgs: [mainEntry] };
  let bgPidToClean = null;
  let impostorServer = null;

  try {
    // 1. Install-channel detection across binary, npm (POSIX & Windows), ephemeral _npx, and source
    const binInfo = detectCliRuntimeInfo({ execPath: '/usr/local/bin/milestone-flow', compiledBinary: true });
    assert.equal(binInfo.channel, 'binary');
    assert.equal(binInfo.stable_cli_bin, '/usr/local/bin/milestone-flow');

    const npmPosix = detectCliRuntimeInfo({
      execPath: '/opt/homebrew/bin/node',
      argv1: '/opt/homebrew/lib/node_modules/milestone-flow/bin/milestone-flow.mjs',
      platform: 'darwin',
      compiledBinary: false,
      existsFn: (p) => p === '/opt/homebrew/bin/milestone-flow',
    });
    assert.equal(npmPosix.channel, 'npm');
    assert.equal(npmPosix.stable_cli_bin, '/opt/homebrew/bin/milestone-flow');
    assert.equal(npmPosix.is_ephemeral_npx, false);

    const npmWin = detectCliRuntimeInfo({
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      argv1: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\milestone-flow\\bin\\milestone-flow.mjs',
      platform: 'win32',
      compiledBinary: false,
      existsFn: (p) => p.replaceAll('/', '\\').endsWith('\\AppData\\Roaming\\npm\\milestone-flow.cmd'),
    });
    assert.equal(npmWin.channel, 'npm');
    assert.ok(npmWin.stable_cli_bin && npmWin.stable_cli_bin.endsWith('milestone-flow.cmd'));

    const npxInfo = detectCliRuntimeInfo({
      execPath: '/opt/homebrew/bin/node',
      argv1: '/var/cache/npm/_npx/deadbeef/node_modules/milestone-flow/bin/milestone-flow.mjs',
      platform: 'linux',
      compiledBinary: false,
    });
    assert.equal(npxInfo.channel, 'npx');
    assert.equal(npxInfo.is_ephemeral_npx, true);
    assert.equal(npxInfo.stable_cli_bin, null);

    // 2. Ephemeral _npx refused by install --host mcp and installStandaloneDesktopLauncher unless --bin is explicit
    const npxInstall = runInstallMcpCommand({
      workspace: ws,
      principal: 'owner:test',
      apply: false,
      env,
      forbiddenRoots: [join(tmp, 'forbidden')],
      runtimeInfo: npxInfo,
    });
    assert.equal(npxInstall.exitCode, 2);
    assert.equal(JSON.parse(npxInstall.stdout).error, 'ephemeral_npx_bin');

    assert.throws(
      () =>
        installStandaloneDesktopLauncher({
          appDir: join(tmp, 'Npx.app'),
          apply: false,
          platform: 'darwin',
          env,
          runtimeInfo: npxInfo,
        }),
      /ephemeral npx/i,
    );

    // 3. Desktop launchers invoke `open --autostart`; macOS exports PATH; Windows .cmd uses DisableDelayedExpansion + `call ` for .cmd npm shims
    const macApp = installStandaloneDesktopLauncher({
      appDir: join(tmp, 'AutoStart.app'),
      binPath: '/opt/homebrew/bin/milestone-flow',
      dataDir,
      apply: true,
      platform: 'darwin',
      env,
    });
    const macLauncher = readFileSync(macApp.executable_path, 'utf8');
    assert.ok(macLauncher.includes('export PATH='));
    assert.ok(macLauncher.includes('open --autostart'));

    const winNpmLauncher = installStandaloneDesktopLauncher({
      appDir: join(tmp, 'WinNpmApp'),
      binPath: join(tmp, 'npm', 'milestone-flow.cmd'),
      dataDir,
      apply: true,
      platform: 'win32',
      env,
    });
    const winCmd = readFileSync(winNpmLauncher.executable_path, 'utf8');
    assert.ok(winCmd.includes('setlocal DisableDelayedExpansion'));
    assert.ok(winCmd.includes('set "MF_BIN='));
    assert.ok(winCmd.includes('call "%%MF_BIN%%" open --autostart'));

    // 4. Upgrade guide outputs channel-appropriate steps
    const npmGuide = buildUpgradeGuide(npmPosix, 'darwin');
    assert.ok(npmGuide.commands.includes('milestone-flow stop'));
    assert.ok(npmGuide.commands.includes('npm install -g milestone-flow@latest'));
    assert.ok(npmGuide.commands.includes('milestone-flow restart'));

    // 5. In-process status, Web UI version badge, version drift, authenticated HMAC stop, and impostor rejection (sandbox-safe via app.inject)
    const stoppedStatus = await getStandaloneConsoleStatus({ dataDir, env });
    assert.equal(stoppedStatus.running, false);

    let inProcRunning = true;
    const inProcServer = createStandaloneConsoleServer({
      dataDir,
      port: 0,
      workspaces: [ws],
      startRunner: false,
      probeAdaptersOnStart: false,
      env,
      runtimeInfo: npmPosix,
      onShutdownRequested: () => {
        inProcRunning = false;
        void inProcServer.stop();
      },
    });
    const inProcStarted = await inProcServer.start();
    const injectFetch = async (url, init = {}) => {
      if (!inProcRunning) {
        throw new Error('ECONNREFUSED');
      }
      const parsed = new URL(String(url));
      const res = await inProcServer.app.inject({
        method: init.method ?? 'GET',
        url: `${parsed.pathname}${parsed.search}`,
        headers: { host: parsed.host, ...(init.headers ?? {}) },
        payload: typeof init.body === 'string' && init.body.length > 0 ? init.body : undefined,
      });
      return {
        status: res.statusCode,
        async json() { return JSON.parse(res.body); },
        async text() { return res.body; },
      };
    };

    const liveStatus = await getStandaloneConsoleStatus({ dataDir, env, fetchFn: injectFetch });
    assert.equal(liveStatus.running, true);
    assert.equal(liveStatus.running_version, MILESTONE_FLOW_CLI_VERSION);
    assert.equal(liveStatus.running_install_channel, 'npm');
    assert.equal(liveStatus.version_mismatch, false);

    // Web UI exposes non-sensitive app_version & install_channel badge
    const uiRoot = await inProcServer.app.inject({ method: 'GET', url: '/' });
    assert.equal(uiRoot.statusCode, 200);
    assert.ok(uiRoot.body.includes(`"app_version":"${MILESTONE_FLOW_CLI_VERSION}"`));
    assert.ok(uiRoot.body.includes('"install_channel":"npm"'));
    const uiJs = await inProcServer.app.inject({ method: 'GET', url: '/assets/app.js' });
    assert.equal(uiJs.statusCode, 200);
    assert.ok(uiJs.body.includes('data-mf-version="1"'));

    // Simulated version drift detection (installed CLI 0.4.0 vs older 0.3.0 running response)
    const driftStatus = await getStandaloneConsoleStatus({
      dataDir,
      env,
      fetchFn: async () => ({
        status: 200,
        async json() {
          return {
            application: 'milestone-flow',
            version: '0.3.0',
            install_channel: 'npm',
            instance_id: inProcStarted.instance_id,
          };
        },
        async text() { return ''; },
      }),
    });
    assert.equal(driftStatus.running, true);
    assert.equal(driftStatus.running_version, '0.3.0');
    assert.equal(driftStatus.version_mismatch, true);
    assert.ok(driftStatus.hint && driftStatus.hint.includes('milestone-flow restart'));

    // Authenticated stop proves HMAC first, calls /api/v1/host/shutdown, and removes state + lock
    const statePath = join(dataDir, 'console-state.json');
    const stopRes = await stopStandaloneConsole({ dataDir, env, fetchFn: injectFetch });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.already_stopped, false);
    assert.equal(existsSync(statePath), false);
    assert.equal(existsSync(join(dataDir, 'console.lock')), false);

    // Idempotent second stop reports already_stopped
    const stopAgain = await stopStandaloneConsole({ dataDir, env, fetchFn: injectFetch });
    assert.equal(stopAgain.ok, true);
    assert.equal(stopAgain.already_stopped, true);

    // Impostor loopback server MUST NOT receive any Bearer credential during stop
    const impostorAuthHeaders = [];
    const impostorStopFetch = async (url, init = {}) => {
      if (init.headers && (init.headers.authorization || init.headers.Authorization)) {
        impostorAuthHeaders.push(init.headers.authorization ?? init.headers.Authorization);
      }
      if (String(url).endsWith('/api/v1/health')) {
        return {
          status: 200,
          async json() { return { application: 'milestone-flow', version: '0.3.0', instance_id: 'fake-inst' }; },
          async text() { return '{}'; },
        };
      }
      return {
        status: 200,
        async json() { return { ok: true, instance_id: 'fake-inst', proof: '0'.repeat(64) }; },
        async text() { return '{}'; },
      };
    };
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        instance_id: 'fake-inst',
        pid: process.pid,
        endpoint: 'http://127.0.0.1:59999',
        data_dir: dataDir,
        started_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => stopStandaloneConsole({ dataDir, env, fetchFn: impostorStopFetch }),
      /SERVER_IDENTITY_MISMATCH|server identity verification/i,
    );
    assert.deepEqual(impostorAuthHeaders, [], 'Impostor server MUST NEVER receive Bearer credentials on stop');
    rmSync(statePath, { force: true });

    // 6. Real cross-process detached autostart + legacy v0.3.0 state restart + live TCP stop (runs whenever loopback TCP connect is permitted)
    let loopbackTcpAllowed = false;
    const probeSrv = createRawHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    try {
      await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
      const pPort = probeSrv.address().port;
      const pRes = await fetch(`http://127.0.0.1:${pPort}/`);
      loopbackTcpAllowed = pRes.status === 200;
    } catch {
      loopbackTcpAllowed = false;
    } finally {
      await new Promise((r) => probeSrv.close(() => r()));
    }

    if (loopbackTcpAllowed) {
      const liveDir = join(tmp, 'live-detached');
      const autoOpen = await openStandaloneConsole({
        dataDir: liveDir,
        noOpen: true,
        autostart: true,
        autostartPort: 0,
        spawnSpec: testSpawnSpec,
        env,
      });
      assert.equal(autoOpen.ok, true);
      assert.equal(autoOpen.auto_started, true);
      assert.equal(autoOpen.running_version, MILESTONE_FLOW_CLI_VERSION);

      const liveSt = await getStandaloneConsoleStatus({ dataDir: liveDir, env });
      assert.equal(liveSt.running, true);
      bgPidToClean = liveSt.pid;

      // Strip cli_version/install_channel to simulate a running v0.3.0 state file before restart
      const liveStatePath = join(liveDir, 'console-state.json');
      const liveState = JSON.parse(readFileSync(liveStatePath, 'utf8'));
      delete liveState.cli_version;
      delete liveState.install_channel;
      writeFileSync(liveStatePath, JSON.stringify(liveState, null, 2) + '\n', { mode: 0o600 });

      const restarted = await restartStandaloneConsole({
        dataDir: liveDir,
        port: 0,
        workspaces: [ws],
        open: true,
        noOpen: true,
        spawnSpec: testSpawnSpec,
        env,
      });
      assert.equal(restarted.ok, true);
      assert.equal(restarted.restarted, true);
      assert.notEqual(restarted.instance_id, liveSt.instance_id);
      assert.equal(restarted.version, MILESTONE_FLOW_CLI_VERSION);
      bgPidToClean = restarted.pid;

      const stoppedLive = await stopStandaloneConsole({ dataDir: liveDir, env });
      assert.equal(stoppedLive.ok, true);
      assert.equal(stoppedLive.stopped, true);
      assert.equal(existsSync(liveStatePath), false);
      assert.equal(existsSync(join(liveDir, 'console.lock')), false);
      bgPidToClean = null;
    }

    // 7. CLI upgrade & status subcommands work cleanly through runMilestoneFlowCliAsync
    const upgCli = await runMilestoneFlowCliAsync({ argv: ['upgrade', '--data-dir', join(tmp, 'empty-dir')], env });
    assert.equal(upgCli.exitCode, 0, upgCli.stderr);
    const upgDoc = JSON.parse(upgCli.stdout);
    assert.equal(upgDoc.cli_version, MILESTONE_FLOW_CLI_VERSION);
    assert.equal(upgDoc.console_running, false);
  } finally {
    if (impostorServer) {
      await new Promise((r) => impostorServer.close(() => r()));
    }
    if (bgPidToClean) {
      try { await stopStandaloneConsole({ dataDir, env, timeoutMs: 3000 }); } catch { /* ignore */ }
      try { process.kill(bgPidToClean, 'SIGTERM'); } catch { /* ignore */ }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function cleanupTrackedTestPids(tracked) {
  const byPid = new Map();
  for (const item of tracked) {
    if (!item || !Number.isSafeInteger(item.pid) || item.pid <= 1 || item.pid === process.pid) continue;
    if (!byPid.has(item.pid) || (!byPid.get(item.pid)?.birth && item.birth)) {
      byPid.set(item.pid, item);
    }
  }
  const verifySameLive = (item) => {
    try {
      process.kill(item.pid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') return false;
    }
    if (process.platform === 'win32') return true;
    if (!item.birth) return false;
    const live = inspectProcessBirth(item.pid);
    return Boolean(live.identity && matchesPersistedProcessIdentity(live.identity, item.birth));
  };
  const signaled = [];
  for (const item of byPid.values()) {
    if (verifySameLive(item)) {
      try { process.kill(item.pid, 'SIGTERM'); } catch { /* ignore */ }
      signaled.push(item);
    }
  }
  if (signaled.length > 0) {
    await new Promise((r) => setTimeout(r, 250));
    for (const item of signaled) {
      if (verifySameLive(item)) {
        try { process.kill(item.pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
  }
}

function trackTestPid(tracked, pid, knownBirth = null) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  const birth = knownBirth ?? (process.platform !== 'win32' ? inspectProcessBirth(pid).identity : null);
  tracked.push({ pid, birth });
}

test('CONS-17: R2 hardening — legacy v0.3.0 404 stop/restart + port preservation, PID-reuse lock recovery, SIGTERM-ignoring startup cleanup, concurrent autostart, yarn dlx, and Windows %TEMP% verbatim launcher', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-r2-')));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') };
  const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const testSpawnSpec = { command: process.execPath, prefixArgs: [mainEntry] };
  const cleanupPids = [];
  const cleanupDirs = [];
  let blockerServer = null;

  try {
    // 1. yarn dlx ephemeral paths are detected and refused by install --host mcp
    for (const yarnPath of [
      '/tmp/xfs-abc123/dlx-9999/node_modules/milestone-flow/bin/milestone-flow.mjs',
      '/var/cache/.yarn/berry/cache/milestone-flow/bin/milestone-flow.mjs',
      '/tmp/yarn/dlx/1234/node_modules/milestone-flow/bin/milestone-flow.mjs',
    ]) {
      const yInfo = detectCliRuntimeInfo({
        execPath: '/usr/local/bin/node',
        argv1: yarnPath,
        platform: 'linux',
        compiledBinary: false,
      });
      assert.equal(yInfo.channel, 'npx', yarnPath);
      assert.equal(yInfo.is_ephemeral_npx, true, yarnPath);
    }

    // 2. Windows .cmd launcher preserves literal %TEMP%, ^, &, ! byte-for-byte without call double-expansion, and rejects quotes
    const trickyBin = join(tmp, 'a%TEMP%&b^c!d', 'milestone-flow.cmd');
    const trickyData = join(tmp, 'dir%TEMP%&x^y!z');
    const winTricky = installStandaloneDesktopLauncher({
      appDir: join(tmp, 'WinTricky'),
      binPath: trickyBin,
      dataDir: trickyData,
      apply: true,
      platform: 'win32',
      env,
    });
    const cmdText = readFileSync(winTricky.executable_path, 'utf8');
    assert.ok(cmdText.includes('setlocal DisableDelayedExpansion'));
    assert.ok(cmdText.includes(`set "MF_BIN=${trickyBin.replaceAll('%', '%%')}"`));
    assert.ok(cmdText.includes(`set "MF_DATA=${trickyData.replaceAll('%', '%%')}"`));
    assert.ok(cmdText.includes('call "%%MF_BIN%%" open --autostart --data-dir "%%MF_DATA%%"'));
    // Simulate exact cmd.exe batch parsing (pass 1 on set lines -> %% becomes %; pass 1 on call -> %%VAR%% becomes %VAR%; pass 2 inside call -> single %VAR% lookup, no recursive expansion)
    const simEnv = { TEMP: 'C:\\SHOULD_NOT_EXPAND' };
    for (const line of cmdText.split('\r\n')) {
      if (line.startsWith('set "') && line.endsWith('"')) {
        const inner = line.slice(5, -1).replaceAll('%%', '%');
        const eq = inner.indexOf('=');
        simEnv[inner.slice(0, eq)] = inner.slice(eq + 1);
      }
    }
    assert.equal(simEnv.MF_BIN, trickyBin);
    assert.equal(simEnv.MF_DATA, trickyData);
    if (process.platform === 'win32') {
      mkdirSync(dirname(trickyBin), { recursive: true });
      const dumpJs = join(tmp, 'dump-argv.mjs');
      const dumpOut = join(tmp, 'dump-argv.json');
      writeFileSync(dumpJs, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(dumpOut)}, JSON.stringify(process.argv.slice(2)));\n`);
      writeFileSync(trickyBin, `@echo off\r\n"${process.execPath}" "${dumpJs}" %*\r\n`);
      const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
      const winRun = spawnSync(comspec, ['/d', '/c', winTricky.executable_path], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
        env: { ...env, TEMP: 'C:\\SHOULD_NOT_EXPAND' },
      });
      assert.equal(winRun.status, 0, winRun.stderr || winRun.stdout);
      const gotArgv = JSON.parse(readFileSync(dumpOut, 'utf8'));
      assert.deepStrictEqual(gotArgv, ['open', '--autostart', '--data-dir', trickyData]);
    }
    assert.throws(
      () =>
        installStandaloneDesktopLauncher({
          appDir: join(tmp, 'WinQuote'),
          binPath: join(tmp, 'bad"quote', 'milestone-flow.exe'),
          apply: false,
          platform: 'win32',
          env,
        }),
      /double-quote/i,
    );

    // 3. Startup timeout cleans up even a SIGTERM-ignoring child with zero lingering process
    const hangDir = join(tmp, 'hang-start');
    mkdirSync(hangDir, { recursive: true });
    const pidFile = join(tmp, 'hang-child.pid');
    const hangScript = join(tmp, 'hang-child.mjs');
    writeFileSync(
      hangScript,
      `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 15000);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    await assert.rejects(
      () =>
        spawnDetachedStandaloneServe({
          dataDir: hangDir,
          timeoutMs: 1000,
          spawnSpec: { command: process.execPath, prefixArgs: [hangScript] },
          env,
        }),
      (err) => Boolean(err && err.reason_code === 'CONSOLE_START_TIMEOUT'),
    );
    await new Promise((r) => setTimeout(r, 350));
    if (existsSync(pidFile)) {
      const hungPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isSafeInteger(hungPid) && hungPid > 1);
      let stillAlive = false;
      try {
        process.kill(hungPid, 0);
        stillAlive = true;
      } catch (err) {
        stillAlive = err && err.code !== 'ESRCH';
      }
      assert.equal(stillAlive, false, `SIGTERM-ignoring startup child PID ${hungPid} MUST be terminated on timeout`);
    }

    // 4. PID-reuse crash recovery via birth_identity mismatch (works offline in sandbox too)
    if (process.platform !== 'win32') {
      const reuseDir = join(tmp, 'pid-reuse-birth');
      mkdirSync(reuseDir, { recursive: true });
      const selfBirth = inspectProcessBirth(process.pid).identity;
      assert.ok(selfBirth);
      const staleBirth = {
        ...selfBirth,
        start_sec: String(Math.max(1, Number(selfBirth.start_sec) - 7200)),
        ...(typeof selfBirth.start_ticks === 'string' && /^[0-9]+$/.test(selfBirth.start_ticks)
          ? { start_ticks: (BigInt(selfBirth.start_ticks) + 1n).toString() }
          : {}),
      };
      // Write lock & state owned by CURRENT live process.pid, but with stale birth_identity (simulating OS PID reuse!)
      writeFileSync(
        join(reuseDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: process.pid, instance_id: 'crashed-inst', created_at: new Date().toISOString(), birth_identity: staleBirth }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(reuseDir, 'console-state.json'),
        JSON.stringify({ version: 1, instance_id: 'crashed-inst', pid: process.pid, endpoint: 'http://127.0.0.1:1', data_dir: reuseDir, started_at: new Date().toISOString(), birth_identity: staleBirth }),
        { mode: 0o600 },
      );
      const staleStop = await stopStandaloneConsole({
        dataDir: reuseDir,
        env,
        fetchFn: async () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; },
      });
      assert.equal(staleStop.ok, true);
      assert.equal(staleStop.already_stopped, true);
      assert.equal(staleStop.stale_cleaned, true);
      assert.equal(existsSync(join(reuseDir, 'console.lock')), false);
      assert.equal(existsSync(join(reuseDir, 'console-state.json')), false);

      // Even if lock was NOT cleaned first, createStandaloneConsoleServer().start() reclaims PID-reused lock cleanly!
      writeFileSync(
        join(reuseDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: process.pid, instance_id: 'crashed-inst-2', created_at: new Date().toISOString(), birth_identity: staleBirth }),
        { mode: 0o600 },
      );
      const srvAfterReuse = createStandaloneConsoleServer({
        dataDir: reuseDir,
        port: 0,
        startRunner: false,
        probeAdaptersOnStart: false,
        env,
      });
      const startedAfterReuse = await srvAfterReuse.start();
      assert.ok(startedAfterReuse.endpoint);
      await srvAfterReuse.stop();
    }

    // 5. Real loopback TCP cross-version v0.3.0 stop/restart + exact port preservation + occupied port pre-check + concurrent autostart
    let loopbackTcpAllowed = false;
    const probeSrv = createRawHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    try {
      await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
      const pPort = probeSrv.address().port;
      const pRes = await fetch(`http://127.0.0.1:${pPort}/`);
      loopbackTcpAllowed = pRes.status === 200;
    } catch {
      loopbackTcpAllowed = false;
    } finally {
      await new Promise((r) => probeSrv.close(() => r()));
    }

    if (loopbackTcpAllowed && process.platform !== 'win32') {
      // 5a. Real legacy v0.3.0-protocol child server (HMAC server-proof YES, /api/v1/host/shutdown -> HTTP 404, SIGTERM -> clean exit)
      const legacyDir = join(tmp, 'legacy-030');
      mkdirSync(legacyDir, { recursive: true });
      cleanupDirs.push(legacyDir);
      const legacyScript = join(tmp, 'legacy-030-server.mjs');
      writeFileSync(
        legacyScript,
        `import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

const dataDir = process.argv[2];
const instanceId = randomUUID();
const ctrlToken = ['mf', 'ctrl'].join('-') + '-' + randomBytes(24).toString('hex');
const keyId = createHash('sha256').update(ctrlToken).digest('hex').slice(0, 16);
writeFileSync(join(dataDir, 'console-auth.json'), JSON.stringify({
  version: 1,
  created_at: new Date().toISOString(),
  userInstallations: {
    [ctrlToken]: { actor_kind: 'control', principal: 'owner:legacy', scopes: ['project.register'] },
  },
}), { mode: 0o600 });
writeFileSync(join(dataDir, 'console.lock'), JSON.stringify({
  version: 1, pid: process.pid, instance_id: instanceId, created_at: new Date().toISOString(),
}), { mode: 0o600 });

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url === '/api/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ application: 'milestone-flow', protocol_version: '1.0', mode: 'standalone', version: '0.3.0', instance_id: instanceId }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/host/server-proof') {
      const parsed = JSON.parse(bodyText || '{}');
      if (parsed.key_id !== keyId) { res.writeHead(403); res.end('{}'); return; }
      const origin = 'http://127.0.0.1:' + server.address().port;
      const proof = createHmac('sha256', ctrlToken).update('milestone-flow:standalone-server-proof:v1:' + instanceId + ':' + origin + ':' + parsed.challenge, 'utf8').digest('hex');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance_id: instanceId, proof }));
      return;
    }
    // Legacy v0.3.0 does NOT have POST /api/v1/host/shutdown -> 404!
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });
});

function listenNonDefault() {
  server.listen(0, '127.0.0.1', () => {
    if (server.address().port === 55556) {
      server.close(() => listenNonDefault());
      return;
    }
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    writeFileSync(join(dataDir, 'console-state.json'), JSON.stringify({
      version: 1, instance_id: instanceId, pid: process.pid, endpoint, data_dir: dataDir, started_at: new Date().toISOString(),
    }), { mode: 0o600 });
    process.stdout.write(endpoint + '\\n');
  });
}
listenNonDefault();

process.on('SIGTERM', () => {
  server.close(() => {
    try { unlinkSync(join(dataDir, 'console-state.json')); } catch {}
    try { unlinkSync(join(dataDir, 'console.lock')); } catch {}
    process.exit(0);
  });
});
`,
      );
      const legacyChild = spawn(process.execPath, [legacyScript, legacyDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      trackTestPid(cleanupPids, legacyChild.pid);
      const legacyEndpoint = await new Promise((resolveEp, rejectEp) => {
        let out = '';
        const t = setTimeout(() => rejectEp(new Error('legacy 0.3.0 server timeout')), 5000);
        legacyChild.stdout.on('data', (c) => {
          out += c.toString('utf8');
          if (out.includes('\n')) {
            clearTimeout(t);
            resolveEp(out.trim());
          }
        });
      });
      const legacyPort = Number(new URL(legacyEndpoint).port);
      assert.ok(legacyPort > 0 && legacyPort !== 55556);

      // status detects v0.3.0 drift
      const st030 = await getStandaloneConsoleStatus({ dataDir: legacyDir, env });
      assert.equal(st030.running, true);
      assert.equal(st030.running_version, '0.3.0');
      assert.equal(st030.version_mismatch, true);

      // restart (WITHOUT --port) cleanly stops legacy v0.3.0 via HMAC-verified SIGTERM AND preserves exact non-default port!
      const upgraded = await restartStandaloneConsole({
        dataDir: legacyDir,
        spawnSpec: testSpawnSpec,
        env,
      });
      trackTestPid(cleanupPids, upgraded.pid);
      assert.equal(upgraded.ok, true);
      assert.equal(upgraded.restarted, true);
      assert.equal(upgraded.previous_version, '0.3.0');
      assert.equal(upgraded.version, MILESTONE_FLOW_CLI_VERSION);
      assert.equal(Number(new URL(upgraded.endpoint).port), legacyPort, 'restart MUST preserve non-default port');

      // restart with an occupied explicit port MUST fail with PORT_IN_USE WITHOUT stopping the healthy console!
      blockerServer = createRawHttpServer((_req, res) => { res.writeHead(200); res.end('busy'); });
      await new Promise((r) => blockerServer.listen(0, '127.0.0.1', r));
      const busyPort = blockerServer.address().port;
      await assert.rejects(
        () => restartStandaloneConsole({ dataDir: legacyDir, port: busyPort, spawnSpec: testSpawnSpec, env }),
        (err) => Boolean(err && err.reason_code === 'PORT_IN_USE'),
      );
      const stillHealthy = await getStandaloneConsoleStatus({ dataDir: legacyDir, env });
      assert.equal(stillHealthy.running, true);
      assert.equal(stillHealthy.instance_id, upgraded.instance_id);

      await stopStandaloneConsole({ dataDir: legacyDir, env });

      // 5b. Concurrent open --autostart race (4 simultaneous double-click calls on one fresh dataDir -> 4/4 succeed!)
      const raceDir = join(tmp, 'autostart-race');
      cleanupDirs.push(raceDir);
      const raceResults = await Promise.all([
        openStandaloneConsole({ dataDir: raceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: testSpawnSpec, env }),
        openStandaloneConsole({ dataDir: raceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: testSpawnSpec, env }),
        openStandaloneConsole({ dataDir: raceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: testSpawnSpec, env }),
        openStandaloneConsole({ dataDir: raceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: testSpawnSpec, env }),
      ]);
      for (const r of raceResults) {
        assert.equal(r.ok, true);
        assert.equal(r.endpoint, raceResults[0].endpoint);
      }
      const raceStatus = await getStandaloneConsoleStatus({ dataDir: raceDir, env });
      assert.equal(raceStatus.running, true);
      trackTestPid(cleanupPids, raceStatus.pid);
      await stopStandaloneConsole({ dataDir: raceDir, env });
    }
  } finally {
    if (blockerServer) {
      await new Promise((r) => blockerServer.close(() => r()));
    }
    for (const d of cleanupDirs) {
      for (const f of ['console-state.json', 'console.lock']) {
        try {
          const p = join(d, f);
          if (existsSync(p)) {
            const parsed = JSON.parse(readFileSync(p, 'utf8'));
            if (typeof parsed?.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 1) {
              trackTestPid(cleanupPids, parsed.pid, parsed.birth_identity ?? null);
            }
          }
        } catch { /* ignore */ }
      }
      try { await stopStandaloneConsole({ dataDir: d, env, timeoutMs: 2500 }); } catch { /* ignore */ }
    }
    await cleanupTrackedTestPids(cleanupPids);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CONS-18: R3 hardening — live birth_identity lock survives EHOSTUNREACH/ENETUNREACH/ECONNREFUSED, delayed concurrent autostart loser cannot resurrect after stop, and dlx-tools is not ephemeral', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-standalone-r3-')));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, MILESTONE_FLOW_HOME: join(tmp, 'mf-home') };
  const mainEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const testSpawnSpec = { command: process.execPath, prefixArgs: [mainEntry] };
  const cleanupPids = [];
  const cleanupDirs = [];

  try {
    // 1. Tight yarn dlx matching: non-numeric dlx-tools directory is NOT ephemeral
    const nonEphemeralDlx = detectCliRuntimeInfo({
      execPath: '/usr/local/bin/node',
      argv1: '/var/projects/dlx-tools/node_modules/milestone-flow/bin/milestone-flow.mjs',
      platform: 'linux',
      compiledBinary: false,
    });
    assert.equal(nonEphemeralDlx.is_ephemeral_npx, false);
    assert.equal(nonEphemeralDlx.channel, 'npm');

    // 2. Live verified birth_identity lock/state MUST survive EHOSTUNREACH, ENETUNREACH, and ECONNREFUSED
    if (process.platform !== 'win32') {
      const liveGuardDir = join(tmp, 'live-lock-guard');
      mkdirSync(liveGuardDir, { recursive: true });
      const selfBirth = inspectProcessBirth(process.pid).identity;
      assert.ok(selfBirth);
      writeFileSync(
        join(liveGuardDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: process.pid, instance_id: 'live-guard-inst', created_at: new Date().toISOString(), birth_identity: selfBirth }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(liveGuardDir, 'console-state.json'),
        JSON.stringify({ version: 1, instance_id: 'live-guard-inst', pid: process.pid, endpoint: 'http://127.0.0.1:1', data_dir: liveGuardDir, started_at: new Date().toISOString(), birth_identity: selfBirth }),
        { mode: 0o600 },
      );
      for (const errCode of ['EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED']) {
        await assert.rejects(
          () =>
            stopStandaloneConsole({
              dataDir: liveGuardDir,
              env,
              fetchFn: async () => { const e = new Error(`connect ${errCode}`); e.code = errCode; throw e; },
            }),
          (err) => Boolean(err && err.reason_code === 'SERVER_IDENTITY_MISMATCH'),
          `stop must keep live lock on ${errCode}`,
        );
        assert.equal(existsSync(join(liveGuardDir, 'console.lock')), true, `live lock must survive ${errCode}`);
        assert.equal(existsSync(join(liveGuardDir, 'console-state.json')), true, `live state must survive ${errCode}`);
      }
      const secondSrv = createStandaloneConsoleServer({
        dataDir: liveGuardDir,
        port: 0,
        startRunner: false,
        probeAdaptersOnStart: false,
        env,
      });
      await assert.rejects(
        () => secondSrv.start(),
        (err) => Boolean(err && err.reason_code === 'CONSOLE_ALREADY_RUNNING'),
      );
      assert.equal(existsSync(join(liveGuardDir, 'console.lock')), true);

      // 2b. v0.4.0+ unverified birth_identity_state MUST fail closed (NOT be mistaken for legacy v0.3.0) even on ECONNREFUSED!
      const unverifiedDir = join(tmp, 'unverified-birth-guard');
      mkdirSync(unverifiedDir, { recursive: true });
      writeFileSync(
        join(unverifiedDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: process.pid, instance_id: 'unverified-inst', created_at: new Date().toISOString(), birth_identity_state: 'unverified' }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(unverifiedDir, 'console-state.json'),
        JSON.stringify({ version: 1, instance_id: 'unverified-inst', pid: process.pid, endpoint: 'http://127.0.0.1:1', data_dir: unverifiedDir, started_at: new Date().toISOString(), cli_version: MILESTONE_FLOW_CLI_VERSION, birth_identity_state: 'unverified' }),
        { mode: 0o600 },
      );
      await assert.rejects(
        () => stopStandaloneConsole({ dataDir: unverifiedDir, env }),
        (err) => Boolean(err && err.reason_code === 'SERVER_IDENTITY_MISMATCH'),
      );
      assert.equal(existsSync(join(unverifiedDir, 'console.lock')), true);
      const unverifiedSecond = createStandaloneConsoleServer({
        dataDir: unverifiedDir,
        port: 0,
        startRunner: false,
        probeAdaptersOnStart: false,
        env,
      });
      await assert.rejects(
        () => unverifiedSecond.start(),
        (err) => Boolean(err && err.reason_code === 'CONSOLE_ALREADY_RUNNING'),
      );
      assert.equal(existsSync(join(unverifiedDir, 'console.lock')), true);

      // 2c. Cross-source birth_identity (e.g. attempt_supervisor vs ps_lstart): >5s gap proves PID reuse & self-heals; <=5s stays fail-closed!
      const altSource = selfBirth.source === 'ps_lstart' ? 'attempt_supervisor' : 'ps_lstart';
      const staleCrossSource = {
        ...selfBirth,
        source: altSource,
        start_sec: String(Math.max(1, Number(selfBirth.start_sec) - 7200)),
        start_usec: '0',
      };
      delete staleCrossSource.start_ticks;
      const closeCrossSource = {
        ...selfBirth,
        source: altSource,
        start_sec: String(Math.max(1, Number(selfBirth.start_sec) - 3)),
        start_usec: '0',
      };
      delete closeCrossSource.start_ticks;
      assert.equal(isPersistedOwnerPotentiallyAlive(selfBirth, staleCrossSource), false);
      assert.equal(isPersistedOwnerPotentiallyAlive(selfBirth, closeCrossSource), true);

      const crossReuseDir = join(tmp, 'cross-source-reuse');
      mkdirSync(crossReuseDir, { recursive: true });
      writeFileSync(
        join(crossReuseDir, 'console.lock'),
        JSON.stringify({ version: 1, pid: process.pid, instance_id: 'cross-stale-inst', created_at: new Date().toISOString(), birth_identity: staleCrossSource, birth_identity_state: 'verified' }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(crossReuseDir, 'console-state.json'),
        JSON.stringify({ version: 1, instance_id: 'cross-stale-inst', pid: process.pid, endpoint: 'http://127.0.0.1:1', data_dir: crossReuseDir, started_at: new Date().toISOString(), birth_identity: staleCrossSource, birth_identity_state: 'verified' }),
        { mode: 0o600 },
      );
      const crossStop = await stopStandaloneConsole({ dataDir: crossReuseDir, env });
      assert.equal(crossStop.stale_cleaned, true);
      assert.equal(existsSync(join(crossReuseDir, 'console.lock')), false);
      assert.equal(existsSync(join(crossReuseDir, 'console-state.json')), false);
    }

    // 3. Delayed concurrent autostart loser MUST be terminated before returning so it CANNOT resurrect after stop
    let loopbackTcpAllowed = false;
    const probeSrv = createRawHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    try {
      await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
      const pPort = probeSrv.address().port;
      const pRes = await fetch(`http://127.0.0.1:${pPort}/`);
      loopbackTcpAllowed = pRes.status === 200;
    } catch {
      loopbackTcpAllowed = false;
    } finally {
      await new Promise((r) => probeSrv.close(() => r()));
    }

    if (loopbackTcpAllowed && process.platform !== 'win32') {
      const delayRaceDir = join(tmp, 'autostart-delay-race');
      cleanupDirs.push(delayRaceDir);
      const delayPidFile = join(tmp, 'delayed-serve.pid');
      const delayScript = join(tmp, 'delayed-serve.mjs');
      writeFileSync(
        delayScript,
        `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(delayPidFile)}, String(process.pid));
setTimeout(() => process.exit(0), 12000);
await new Promise((r) => setTimeout(r, 900));
const res = spawnSync(process.execPath, [${JSON.stringify(mainEntry)}, ...process.argv.slice(2)], { stdio: 'ignore' });
process.exit(res.status ?? 1);
`,
      );
      const [fastRes, slowRes] = await Promise.all([
        openStandaloneConsole({ dataDir: delayRaceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: testSpawnSpec, env }),
        openStandaloneConsole({ dataDir: delayRaceDir, noOpen: true, autostart: true, autostartPort: 0, spawnSpec: { command: process.execPath, prefixArgs: [delayScript] }, env }),
      ]);
      assert.equal(fastRes.ok, true);
      assert.equal(slowRes.ok, true);
      assert.equal(slowRes.endpoint, fastRes.endpoint);
      const delayStop = await stopStandaloneConsole({ dataDir: delayRaceDir, env });
      assert.equal(delayStop.ok, true);
      assert.equal(delayStop.stopped, true);
      await new Promise((r) => setTimeout(r, 1200));
      const afterDelayStatus = await getStandaloneConsoleStatus({ dataDir: delayRaceDir, env });
      assert.equal(afterDelayStatus.running, false, 'Delayed concurrent autostart loser MUST NOT resurrect console after stop');
      assert.equal(existsSync(join(delayRaceDir, 'console.lock')), false);
    }
  } finally {
    for (const d of cleanupDirs) {
      for (const f of ['console-state.json', 'console.lock']) {
        try {
          const p = join(d, f);
          if (existsSync(p)) {
            const parsed = JSON.parse(readFileSync(p, 'utf8'));
            if (typeof parsed?.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 1) {
              trackTestPid(cleanupPids, parsed.pid, parsed.birth_identity ?? null);
            }
          }
        } catch { /* ignore */ }
      }
      try { await stopStandaloneConsole({ dataDir: d, env, timeoutMs: 2500 }); } catch { /* ignore */ }
    }
    await cleanupTrackedTestPids(cleanupPids);
    rmSync(tmp, { recursive: true, force: true });
  }
});
