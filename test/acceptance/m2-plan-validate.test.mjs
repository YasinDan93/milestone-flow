import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runMilestoneFlowCli } from '../../src/cli/main.ts';
import { runOssExport } from '../../src/release/export.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, '..', '..');
const PINNED_IMG = `node@sha256:${'a'.repeat(64)}`;

function setupSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-plan-val-')));
  const home = join(root, 'home');
  const mfHome = join(root, 'mf-home');
  const ws = join(root, 'workspace');
  const forbiddenRoot = join(root, 'forbidden');
  for (const d of [home, mfHome, ws, forbiddenRoot]) {
    mkdirSync(d, { recursive: true });
  }
  const env = {
    HOME: home,
    USERPROFILE: home,
    MILESTONE_FLOW_HOME: mfHome,
    CLAUDECODE: '1', // plan validate MUST remain usable by coding agents!
  };
  return {
    root,
    home,
    mfHome,
    ws,
    forbiddenRoot,
    env,
    writePlan(name, obj) {
      const p = join(root, name);
      writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return p;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function validPlanBase(extra = {}) {
  return {
    milestone_id: 'M-V020-DESIGN',
    title: 'Design-first milestone',
    budget_limit_units: 8,
    packages: [{ package_id: 'pkg-core' }],
    cards: [
      {
        card_id: 'spec-card',
        package_id: 'pkg-core',
        mode: 'read',
        allowed_paths: [],
        initial_prompt: 'Inspect architecture.',
        model: 'offline-fixture',
        checks: [],
      },
      {
        card_id: 'impl-a',
        package_id: 'pkg-core',
        depends_on: ['spec-card'],
        allowed_paths: ['src/a.ts'],
        extra_readonly_paths: ['README.md'],
        initial_prompt: 'Implement A.',
        model: 'offline-fixture',
        checks: [{ id: 'chk-a', executable: '/usr/bin/true', argv: [], timeout_seconds: 10 }],
      },
      {
        card_id: 'impl-b',
        package_id: 'pkg-core',
        depends_on: ['impl-a'],
        allowed_paths: ['src/b'],
        initial_prompt: 'Implement B.',
        model: 'offline-fixture',
        checks: [{ id: 'chk-b', executable: '/usr/bin/true', argv: [], timeout_seconds: 10, network_policy: 'none' }],
      },
    ],
    ...extra,
  };
}

test('PLAN-VAL-01: valid plan passes standalone and with --workspace even under agent env markers with zero workspace writes', () => {
  const sb = setupSandbox();
  try {
    const planPath = sb.writePlan('good.json', validPlanBase({ check_runtime: { container_image: PINNED_IMG, runtime: 'docker' } }));
    const r1 = runMilestoneFlowCli({
      argv: ['plan', 'validate', '--plan', planPath],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'linux',
    });
    assert.equal(r1.exitCode, 0, r1.stdout || r1.stderr);
    const b1 = JSON.parse(r1.stdout);
    assert.equal(b1.action, 'plan_validate');
    assert.equal(b1.valid, true);
    assert.equal(b1.milestone_id, 'M-V020-DESIGN');
    assert.ok(typeof b1.plan_digest === 'string' && b1.plan_digest.startsWith('sha256:'));
    assert.deepEqual(b1.summary, {
      packages: 1,
      cards: 3,
      write_cards: 2,
      read_cards: 1,
      checks: 2,
      budget_limit_units: 8,
      has_check_runtime: true,
    });
    assert.deepEqual(b1.errors, []);
    assert.deepEqual(b1.warnings, []);

    const r2 = runMilestoneFlowCli({
      argv: ['plan', 'validate', '--plan', planPath, '--workspace', sb.ws],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      platform: 'linux',
    });
    assert.equal(r2.exitCode, 0, r2.stdout || r2.stderr);
    assert.equal(JSON.parse(r2.stdout).valid, true);
    assert.equal(existsSync(join(sb.ws, '.milestone-flow')), false, 'plan validate must never write to workspace');
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-02: detects lexical overlaps standalone and filesystem symlink overlaps with --workspace', () => {
  const sb = setupSandbox();
  try {
    // 1. Standalone parent/child directory overlap
    const overlapPlan = sb.writePlan(
      'overlap.json',
      validPlanBase({
        cards: [
          {
            card_id: 'c1',
            package_id: 'pkg-core',
            allowed_paths: ['src'],
            initial_prompt: 'Edit src.',
            model: 'offline-fixture',
            checks: [{ id: 't1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
          {
            card_id: 'c2',
            package_id: 'pkg-core',
            allowed_paths: ['src/sub/file.ts'],
            initial_prompt: 'Edit nested file.',
            model: 'offline-fixture',
            checks: [{ id: 't2', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
        ],
      }),
    );
    const rLex = runMilestoneFlowCli({
      argv: ['plan', 'validate', '--plan', overlapPlan],
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(rLex.exitCode, 2);
    const bLex = JSON.parse(rLex.stdout);
    assert.equal(bLex.valid, false);
    assert.ok(bLex.errors.some((e) => e.code === 'overlapping_write_scopes'));

    // 2. Workspace symlink overlap (POSIX only)
    if (process.platform !== 'win32') {
      mkdirSync(join(sb.ws, 'real-dir'), { recursive: true });
      writeFileSync(join(sb.ws, 'real-dir', 'item.ts'), 'export const x = 1;\n');
      symlinkSync(join(sb.ws, 'real-dir'), join(sb.ws, 'alias-dir'));

      const symPlan = sb.writePlan(
        'sym.json',
        validPlanBase({
          cards: [
            {
              card_id: 'c1',
              package_id: 'pkg-core',
              allowed_paths: ['real-dir/item.ts'],
              initial_prompt: 'Edit real.',
              model: 'offline-fixture',
              checks: [{ id: 't1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            },
            {
              card_id: 'c2',
              package_id: 'pkg-core',
              allowed_paths: ['alias-dir/item.ts'],
              initial_prompt: 'Edit alias.',
              model: 'offline-fixture',
              checks: [{ id: 't2', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            },
          ],
        }),
      );
      const rSym = runMilestoneFlowCli({
        argv: ['plan', 'validate', '--plan', symPlan, '--workspace', sb.ws],
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(rSym.exitCode, 2);
      const bSym = JSON.parse(rSym.stdout);
      assert.equal(bSym.valid, false);
      assert.ok(bSym.errors.some((e) => e.code === 'overlapping_write_scopes'));
    }
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-03: rejects dependency cycles, loopback_only, reviewer adapters, unpinned container images, and embedded secrets without echoing secret text', () => {
  const sb = setupSandbox();
  try {
    // 1. Cycle
    const cyclePlan = sb.writePlan(
      'cycle.json',
      validPlanBase({
        cards: [
          {
            card_id: 'a',
            package_id: 'pkg-core',
            depends_on: ['b'],
            allowed_paths: ['a.ts'],
            initial_prompt: 'A',
            model: 'offline',
            checks: [{ id: 'ca', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
          {
            card_id: 'b',
            package_id: 'pkg-core',
            depends_on: ['a'],
            allowed_paths: ['b.ts'],
            initial_prompt: 'B',
            model: 'offline',
            checks: [{ id: 'cb', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
        ],
      }),
    );
    const rCycle = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', cyclePlan], env: sb.env });
    assert.equal(rCycle.exitCode, 2);
    assert.ok(JSON.parse(rCycle.stdout).errors.some((e) => e.code === 'plan_schema_invalid' && e.message.includes('cycle')));

    // 2. loopback_only + review_adapter_not_allowed
    const badPolicy = sb.writePlan(
      'bad-policy.json',
      validPlanBase({
        internal_reviewer_adapter_id: 'codex-cli',
        cards: [
          {
            card_id: 'a',
            package_id: 'pkg-core',
            allowed_paths: ['a.ts'],
            initial_prompt: 'A',
            model: 'offline',
            checks: [{ id: 'net-chk', executable: '/usr/bin/true', argv: [], timeout_seconds: 5, network_policy: 'loopback_only' }],
          },
        ],
      }),
    );
    const rBadPol = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', badPolicy], env: sb.env });
    assert.equal(rBadPol.exitCode, 2);
    const polErrs = JSON.parse(rBadPol.stdout).errors.map((e) => e.code);
    assert.ok(polErrs.includes('review_adapter_not_allowed'));
    assert.ok(polErrs.includes('unsupported_network_policy'));

    // 3. Unpinned container image tag rejected
    const unpinnedPlan = sb.writePlan(
      'unpinned.json',
      validPlanBase({ check_runtime: { container_image: 'node:24-slim', runtime: 'docker' } }),
    );
    const rUnpinned = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', unpinnedPlan], env: sb.env });
    assert.equal(rUnpinned.exitCode, 2);
    assert.ok(JSON.parse(rUnpinned.stdout).errors.some((e) => e.code === 'plan_schema_invalid'));

    // 4. Embedded raw secret rejected without echoing the token value
    const fakeSecret = ['s', 'k-PlanValidateTestSecret9876543210'].join('');
    const secretPlan = sb.writePlan(
      'secret.json',
      validPlanBase({ title: `Use ${fakeSecret} here` }),
    );
    const rSec = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', secretPlan], env: sb.env });
    assert.equal(rSec.exitCode, 2);
    assert.equal(rSec.stdout.includes(fakeSecret), false, 'validator must never echo raw secret text');
    assert.equal(rSec.stderr.includes(fakeSecret), false, 'validator stderr must never echo raw secret text');
    assert.ok(JSON.parse(rSec.stdout).errors.some((e) => e.code === 'embedded_secret_detected'));
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-04: emits non-fatal warnings for omitted budget or missing Linux/Windows check_runtime while keeping valid:true', () => {
  const sb = setupSandbox();
  try {
    const base = validPlanBase();
    delete base.budget_limit_units;
    const planPath = sb.writePlan('warn.json', base);
    const r = runMilestoneFlowCli({
      argv: ['plan', 'validate', '--plan', planPath],
      env: sb.env,
      platform: 'win32',
    });
    assert.equal(r.exitCode, 0, r.stdout);
    const body = JSON.parse(r.stdout);
    assert.equal(body.valid, true);
    assert.ok(body.warnings.some((w) => w.includes('budget_limit_units')));
    assert.ok(body.warnings.some((w) => w.includes('check_runtime.container_image')));
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-05: Design Architect templates are exported with 5-stage progressive guide, memory hook, and zero RegExp in plan-validate.ts', () => {
  const src = readFileSync(join(pkgRoot, 'src', 'cli', 'plan-validate.ts'), 'utf8');
  assert.equal(src.includes('RegExp('), false);
  assert.equal(src.includes('new RegExp'), false);

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-design-tpl-')));
  try {
    const outDir = join(tmp, 'exported');
    const exp = runOssExport(pkgRoot, outDir);
    assert.equal(exp.ok, true);
    assert.ok(exp.files.includes('templates/DESIGN-ARCHITECT-SKILL.md'));
    assert.ok(exp.files.includes('templates/DESIGN-ARCHITECT-SKILL.zh-CN.md'));

    const en = readFileSync(join(outDir, 'templates', 'DESIGN-ARCHITECT-SKILL.md'), 'utf8');
    const zh = readFileSync(join(outDir, 'templates', 'DESIGN-ARCHITECT-SKILL.zh-CN.md'), 'utf8');
    for (const token of ['Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5', 'Option A', 'Option B', 'Option C', 'memory MCP', 'milestone-flow plan validate']) {
      assert.ok(en.includes(token), `DESIGN-ARCHITECT-SKILL.md missing ${token}`);
    }
    for (const token of ['阶段 1', '阶段 2', '阶段 3', '阶段 4', '阶段 5', '方案 A', '方案 B', '方案 C', '记忆 MCP', 'milestone-flow plan validate']) {
      assert.ok(zh.includes(token), `DESIGN-ARCHITECT-SKILL.zh-CN.md missing ${token}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PLAN-VAL-06: secret in milestone_id is zero-echo, --workspace creates zero probe dirs, non-array integration_checks is rejected, and >300s container timeout warns', () => {
  const sb = setupSandbox();
  try {
    // 1. Secret embedded inside milestone_id MUST NOT be echoed in stdout or stderr (fail-fast before JSON parsing)
    const secretMarker = ['s', 'k-MilestoneIdLeakProbe888888'].join('');
    const secretIdPlan = sb.writePlan('secret-milestone-id.json', validPlanBase({ milestone_id: secretMarker }));
    const rSec = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', secretIdPlan], env: sb.env });
    assert.equal(rSec.exitCode, 2);
    assert.equal(rSec.stdout.includes(secretMarker), false, 'milestone_id secret must NEVER appear in stdout');
    assert.equal(rSec.stderr.includes(secretMarker), false, 'milestone_id secret must NEVER appear in stderr');
    const secBody = JSON.parse(rSec.stdout);
    assert.equal(secBody.valid, false);
    assert.equal(secBody.milestone_id, null);
    assert.equal(secBody.summary, null);
    assert.deepEqual(
      secBody.errors.map((e) => e.code),
      ['embedded_secret_detected'],
    );

    // 1b. Additional leak-scan aligned markers (GitHub personal token / cloud key ID) in milestone_id are also rejected with zero echo
    for (const [label, marker] of [
      ['ghp', ['gh', 'p_', '0123456789abcdef0123456789abcdef0123'].join('')],
      ['akia', ['AK', 'IA', 'IOSFODNN7EXAMPLE1234'].join('')],
    ]) {
      const pExtra = sb.writePlan(`secret-${label}.json`, validPlanBase({ milestone_id: `M-${marker}` }));
      const rExtra = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', pExtra], env: sb.env });
      assert.equal(rExtra.exitCode, 2, `${label}: ${rExtra.stdout}`);
      assert.equal(rExtra.stdout.includes(marker), false, `${label}: stdout must never echo secret marker`);
      assert.equal(rExtra.stderr.includes(marker), false, `${label}: stderr must never echo secret marker`);
      const bodyExtra = JSON.parse(rExtra.stdout);
      assert.equal(bodyExtra.valid, false);
      assert.equal(bodyExtra.milestone_id, null);
      assert.equal(bodyExtra.summary, null);
      assert.deepEqual(bodyExtra.errors.map((e) => e.code), ['embedded_secret_detected']);
    }

    // 2. Unicode case-equivalent overlap with --workspace rejects WITHOUT creating any temp probe dir/file in TMPDIR
    const probeTmp = join(sb.root, 'isolated-tmpdir');
    mkdirSync(probeTmp, { recursive: true });
    const past = new Date(Date.now() - 60_000);
    utimesSync(probeTmp, past, past);
    const beforeMtime = statSync(probeTmp).mtimeMs;
    const unicodePlan = sb.writePlan(
      'unicode-overlap.json',
      validPlanBase({
        cards: [
          {
            card_id: 'card-u1',
            package_id: 'pkg-core',
            allowed_paths: ['src/Σigma.ts'],
            initial_prompt: 'U1',
            model: 'offline',
            checks: [{ id: 'c1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
          {
            card_id: 'card-u2',
            package_id: 'pkg-core',
            allowed_paths: ['src/ςigma.ts'],
            initial_prompt: 'U2',
            model: 'offline',
            checks: [{ id: 'c2', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
        ],
      }),
    );
    const rUni = runMilestoneFlowCli({
      argv: ['plan', 'validate', '--plan', unicodePlan, '--workspace', sb.ws],
      env: { ...sb.env, TMPDIR: probeTmp },
      forbiddenRoots: [sb.forbiddenRoot],
    });
    if (process.platform === 'darwin' || process.platform === 'win32') {
      assert.equal(rUni.exitCode, 2, 'Unicode case-equivalent scopes must still be rejected on case-insensitive volumes');
      assert.ok(JSON.parse(rUni.stdout).errors.some((e) => e.code === 'overlapping_write_scopes'));
    }
    assert.deepEqual(readdirSync(probeTmp), [], 'isolated TMPDIR must remain empty');
    assert.equal(
      statSync(probeTmp).mtimeMs,
      beforeMtime,
      'plan validate --workspace must NEVER create or delete temp probe directories inside TMPDIR',
    );
    assert.deepEqual(readdirSync(sb.ws), [], 'workspace must remain untouched');

    // 3. Non-array integration_checks (e.g., a single object) MUST be rejected with plan_schema_invalid
    const badPkgChecksPlan = sb.writePlan(
      'bad-pkg-checks.json',
      validPlanBase({
        packages: [
          {
            package_id: 'pkg-core',
            title: 'Core',
            integration_checks: { id: 'not-an-array', executable: '/usr/bin/true', argv: [] },
          },
        ],
      }),
    );
    const rBadPkg = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', badPkgChecksPlan], env: sb.env });
    assert.equal(rBadPkg.exitCode, 2, rBadPkg.stdout);
    const badPkgBody = JSON.parse(rBadPkg.stdout);
    assert.equal(badPkgBody.valid, false);
    assert.ok(badPkgBody.errors.some((e) => e.code === 'plan_schema_invalid'));

    // 4. Container timeout_seconds > 300 emits an explicit non-fatal 300s clamp warning
    const longTimeoutPlan = sb.writePlan(
      'long-timeout.json',
      validPlanBase({
        check_runtime: { container_image: PINNED_IMG, runtime: 'docker' },
        cards: [
          {
            card_id: 'card-long',
            package_id: 'pkg-core',
            allowed_paths: ['src/long.ts'],
            initial_prompt: 'Long check',
            model: 'offline',
            checks: [{ id: 'chk-long', executable: '/usr/bin/true', argv: [], timeout_seconds: 301 }],
          },
        ],
      }),
    );
    const rLong = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', longTimeoutPlan], env: sb.env });
    assert.equal(rLong.exitCode, 0, rLong.stdout);
    const longBody = JSON.parse(rLong.stdout);
    assert.equal(longBody.valid, true);
    assert.ok(longBody.warnings.some((w) => w.includes('300s')), `expected 300s cap warning, got: ${JSON.stringify(longBody.warnings)}`);
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-07: JSON-escaped secrets are rejected with zero echo after parsing', () => {
  const sb = setupSandbox();
  try {
    // JSON Unicode-escaped secret markers that only materialize after JSON.parse MUST be rejected with zero echo.
    // Construct both escaped JSON literals and decoded expected strings dynamically so leak-scan stays clean.
    const escapedCases = [
      {
        label: 'escaped-ghp-in-milestone-id',
        decoded: ['gh', 'p_', '0123456789abcdef0123456789abcdef0123'].join(''),
        escapedJson: '\\u0067h' + 'p_0123456789abcdef0123456789abcdef0123',
        field: 'milestone_id',
      },
      {
        label: 'escaped-akia-in-milestone-id',
        decoded: ['AK', 'IA', 'IOSFODNN7EXAMPLE1234'].join(''),
        escapedJson: '\\u0041K' + 'IAIOSFODNN7EXAMPLE1234',
        field: 'milestone_id',
      },
      {
        label: 'escaped-sk-in-card-id',
        decoded: ['s', 'k-EscapedCardSecret9876543210'].join(''),
        escapedJson: '\\u0073k-EscapedCardSecret9876543210',
        field: 'card_id',
      },
      {
        label: 'escaped-ctrl-in-argv',
        decoded: ['mf-', 'ctrl-EscapedArgvToken99'].join(''),
        escapedJson: '\\u006df-ctrl-EscapedArgvToken99',
        field: 'argv',
      },
      {
        label: 'escaped-pem-in-title',
        decoded: ['-----BEGIN ', 'PRIVATE KEY-----'].join(''),
        escapedJson: '\\u002d----BEGIN PRIVATE KEY-----',
        field: 'title',
      },
      {
        label: 'escaped-ghp-in-object-key',
        decoded: ['gh', 'p_', 'fedcba9876543210fedcba9876543210fedc'].join(''),
        escapedJson: '\\u0067h' + 'p_fedcba9876543210fedcba9876543210fedc',
        field: 'key',
      },
    ];

    const SENTINEL = '__ESCAPED_SECRET_SLOT__';
    for (const tc of escapedCases) {
      let base;
      if (tc.field === 'milestone_id') {
        base = validPlanBase({ milestone_id: `M-${SENTINEL}` });
      } else if (tc.field === 'title') {
        base = validPlanBase({ title: `Title ${SENTINEL}` });
      } else if (tc.field === 'card_id') {
        base = validPlanBase({
          cards: [
            {
              card_id: SENTINEL,
              package_id: 'pkg-core',
              allowed_paths: ['src/item.ts'],
              initial_prompt: 'Edit item.',
              model: 'offline-fixture',
              checks: [{ id: 'chk-1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            },
          ],
        });
      } else if (tc.field === 'argv') {
        base = validPlanBase({
          cards: [
            {
              card_id: 'card-argv',
              package_id: 'pkg-core',
              allowed_paths: ['src/item.ts'],
              initial_prompt: 'Edit item.',
              model: 'offline-fixture',
              checks: [{ id: 'chk-1', executable: '/usr/bin/true', argv: [SENTINEL], timeout_seconds: 5 }],
            },
          ],
        });
      } else {
        base = validPlanBase({ [SENTINEL]: 'extra-note' });
      }
      const templateJson = JSON.stringify(base, null, 2);
      assert.ok(templateJson.includes(SENTINEL), `${tc.label}: template must contain sentinel`);
      const rawJson = templateJson.replace(SENTINEL, tc.escapedJson);
      assert.equal(rawJson.includes(tc.decoded), false, `${tc.label}: raw fixture must NOT contain unescaped secret`);
      const planPath = join(sb.root, `${tc.label}.json`);
      writeFileSync(planPath, rawJson, 'utf8');

      const r = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', planPath], env: sb.env });
      assert.equal(r.exitCode, 2, `${tc.label}: expected exit 2, got ${r.exitCode} stdout=${r.stdout}`);
      assert.equal(r.stdout.includes(tc.decoded), false, `${tc.label}: stdout must NEVER echo decoded secret`);
      assert.equal(r.stderr.includes(tc.decoded), false, `${tc.label}: stderr must NEVER echo decoded secret`);
      assert.equal(r.stdout.includes(tc.escapedJson), false, `${tc.label}: stdout must NEVER echo escaped secret`);
      const body = JSON.parse(r.stdout);
      assert.equal(body.valid, false);
      assert.equal(body.milestone_id, null);
      assert.equal(body.plan_digest, null);
      assert.equal(body.summary, null);
      assert.deepEqual(body.errors.map((e) => e.code), ['embedded_secret_detected']);
    }
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-08: benign ordinary prose and identifiers containing short marker substrings pass plan validate', () => {
  const sb = setupSandbox();
  try {
    const benignMilestoneId = ['my-', 's', 'k-project-documentation-example'].join('');
    const benignPlan = sb.writePlan(
      'benign-short-substrings.json',
      validPlanBase({
        milestone_id: benignMilestoneId,
        title: ['M', 'AK', 'IA documentation'].join(''),
        cards: [
          {
            card_id: 'card-docs-1',
            package_id: 'pkg-core',
            allowed_paths: ['docs/guide.md'],
            initial_prompt: [
              'Update ',
              ['AK', 'IA'].join(''),
              ' notes, ',
              ['AK', 'IA_CONFIG_README'].join(''),
              ', and mention ',
              ['gh', 'p_'].join(''),
              ' format.',
            ].join(''),
            model: 'offline-fixture',
            checks: [{ id: 'chk-1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
        ],
      }),
    );
    const rBenign = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', benignPlan], env: sb.env });
    assert.equal(rBenign.exitCode, 0, `expected benign plan to pass, got: ${rBenign.stdout}`);
    const benignBody = JSON.parse(rBenign.stdout);
    assert.equal(benignBody.valid, true);
    assert.deepEqual(benignBody.errors, []);
    assert.equal(benignBody.milestone_id, benignMilestoneId);
  } finally {
    sb.cleanup();
  }
});

test('PLAN-VAL-09: atomic bilingual plans reject partial translations and accept complete en + zh-CN plans', () => {
  const sb = setupSandbox();
  try {
    const partialPath = sb.writePlan(
      'bilingual-partial.json',
      validPlanBase({
        design_content_languages: ['en', 'zh-CN'],
        localized: { 'zh-CN': { title: '测试里程碑' } },
        packages: [{ package_id: 'pkg-core', title: 'Core Package', localized: { 'zh-CN': { title: '核心包' } } }],
        cards: [
          {
            card_id: 'card-1',
            package_id: 'pkg-core',
            title: 'Card 1',
            allowed_paths: ['src/a.ts'],
            initial_prompt: 'Implement A',
            model: 'offline-fixture',
            checks: [{ id: 'chk-1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            localized: { 'zh-CN': { title: '卡一', initial_prompt: '实现 A' } },
          },
          {
            card_id: 'card-2',
            package_id: 'pkg-core',
            title: 'Card 2',
            allowed_paths: ['src/b.ts'],
            initial_prompt: 'Implement B',
            model: 'offline-fixture',
            checks: [{ id: 'chk-2', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
          },
        ],
      }),
    );
    const rPartial = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', partialPath], env: sb.env });
    assert.equal(rPartial.exitCode, 2, 'Partial bilingual plan MUST fail validation');
    const partialBody = JSON.parse(rPartial.stdout);
    assert.equal(partialBody.valid, false);
    assert.ok(partialBody.errors.some((e) => String(e.message).includes('bilingual_incomplete')));

    const completePath = sb.writePlan(
      'bilingual-complete.json',
      validPlanBase({
        design_content_languages: ['en', 'zh-CN'],
        localized: { 'zh-CN': { title: '测试里程碑' } },
        packages: [{ package_id: 'pkg-core', title: 'Core Package', localized: { 'zh-CN': { title: '核心包' } } }],
        cards: [
          {
            card_id: 'card-1',
            package_id: 'pkg-core',
            title: 'Card 1',
            allowed_paths: ['src/a.ts'],
            initial_prompt: 'Implement A',
            model: 'offline-fixture',
            checks: [{ id: 'chk-1', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            localized: { 'zh-CN': { title: '卡一', initial_prompt: '实现 A' } },
          },
          {
            card_id: 'card-2',
            package_id: 'pkg-core',
            title: 'Card 2',
            allowed_paths: ['src/b.ts'],
            initial_prompt: 'Implement B',
            model: 'offline-fixture',
            checks: [{ id: 'chk-2', executable: '/usr/bin/true', argv: [], timeout_seconds: 5 }],
            localized: { 'zh-CN': { title: '卡二', initial_prompt: '实现 B' } },
          },
        ],
      }),
    );
    const rComplete = runMilestoneFlowCli({ argv: ['plan', 'validate', '--plan', completePath], env: sb.env });
    assert.equal(rComplete.exitCode, 0, `Complete atomic bilingual plan must pass: ${rComplete.stdout}`);
    const completeBody = JSON.parse(rComplete.stdout);
    assert.equal(completeBody.valid, true);
    assert.deepEqual(completeBody.errors, []);
  } finally {
    sb.cleanup();
  }
});
