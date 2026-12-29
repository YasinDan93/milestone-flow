import type { HttpApp, HttpReply, HttpRequest } from './http-compat.ts';
import enCatalog from '../locales/en.json' with { type: 'json' };
import zhCatalog from '../locales/zh-CN.json' with { type: 'json' };
import type { Locale } from '../locales/messages.ts';
import { ProtocolError } from '../protocol/errors.ts';
import type { MultiProjectHub } from './multi-project.ts';

function pickPublicUiCatalog(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('ui.') || k.startsWith('error.')) out[k] = v;
  }
  return out;
}

const PUBLIC_UI_CATALOGS: Record<Locale, Record<string, string>> = {
  en: pickPublicUiCatalog(enCatalog as Record<string, string>),
  'zh-CN': pickPublicUiCatalog(zhCatalog as Record<string, string>),
};

const WEB_UI_CSS = `
:root {
  color-scheme: light;
  --bg: #f5f7fb;
  --surface: #ffffff;
  --surface-alt: #f0f3f9;
  --surface-subtle: #f8faff;
  --border: #dfe5f0;
  --border-strong: #c9d3e6;
  --text: #141b2d;
  --muted: #5a657d;
  --accent: #3558f6;
  --accent-hover: #2445de;
  --accent-soft: #eef2ff;
  --accent-border: #d6deff;
  --accent-border-strong: #a5b8ff;
  --ok: #0f7a49;
  --ok-soft: #e7f7ef;
  --ok-border: #bbf7d0;
  --warn: #b45309;
  --warn-soft: #fef3c7;
  --warn-border: #fde68a;
  --warn-card-bg: #fffdf5;
  --danger: #b91c1c;
  --danger-soft: #fee2e2;
  --danger-soft-hover: #fecaca;
  --danger-border: #fecaca;
  --radius: 12px;
  --radius-sm: 8px;
  --shadow: 0 2px 10px rgba(20, 27, 45, 0.05);
  --shadow-hover: 0 6px 20px rgba(53, 88, 246, 0.10);
  --topbar-bg: rgba(255, 255, 255, 0.96);
  --tab-hover-bg: rgba(255, 255, 255, 0.85);
  --highlight-bg: linear-gradient(180deg, #fffdf7 0%, #ffffff 55%);
  --highlight-border: #f59e0b;
  --hero-bg: linear-gradient(135deg, #ffffff 0%, #f1f5ff 100%);
  --code-bg: #f6f8fc;
  --info-bg: linear-gradient(180deg, #eff6ff 0%, #ffffff 100%);
  --info-border: #93c5fd;
  --savebar-bg: rgba(255, 255, 255, 0.96);
  --savebar-dirty-bg: rgba(247, 250, 255, 0.98);
  --savebar-err-bg: #fff8f8;
  --modal-backdrop: rgba(15, 23, 42, 0.48);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0c1018;
  --surface: #141a26;
  --surface-alt: #1c2434;
  --surface-subtle: #111722;
  --border: #263147;
  --border-strong: #364564;
  --text: #e6ecf8;
  --muted: #93a3bf;
  --accent: #6c8cff;
  --accent-hover: #839eff;
  --accent-soft: rgba(108, 140, 255, 0.16);
  --accent-border: rgba(108, 140, 255, 0.36);
  --accent-border-strong: rgba(131, 158, 255, 0.58);
  --ok: #34d399;
  --ok-soft: rgba(16, 185, 129, 0.15);
  --ok-border: rgba(52, 211, 153, 0.35);
  --warn: #fbbf24;
  --warn-soft: rgba(245, 158, 11, 0.15);
  --warn-border: rgba(251, 191, 36, 0.38);
  --warn-card-bg: rgba(245, 158, 11, 0.08);
  --danger: #f87171;
  --danger-soft: rgba(239, 68, 68, 0.16);
  --danger-soft-hover: rgba(239, 68, 68, 0.28);
  --danger-border: rgba(248, 113, 113, 0.38);
  --shadow: 0 2px 12px rgba(0, 0, 0, 0.36);
  --shadow-hover: 0 8px 24px rgba(0, 0, 0, 0.50);
  --topbar-bg: rgba(20, 26, 38, 0.92);
  --tab-hover-bg: rgba(255, 255, 255, 0.06);
  --highlight-bg: linear-gradient(180deg, rgba(245, 158, 11, 0.12) 0%, #141a26 60%);
  --highlight-border: rgba(251, 191, 36, 0.48);
  --hero-bg: linear-gradient(135deg, #172033 0%, #111829 100%);
  --code-bg: #0f141f;
  --info-bg: linear-gradient(180deg, rgba(59, 130, 246, 0.14) 0%, #141a26 100%);
  --info-border: rgba(96, 165, 250, 0.42);
  --savebar-bg: rgba(20, 26, 38, 0.94);
  --savebar-dirty-bg: rgba(26, 36, 56, 0.97);
  --savebar-err-bg: rgba(52, 22, 26, 0.96);
  --modal-backdrop: rgba(3, 6, 12, 0.72);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0c1018;
    --surface: #141a26;
    --surface-alt: #1c2434;
    --surface-subtle: #111722;
    --border: #263147;
    --border-strong: #364564;
    --text: #e6ecf8;
    --muted: #93a3bf;
    --accent: #6c8cff;
    --accent-hover: #839eff;
    --accent-soft: rgba(108, 140, 255, 0.16);
    --accent-border: rgba(108, 140, 255, 0.36);
    --accent-border-strong: rgba(131, 158, 255, 0.58);
    --ok: #34d399;
    --ok-soft: rgba(16, 185, 129, 0.15);
    --ok-border: rgba(52, 211, 153, 0.35);
    --warn: #fbbf24;
    --warn-soft: rgba(245, 158, 11, 0.15);
    --warn-border: rgba(251, 191, 36, 0.38);
    --warn-card-bg: rgba(245, 158, 11, 0.08);
    --danger: #f87171;
    --danger-soft: rgba(239, 68, 68, 0.16);
    --danger-soft-hover: rgba(239, 68, 68, 0.28);
    --danger-border: rgba(248, 113, 113, 0.38);
    --shadow: 0 2px 12px rgba(0, 0, 0, 0.36);
    --shadow-hover: 0 8px 24px rgba(0, 0, 0, 0.50);
    --topbar-bg: rgba(20, 26, 38, 0.92);
    --tab-hover-bg: rgba(255, 255, 255, 0.06);
    --highlight-bg: linear-gradient(180deg, rgba(245, 158, 11, 0.12) 0%, #141a26 60%);
    --highlight-border: rgba(251, 191, 36, 0.48);
    --hero-bg: linear-gradient(135deg, #172033 0%, #111829 100%);
    --code-bg: #0f141f;
    --info-bg: linear-gradient(180deg, rgba(59, 130, 246, 0.14) 0%, #141a26 100%);
    --info-border: rgba(96, 165, 250, 0.42);
    --savebar-bg: rgba(20, 26, 38, 0.94);
    --savebar-dirty-bg: rgba(26, 36, 56, 0.97);
    --savebar-err-bg: rgba(52, 22, 26, 0.96);
    --modal-backdrop: rgba(3, 6, 12, 0.72);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
header.topbar {
  position: sticky; top: 0; z-index: 30;
  background: var(--topbar-bg);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
  padding: 10px 24px;
}
.topbar-inner {
  max-width: 1320px; width: 100%; margin: 0 auto;
  display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
}
.topbar-left { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.brand { display: flex; align-items: baseline; gap: 10px; }
.brand h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
.brand span { font-size: 12px; color: var(--muted); }
.back-btn {
  border: 1px solid var(--border); background: var(--surface); color: var(--text);
  padding: 6px 11px; border-radius: var(--radius-sm); font-size: 12px; font-weight: 600;
  cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
  transition: background 0.15s, border-color 0.15s;
}
.back-btn:hover { background: var(--surface-alt); border-color: var(--border-strong); }
nav.tabs {
  display: flex; gap: 4px; flex-wrap: wrap;
  background: var(--surface-alt); padding: 4px; border-radius: 10px;
}
nav.tabs button {
  border: 1px solid transparent; background: transparent; color: var(--muted);
  padding: 6px 15px; border-radius: 7px; cursor: pointer; font-size: 13px; font-weight: 600;
  display: inline-flex; align-items: center; gap: 6px; transition: background 0.15s, color 0.15s;
}
nav.tabs button:hover:not(:disabled) { background: var(--tab-hover-bg); color: var(--text); }
nav.tabs button.active {
  background: var(--surface); color: var(--accent); border-color: var(--accent-border);
  box-shadow: 0 1px 3px rgba(20, 27, 45, 0.06);
}
nav.tabs button:disabled { opacity: 0.38; cursor: not-allowed; pointer-events: none; }
.tab-dot {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  background: var(--warn); color: #fff; font-size: 11px; font-weight: 700;
}
.controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.project-select {
  border: 1px solid var(--border); background: var(--surface); color: var(--text);
  border-radius: var(--radius-sm); padding: 5px 10px; font-size: 13px; font-weight: 600; max-width: 260px;
}
.lang-toggle { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.lang-toggle button {
  border: 0; background: var(--surface); color: var(--muted); padding: 5px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
}
.lang-toggle button.active { background: var(--accent); color: #fff; }
main { max-width: 1320px; margin: 22px auto 64px; padding: 0 24px; }
main.launcher-main { max-width: 960px; margin-top: 32px; }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 20px 24px; margin-bottom: 18px; box-shadow: var(--shadow);
}
.card.card-highlight {
  border-color: var(--highlight-border); background: var(--highlight-bg);
  box-shadow: 0 4px 18px rgba(180, 83, 9, 0.10);
}
.launcher-hero {
  background: var(--hero-bg);
  border: 1px solid var(--accent-border); border-radius: 16px;
  padding: 24px 28px; margin-bottom: 20px; box-shadow: var(--shadow);
}
.launcher-hero h2 { margin: 0 0 6px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
.launcher-hero p { margin: 4px 0 0; }
.launcher-list { display: flex; flex-direction: column; gap: 12px; }
.launcher-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 18px 22px; display: flex; flex-direction: column; gap: 12px; box-shadow: var(--shadow);
  cursor: pointer; transition: border-color 0.15s, box-shadow 0.15s, transform 0.12s;
}
.launcher-card:hover { border-color: var(--accent-border-strong); box-shadow: var(--shadow-hover); transform: translateY(-1px); }
.launcher-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.launcher-avatar {
  width: 38px; height: 38px; border-radius: 10px;
  background: linear-gradient(135deg, #3558f6 0%, #5b7bff 100%); color: #fff;
  display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 16px; flex-shrink: 0;
}
.launcher-name { font-size: 16px; font-weight: 700; }
.launcher-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); word-break: break-all; }
.kpi-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px; margin-bottom: 18px;
}
.kpi-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 16px 18px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 6px;
}
.kpi-card.kpi-warn { border-color: var(--highlight-border); background: var(--warn-card-bg); }
.kpi-label { font-size: 12px; font-weight: 600; color: var(--muted); }
.kpi-value { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
.kpi-sub { font-size: 12px; color: var(--muted); line-height: 1.4; }
.card h2 { margin: 0 0 12px; font-size: 16px; font-weight: 700; }
.card h3 { margin: 0 0 8px; font-size: 14px; font-weight: 700; }
.muted { color: var(--muted); font-size: 13px; }
.small { font-size: 12px; }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; }
.grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 14px; }
.grid-2 > *, .grid-3 > * { min-width: 0; }
.stat-box {
  background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 10px;
  padding: 14px 16px; display: flex; flex-direction: column; gap: 6px;
}
.meta-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
details.muted-fold { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px; }
details.muted-fold summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--muted); }
.seat-line { padding: 5px 0; border-bottom: 1px dashed var(--border); font-size: 12px; }
.seat-line:last-child { border-bottom: 0; }
.pkg-box {
  border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; background: var(--surface-subtle);
  display: flex; flex-direction: column; gap: 6px;
}
.pkg-head-btn {
  border: 0; background: transparent; padding: 0; width: 100%; text-align: left;
  cursor: pointer; color: var(--text); font: inherit;
}
.pkg-head-btn:hover strong { color: var(--accent); }
.card-jump-row {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  padding: 5px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; color: var(--text);
  border: 1px solid transparent; background: transparent; width: 100%; text-align: left; font-family: inherit;
}
.card-jump-row:hover { background: var(--surface); border-color: var(--border); color: var(--accent); }
.ms-block { margin-bottom: 16px; }
.mt-8 { margin-top: 8px; }
.mt-12 { margin-top: 12px; }
.mt-16 { margin-top: 16px; }
.badge {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; background: var(--surface-alt); color: var(--muted); white-space: nowrap;
}
.badge.ok { background: var(--ok-soft); color: var(--ok); }
.badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.danger { background: var(--danger-soft); color: var(--danger); }
.badge.accent { background: var(--accent-soft); color: var(--accent); }
progress.mf-bar {
  width: 100%; height: 8px; border: 0; border-radius: 999px; overflow: hidden;
  appearance: none; -webkit-appearance: none; background: var(--surface-alt); display: block; margin: 6px 0;
}
progress.mf-bar::-webkit-progress-bar { background: var(--surface-alt); border-radius: 999px; }
progress.mf-bar::-webkit-progress-value { background: var(--accent); border-radius: 999px; }
progress.mf-bar.ok::-webkit-progress-value { background: var(--ok); }
.btn {
  border: 1px solid var(--border); background: var(--surface); color: var(--text);
  padding: 6px 12px; border-radius: var(--radius-sm); font-size: 13px; font-weight: 600; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  transition: background 0.15s, border-color 0.15s;
}
.btn:hover:not(:disabled) { background: var(--surface-alt); border-color: var(--border-strong); }
.btn.sm { padding: 4px 10px; font-size: 12px; }
.btn.toggle { padding: 1px 6px; margin-right: 6px; font-size: 11px; min-width: 22px; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.decision-item {
  border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; background: var(--surface-subtle);
}
.decision-item textarea, .pair-input, .setting-input {
  width: 100%; padding: 7px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  font-family: inherit; font-size: 13px; background: var(--surface); color: var(--text);
}
.decision-item textarea, .pair-input { margin-top: 8px; }
.decision-item textarea { min-height: 54px; }
.setting-input { min-width: 240px; max-width: 340px; }
.setting-input[type="number"] { min-width: 100px; max-width: 130px; }
.settings-quick-nav-end { margin-left: auto; }
.choice-row { margin-top: 8px; display: flex; gap: 14px; flex-wrap: wrap; align-items: center; }
.error-box {
  background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-border);
  border-radius: var(--radius-sm); padding: 10px 12px; margin-bottom: 12px; font-size: 13px;
}
.notice-box {
  background: var(--ok-soft); color: var(--ok); border: 1px solid var(--ok-border);
  border-radius: var(--radius-sm); padding: 10px 12px; margin-bottom: 12px; font-size: 13px;
}
.issue-row { padding: 8px 0; border-bottom: 1px solid var(--border); }
.issue-row:last-child { border-bottom: 0; }
.plan-toolbar {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 12px 18px; margin-bottom: 16px; box-shadow: var(--shadow);
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.plan-split {
  display: grid; grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); gap: 18px; align-items: start;
}
@media (max-width: 920px) {
  .plan-split { grid-template-columns: 1fr; }
}
.plan-tree-pane {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 14px; box-shadow: var(--shadow); position: sticky; top: 72px; max-height: calc(100vh - 96px); overflow-y: auto;
}
.plan-detail-pane {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 22px 24px; box-shadow: var(--shadow); min-height: 420px;
}
.tree-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 7px 9px; border-radius: 8px; cursor: pointer; margin-bottom: 2px;
  border: 1px solid transparent; transition: background 0.12s;
}
.tree-row:hover { background: var(--surface-alt); }
.tree-row.selected { background: var(--accent-soft); border-color: var(--accent-border); }
.tree-row-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.tree-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-children { margin-left: 16px; border-left: 1px dashed var(--border); padding-left: 8px; }
.tree-spacer { display: inline-block; width: 22px; flex-shrink: 0; }
.detail-section { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--border); }
.detail-section:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
.detail-section h3 { margin: 0 0 8px; font-size: 13px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
.detail-pre {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.55;
  white-space: pre-wrap; word-break: break-word; margin: 0; max-height: 360px; overflow-y: auto;
}
.chip-list { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.path-chip {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
  background: var(--accent-soft); color: var(--accent); padding: 3px 8px; border-radius: 6px;
  max-width: 100%; overflow-wrap: anywhere;
}
.path-chip.ro { background: var(--surface-alt); color: var(--muted); }
.path-chip.ok { background: var(--ok-soft); color: var(--ok); }
.check-item {
  border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; background: var(--surface-subtle);
}
.review-card {
  border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; background: var(--surface-subtle);
}
.finding-item {
  border-left: 3px solid var(--warn); background: var(--surface); padding: 8px 10px; margin-top: 8px; border-radius: 0 6px 6px 0;
  font-size: 12px;
}
code.locator {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
  background: var(--surface-alt); padding: 2px 7px; border-radius: 6px; color: var(--text); word-break: break-all;
}
table.kv { width: 100%; border-collapse: collapse; font-size: 13px; }
table.kv th, table.kv td { text-align: left; padding: 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
table.kv th { font-size: 12px; color: var(--muted); font-weight: 600; background: var(--surface-subtle); }
.setting-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.row-between { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
.cap-card {
  border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; background: var(--surface-subtle);
  display: flex; flex-direction: column; gap: 10px; min-width: 0; overflow: hidden;
}
.cap-card .muted, .cap-card .small, .cap-card code, .cap-card .launcher-path {
  overflow-wrap: anywhere; word-break: break-word;
}
.cap-role-list { display: flex; flex-direction: column; gap: 6px; }
.cap-role-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 6px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border);
  font-size: 12px; min-width: 0;
}
.cap-diag-note {
  font-size: 12px; line-height: 1.45; color: var(--muted);
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 10px; overflow-wrap: anywhere; word-break: break-word;
}
.cap-diag-note.warn {
  border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn);
}
.cap-model-summary {
  display: flex; flex-direction: column; gap: 5px;
  padding: 8px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border);
  font-size: 12px; min-width: 0;
}
.seat-editor-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-top: 12px;
}
.field-stack { display: flex; flex-direction: column; gap: 4px; }
.field-stack label { font-size: 12px; font-weight: 600; color: var(--muted); }
.field-input {
  width: 100%; padding: 7px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  font-family: inherit; font-size: 13px; background: var(--surface); color: var(--text);
}
.toggle-label {
  display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; cursor: pointer;
}
.pool-seat-card {
  border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-top: 10px;
  background: var(--surface-subtle); display: flex; flex-direction: column; gap: 10px;
}
.pool-seat-card.seat-disabled { opacity: 0.72; background: var(--surface); }
.pool-seat-fields {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px;
}
.add-seat-panel {
  border: 1px dashed var(--border-strong); border-radius: 10px; padding: 14px 16px; margin-top: 14px;
  background: var(--surface-subtle);
}
.btn.danger-soft { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
.btn.danger-soft:hover:not(:disabled) { background: var(--danger-soft-hover); }
.host-preset-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin-top: 12px;
}
.host-card {
  border: 2px solid var(--border); border-radius: 10px; padding: 14px 16px; background: var(--surface);
  text-align: left; cursor: pointer; display: flex; flex-direction: column; gap: 6px;
  font-family: inherit; transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
}
.host-card:hover { border-color: var(--accent-border-strong); background: var(--surface-subtle); }
.host-card.active {
  border-color: var(--accent); background: var(--accent-soft); box-shadow: 0 2px 10px rgba(53, 88, 246, 0.12);
}
.host-card-title { font-size: 14px; font-weight: 700; color: var(--text); }
.host-card-desc { font-size: 12px; color: var(--muted); line-height: 1.45; }
.model-linked-stack { display: flex; flex-direction: column; gap: 6px; }
.role-table td { vertical-align: top; }
.rec-box {
  border: 1px solid var(--ok-border); background: var(--ok-soft); border-radius: 10px; padding: 12px 14px;
  margin: 10px 0 12px; display: flex; flex-direction: column; gap: 6px;
}
.rec-box.warn { border-color: var(--warn-border); background: var(--warn-soft); }
.rec-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.decision-facts-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; margin: 10px 0;
}
.choice-cards {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 10px; margin: 12px 0;
}
.choice-card {
  border: 1.5px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--surface);
  display: flex; align-items: flex-start; gap: 8px; cursor: pointer;
}
.choice-card.selected { border-color: var(--accent); background: var(--accent-soft); }
.choice-card.defer-card.selected { border-color: var(--border-strong); background: var(--surface-alt); }
.choice-card-body { display: flex; flex-direction: column; gap: 3px; }
.settings-quick-nav {
  display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; padding: 10px 14px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
}
.tag-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; margin-top: 10px;
}
.tag-card {
  border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; background: var(--surface-subtle);
  display: flex; flex-direction: column; gap: 6px;
}
.seat-tag-checks {
  display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border);
}
.seat-tag-chip {
  display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 3px 8px;
  border-radius: 6px; border: 1px solid var(--border); background: var(--surface); cursor: pointer;
}
.drag-handle {
  display: inline-flex; align-items: center; justify-content: center;
  width: 24px; height: 28px; border-radius: 6px; color: var(--muted);
  cursor: grab; font-size: 14px; letter-spacing: -1px; flex-shrink: 0; user-select: none;
}
.drag-handle:hover { background: var(--surface-alt); color: var(--text); }
.launcher-card.dragging { opacity: 0.48; border-style: dashed; border-color: var(--accent); }
.launcher-card.drag-over { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(53, 88, 246, 0.22); }
.add-project-panel {
  background: var(--surface); border: 1.5px solid var(--accent-border); border-radius: var(--radius);
  padding: 18px 22px; margin-bottom: 18px; box-shadow: var(--shadow);
}
.add-project-grid {
  display: grid; grid-template-columns: minmax(260px, 2fr) minmax(180px, 1fr); gap: 12px; margin-top: 12px;
}
@media (max-width: 720px) {
  .add-project-grid { grid-template-columns: 1fr; }
}
.remove-confirm-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  margin-top: 4px; padding: 10px 12px; border-radius: var(--radius-sm);
  background: var(--danger-soft); border: 1px solid var(--danger-border); color: var(--danger); font-size: 12px;
}
.proposal-banner {
  border: 1.5px solid var(--info-border); background: var(--info-bg);
  border-radius: var(--radius); padding: 16px 20px; margin-bottom: 18px; box-shadow: var(--shadow);
}
.proposal-kv-list {
  display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 12px;
}
.proposal-kv-chip {
  font-size: 12px; padding: 4px 10px; border-radius: 6px;
  background: var(--surface); border: 1px solid var(--accent-border); color: var(--text);
}
.hidden { display: none !important; }
.unified-save-bar {
  position: sticky; bottom: 14px; z-index: 40;
  display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
  margin-top: 20px; padding: 14px 20px;
  border-radius: var(--radius);
  background: var(--savebar-bg);
  backdrop-filter: blur(10px);
  border: 1px solid var(--border);
  box-shadow: 0 8px 28px rgba(15, 23, 42, 0.16);
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.unified-save-bar.is-dirty {
  border-color: var(--info-border);
  background: var(--savebar-dirty-bg);
  box-shadow: 0 10px 30px rgba(37, 99, 235, 0.20);
}
.unified-save-bar.has-error {
  border-color: var(--danger-border);
  background: var(--savebar-err-bg);
}
.unified-save-meta {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  min-width: 0; flex: 1; font-size: 13px;
}
.modal-backdrop {
  position: fixed; inset: 0; z-index: 100;
  background: var(--modal-backdrop); backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center; padding: 20px;
}
.modal-dialog {
  width: 100%; max-width: 640px; max-height: calc(100vh - 40px); overflow-y: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
  padding: 20px 24px; box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22);
  display: flex; flex-direction: column; gap: 14px;
}
.modal-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding-bottom: 10px; border-bottom: 1px solid var(--border);
}
.modal-head h3 { margin: 0; font-size: 16px; font-weight: 700; }
.modal-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px;
}
.modal-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding-top: 12px; border-top: 1px solid var(--border);
}
`;

const WEB_UI_JS = `
(function () {
  const bootstrapEl = document.getElementById('mf-bootstrap-config');
  const publicCfg = bootstrapEl ? JSON.parse(bootstrapEl.textContent || '{}') : {};

  // Credentials NEVER come from public HTML; cookie sessions require BOTH the HttpOnly cookie
  // AND a port-bound origin key stored in this exact origin's localStorage (inaccessible to other localhost ports).
  const session = {
    bearerToken: null,
    originKey: null,
    csrfToken: null,
  };

  const UI_ORIGIN_KEY_STORAGE_KEY = 'mf_ui_origin_key';
  function readSavedOriginKey() {
    try {
      const saved = window.localStorage && window.localStorage.getItem(UI_ORIGIN_KEY_STORAGE_KEY);
      return typeof saved === 'string' && saved.trim() ? saved.trim() : null;
    } catch (_) {
      return null;
    }
  }
  function writeSavedOriginKey(val) {
    try {
      if (window.localStorage && typeof val === 'string' && val.trim()) {
        window.localStorage.setItem(UI_ORIGIN_KEY_STORAGE_KEY, val.trim());
      }
    } catch (_) {}
  }
  function clearSavedOriginKey(expectedKey) {
    try {
      if (!window.localStorage) return;
      if (expectedKey !== undefined) {
        const stored = window.localStorage.getItem(UI_ORIGIN_KEY_STORAGE_KEY);
        if (stored !== expectedKey) return;
      }
      window.localStorage.removeItem(UI_ORIGIN_KEY_STORAGE_KEY);
    } catch (_) {}
  }

  const UI_THEME_STORAGE_KEY = 'mf_ui_theme';
  function readSavedUiTheme() {
    try {
      const saved = window.localStorage && window.localStorage.getItem(UI_THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch (_) {}
    return 'system';
  }
  function applyUiTheme(mode, persist) {
    const next = (mode === 'light' || mode === 'dark') ? mode : 'system';
    state.uiTheme = next;
    try {
      const rootEl = document.documentElement;
      if (rootEl) {
        if (next === 'system') rootEl.removeAttribute('data-theme');
        else rootEl.setAttribute('data-theme', next);
      }
      if (persist && window.localStorage) {
        window.localStorage.setItem(UI_THEME_STORAGE_KEY, next);
      }
    } catch (_) {}
  }

  const state = {
    uiLocale: publicCfg.initial_locale || 'zh-CN',
    uiTheme: readSavedUiTheme(),
    designLanguage: publicCfg.initial_locale || 'zh-CN',
    designLanguageManualView: false,
    paired: false,
    pairCodeDraft: '',
    pairError: null,
    pairNotice: null,
    activeSessionCount: 0,
    sessionExpiresAt: null,
    logoutBusy: false,
    logoutError: null,
    catalogs: publicCfg.catalogs || { en: {}, 'zh-CN': {} },
    projects: [],
    selectedProjectId: null,
    activeTab: 'home',
    overview: null,
    planDetails: {},
    closeout: null,
    settings: null,
    machineSettings: null,
    returnProjectId: null,
    cliInventory: null,
    cliDiagnostics: {},
    cliDiagBusy: {},
    adapterProbeBusy: false,
    adapterProbeTarget: null,
    adapterProbeNotice: null,
    adapterProbeError: null,
    selectedLocator: null,
    collapsedNodes: new Set(),
    openFolds: new Set(),
    /** Preserved unsaved decision drafts across live refresh/polling, keyed strictly by projectId:decisionId! */
    drafts: {},
    /** Preserved unsaved setting input edits across live refresh/polling, keyed by projectId:key! */
    settingEdits: {},
    /** Preserved unsaved internal/external/role review seat edits across live refresh/polling, keyed by projectId! */
    roleSeatDrafts: {},
    roleSeatDirty: {},
    internalSeatDrafts: {},
    internalSeatDirty: {},
    externalPoolDrafts: {},
    externalPoolDirty: {},
    poolPolicyDrafts: {},
    poolPolicyDirty: {},
    projectSeatsExpanded: {},
    addSeatModalOpen: false,
    addSeatDraft: {
      preset: 'claude-cli-reviewer',
      seat_id: '',
      adapter_id: 'claude-cli-reviewer',
      label: '',
      model_id: 'claude-sonnet-5-5',
      model_custom: false,
      reasoning_effort: 'medium',
      priority: '10',
      purposes: 'card_review, plan_review',
      tags: [],
    },
    settingsNotice: null,
    settingsError: null,
    settingsSaveBusy: false,
    machineSettingsLoadError: null,
    projectLoadError: null,
    projectSettingsLoadError: null,
    reviewSeatNotice: null,
    reviewSeatError: null,
    showAddProject: false,
    addProjectPath: '',
    addProjectName: '',
    addProjectBusy: false,
    homeNotice: null,
    homeError: null,
    confirmRemoveProjectId: null,
    draggingProjectId: null,
    proposalBusy: false,
    batchErrors: [],
    requestSeq: 0,
  };

  function isZh() {
    return state.uiLocale === 'zh-CN';
  }

  function uiText(zh, en) {
    return isZh() ? zh : en;
  }

  function t(key, params) {
    const cat = state.catalogs[state.uiLocale] || state.catalogs.en || {};
    let str = cat[key] || key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        str = str.replace(new RegExp('\\\\{' + k + '\\\\}', 'g'), String(v));
      }
    }
    return str;
  }

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function displayProjectName(p) {
    if (!p) return '';
    if (p.display_name) return p.display_name;
    const fallbackTitle = 'Project ' + String(p.project_id || '').slice(0, 8);
    if (p.workspace_name && (!p.title || p.title === fallbackTitle)) return p.workspace_name;
    return p.title || p.workspace_name || fallbackTitle;
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    if (ms < 1000) return ms + 'ms';
    return (ms / 1000).toFixed(1) + 's';
  }

  function statusBadgeClass(st) {
    const s = String(st || '').toLowerCase();
    if (s === 'accepted' || s === 'completed' || s === 'passed' || s === 'pass' || s === 'committed' || s === 'available' || s === 'activated' || s === 'active') return 'ok';
    if (s === 'running' || s === 'in_progress' || s === 'ready') return 'accent';
    if (s === 'awaiting_acceptance' || s === 'presented' || s === 'pending' || s === 'changes_required' || s === 'changes_requested' || s === 'insufficient_evidence' || s === 'waiting') return 'warn';
    if (s === 'blocked' || s === 'failed' || s === 'fail' || s === 'rejected' || s === 'unavailable' || s === 'timed_out' || s === 'invalid_output') return 'danger';
    return '';
  }

  function statusLabel(raw) {
    const s = String(raw || '').toLowerCase();
    const map = {
      passed: ['已通过', 'Passed'],
      pass: ['已通过', 'Passed'],
      failed: ['未通过', 'Failed'],
      fail: ['未通过', 'Failed'],
      pending: ['待处理', 'Pending'],
      accepted: ['已验收', 'Accepted'],
      completed: ['已完成', 'Completed'],
      running: ['运行中', 'Running'],
      in_progress: ['进行中', 'In Progress'],
      active: ['活跃', 'Active'],
      ready: ['就绪', 'Ready'],
      blocked: ['已阻断', 'Blocked'],
      paused: ['已暂停', 'Paused'],
      waiting: ['等待中', 'Waiting'],
      closed: ['已结束', 'Closed'],
      terminated: ['已终止', 'Terminated'],
      abandoned: ['已放弃', 'Abandoned'],
      presented: ['已呈交', 'Presented'],
      awaiting_acceptance: ['待签收', 'Awaiting Acceptance'],
      changes_required: ['需修改', 'Changes Required'],
      changes_requested: ['已打回修改', 'Changes Requested'],
      insufficient_evidence: ['证据不足', 'Insufficient Evidence'],
      unavailable: ['不可用', 'Unavailable'],
      timed_out: ['已超时', 'Timed Out'],
      invalid_output: ['输出无效', 'Invalid Output'],
      unknown: ['未知', 'Unknown'],
      available: ['可用', 'Available'],
      activated: ['已激活', 'Activated'],
      disabled: ['已停用', 'Disabled'],
      parked: ['已暂挂', 'Parked'],
      unverified: ['未验证', 'Unverified'],
      committed: ['已提交', 'Committed'],
      rejected: ['已拒绝', 'Rejected'],
      internal_independent: ['宿主独立内审', 'Internal Independent'],
      external_reviewer: ['跨家族独立外审', 'External Reviewer'],
      write: ['可写', 'Write'],
      workspacewrite: ['工作区可写', 'Workspace Write'],
      readonly: ['只读', 'Read-Only'],
      read_only: ['只读', 'Read-Only'],
      none: ['无', 'None'],
    };
    const pair = map[s];
    if (pair) return uiText(pair[0], pair[1]);
    return raw ? String(raw) : '—';
  }

  function humanOutcomeLabel(raw) {
    const s = String(raw || '').toLowerCase();
    if (s === 'pending') return uiText('待签收', 'Pending');
    if (s === 'accepted') return uiText('已签收', 'Accepted');
    if (s === 'changes_requested') return uiText('已打回修改', 'Changes Requested');
    return statusLabel(raw);
  }

  function localizeNextStepProposal(proposal) {
    const rec = String((proposal && proposal.recommendation) || '');
    const rawRat = String((proposal && proposal.rationale) || '');
    const table = {
      advance_next_milestone: [
        '可进入下一里程碑',
        'Advance to Next Milestone',
        '所有技术检查、业务审核与真人签收均已完成，可由你决定开启下一里程碑。',
      ],
      address_changes_requested: [
        '按退回意见返修',
        'Address Requested Changes',
        '真人签收已提出定向修改要求，请完成重开的任务卡并重新呈交。',
      ],
      complete_technical_verification: [
        '补齐技术验证',
        'Complete Technical Verification',
        '技术检查未通过或任务包集成验证尚未完成。',
      ],
      address_business_review_findings: [
        '处理业务审核发现',
        'Address Business Review Findings',
        '业务审核返回需修改或未通过，请先解决审核问题后再签收。',
      ],
      review_insufficient_evidence_for_human_acceptance: [
        '复核审核证据不足警告',
        'Inspect Insufficient Review Evidence',
        '独立审核证据不完整（缺少所需隔离/会话证据或完整裁决），请审阅验收提示后再明确决策。',
      ],
      complete_business_review: [
        '补齐独立业务审核',
        'Complete Independent Business Review',
        '技术检查已通过，但独立业务审核证据尚未记录。',
      ],
      resolve_blocked_faults: [
        '解决已裁定故障',
        'Resolve Blocked Faults',
        '仍有已裁定故障记录未闭环，请确认所有阻断分支解决后再签收。',
      ],
      await_human_acceptance: [
        '等待真人签收',
        'Await Human Acceptance',
        '技术检查与业务审核均已通过，请呈交实时里程碑候选版本等待真人签收。',
      ],
    };
    const entry = table[rec];
    if (!entry) return { title: rec || '—', rationale: rawRat };
    return {
      title: uiText(entry[0], entry[1]),
      rationale: isZh() ? entry[2] : (rawRat || entry[1]),
    };
  }

  function findFirstSelectableLocator(tree) {
    if (!tree) return null;
    if (tree.kind === 'card') return tree.locator;
    if (Array.isArray(tree.children)) {
      for (const ch of tree.children) {
        const hit = findFirstSelectableLocator(ch);
        if (hit) return hit;
      }
      if (tree.children.length > 0) return tree.children[0].locator;
    }
    return tree.locator || null;
  }

  async function apiFetch(path, opts) {
    const headers = Object.assign({}, (opts && opts.headers) || {});
    if (session.bearerToken) {
      headers['authorization'] = 'Bearer ' + session.bearerToken;
    } else {
      const latestKey = readSavedOriginKey() || session.originKey;
      if (latestKey) {
        session.originKey = latestKey;
        headers['x-mf-origin-key'] = latestKey;
      }
    }
    if (opts && opts.method && opts.method !== 'GET' && session.csrfToken) {
      headers['x-csrf-token'] = session.csrfToken;
    }
    if (opts && opts.body) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(path, Object.assign({ credentials: 'same-origin' }, opts || {}, { headers }));
    } catch (_) {
      const e = new Error(uiText(
        '无法连接到本机 Milestone Flow 后台服务（服务可能已停止或正在重启）。',
        'Cannot reach local Milestone Flow service (it may be stopped or restarting).',
      ));
      e.isNetworkError = true;
      throw e;
    }
    let data = {};
    try { data = await res.json(); } catch (_) { data = {}; }
    if (!res.ok) {
      const baseMsg = data.message || (data.message_key ? t(data.message_key) : null) || data.code || ('HTTP ' + res.status);
      const reasonSuffix = data.reason_code && !String(baseMsg).includes(String(data.reason_code)) ? ' [' + data.reason_code + ']' : '';
      const e = new Error(baseMsg + reasonSuffix);
      e.status = res.status;
      e.code = data.code || null;
      throw e;
    }
    return data;
  }

  function toLoadErrorObj(err) {
    return {
      message: err instanceof Error ? err.message : String(err),
      status: err && typeof err.status === 'number' ? err.status : null,
      isNetworkError: Boolean(err && err.isNetworkError),
    };
  }

  function renderLoadErrorCard(title, errObj, retryId) {
    const isAuth = errObj && (errObj.status === 401 || errObj.status === 403);
    const isNet = Boolean(errObj && errObj.isNetworkError);
    const hint = isAuth
      ? uiText(
          '当前浏览器会话可能已因后台服务重启而失效。请点击「重新配对」，或在终端/宿主中重新打开配对链接。',
          'This browser session may have expired after a service restart. Click Re-pair or reopen a fresh pairing link.',
        )
      : isNet
        ? uiText(
            '请确认本机 milestone-flow-service 正在运行后点击「重试加载」。',
            'Ensure the local milestone-flow-service is running, then click Retry.',
          )
        : uiText('请稍后点击「重试加载」，或返回项目列表重试。', 'Click Retry or return to the projects list.');
    return \`
      <section class="card" id="load-error-card">
        <h2>\${esc(title)}</h2>
        <div class="error-box mt-8">\${esc((errObj && errObj.message) || uiText('加载失败', 'Failed to load'))}</div>
        <p class="muted small">\${esc(hint)}</p>
        <div class="controls mt-12">
          <button type="button" class="btn primary" id="\${esc(retryId)}">\${esc(uiText('重试加载', 'Retry'))}</button>
          \${isAuth ? \`<button type="button" class="btn" data-reenter-pairing="1">\${esc(uiText('重新配对', 'Re-pair Session'))}</button>\` : ''}
          <button type="button" class="btn" data-back-home-inline="1">← \${esc(t('ui.nav.home'))}</button>
        </div>
      </section>
    \`;
  }

  async function pairWithCode(code, opts) {
    const fromHash = Boolean(opts && opts.fromHash);
    const wasPaired = Boolean(state.paired);
    state.pairError = null;
    state.pairNotice = null;
    state.logoutError = null;
    try {
      const res = await fetch('/api/v1/ui/session/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairing_code: code, session_mode: 'cookie' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.code || 'FORBIDDEN');
      if (data.origin_key) {
        session.bearerToken = null;
        session.originKey = data.origin_key;
        writeSavedOriginKey(data.origin_key);
      } else {
        session.originKey = null;
        session.bearerToken = data.bearer_token || null;
      }
      session.csrfToken = data.csrf_token || null;
      state.uiLocale = data.ui_locale || state.uiLocale;
      state.activeSessionCount = Number(data.active_sessions) || 1;
      state.sessionExpiresAt = data.expires_at || null;
      state.pairCodeDraft = '';
      state.paired = true;
      state.activeTab = 'home';
      state.selectedProjectId = null;
      await loadBootstrap();
    } catch (err) {
      if (fromHash) {
        const resumed = await tryResumeSession({ preserveViewIfPaired: wasPaired });
        if (resumed) return;
      }
      state.paired = false;
      state.pairError = t('ui.pair.invalid');
      render();
    }
  }

  async function refreshCurrentSessionMeta() {
    const key = readSavedOriginKey() || session.originKey;
    if (!key && !session.bearerToken) return false;
    const headers = session.bearerToken
      ? { authorization: 'Bearer ' + session.bearerToken }
      : { 'x-mf-origin-key': key };
    const res = await fetch('/api/v1/ui/session/current', { credentials: 'same-origin', headers });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && !session.bearerToken && key) {
        clearSavedOriginKey(key);
      }
      return false;
    }
    const data = await res.json();
    if (!data || data.authenticated !== true) return false;
    if (!session.bearerToken) session.originKey = key;
    session.csrfToken = data.csrf_token || session.csrfToken;
    state.uiLocale = data.ui_locale || state.uiLocale;
    state.activeSessionCount = Number(data.active_sessions) || 1;
    state.sessionExpiresAt = data.expires_at || null;
    return true;
  }

  async function tryResumeSession(opts) {
    const preserveViewIfPaired = Boolean(opts && opts.preserveViewIfPaired);
    try {
      const savedKey = readSavedOriginKey() || session.originKey;
      if (!savedKey && !session.bearerToken) return false;
      const ok = await refreshCurrentSessionMeta();
      if (!ok) return false;
      state.paired = true;
      state.pairError = null;
      state.pairNotice = null;
      state.logoutError = null;
      if (!preserveViewIfPaired) {
        state.activeTab = 'home';
        state.selectedProjectId = null;
        await loadBootstrap();
      } else {
        render();
      }
      return true;
    } catch (_) {
      // No active port-bound browser session; remain on pairing gate.
      return false;
    }
  }

  async function logoutSession(revokeAll) {
    if (state.logoutBusy) return;
    state.logoutBusy = true;
    state.logoutError = null;
    render();
    let logoutOriginKey = readSavedOriginKey() || session.originKey;
    try {
      try {
        await apiFetch('/api/v1/ui/session/logout', {
          method: 'POST',
          body: JSON.stringify({ all: Boolean(revokeAll) }),
        });
      } catch (firstErr) {
        if (firstErr && firstErr.status === 403 && (readSavedOriginKey() || session.originKey) && (await refreshCurrentSessionMeta())) {
          logoutOriginKey = session.originKey || logoutOriginKey;
          await apiFetch('/api/v1/ui/session/logout', {
            method: 'POST',
            body: JSON.stringify({ all: Boolean(revokeAll) }),
          });
        } else {
          throw firstErr;
        }
      }
      session.bearerToken = null;
      session.originKey = null;
      session.csrfToken = null;
      // Guard against delayed-response race: NEVER delete a newer origin key written by another tab after this logout started.
      if (logoutOriginKey) clearSavedOriginKey(logoutOriginKey);
      state.pairCodeDraft = '';
      state.paired = false;
      state.activeSessionCount = 0;
      state.sessionExpiresAt = null;
      state.selectedProjectId = null;
      state.activeTab = 'home';
      state.machineSettings = null;
      state.overview = null;
      state.settings = null;
      state.pairError = null;
      state.logoutError = null;
      state.pairNotice = revokeAll
        ? uiText('已注销本机所有浏览器会话（并作废未使用的配对码）。下次点击 Milestone Flow.app 或运行 milestone-flow-service open 即可自动重连。', 'Signed out all browser sessions on this machine (and invalidated pending pairing codes). Open Milestone Flow.app or run milestone-flow-service open to reconnect.')
        : uiText('已退出当前浏览器会话。', 'Signed out of this browser session.');
    } catch (err) {
      // Fail visibly: NEVER claim logout succeeded or discard state silently when the server rejected or failed!
      const msg = err && err.message ? err.message : String(err);
      state.logoutError = revokeAll
        ? uiText('注销全部会话失败：', 'Failed to sign out all sessions: ') + msg + uiText('（浏览器会话可能仍然有效，请检查本机服务与文件权限后重试）', ' (Browser sessions may still be active; check service status and file permissions, then retry.)')
        : uiText('退出当前会话失败：', 'Failed to sign out: ') + msg + uiText('（当前会话 Cookie 可能仍未清除，请重试）', ' (Session cookie may still be active; please retry.)');
    } finally {
      state.logoutBusy = false;
      render();
    }
  }

  async function loadBootstrap() {
    if (!state.paired) { render(); return; }
    const reqId = ++state.requestSeq;
    try {
      const data = await apiFetch('/api/v1/ui/bootstrap?ui_locale=' + encodeURIComponent(state.uiLocale) + '&design_language=' + encodeURIComponent(state.designLanguage));
      if (reqId !== state.requestSeq) return;
      state.catalogs = data.catalogs || state.catalogs;
      state.projects = data.projects || [];
      if (state.selectedProjectId && !state.projects.some(p => p.project_id === state.selectedProjectId)) {
        state.selectedProjectId = null;
        state.activeTab = 'home';
        state.overview = null;
        state.planDetails = {};
        state.closeout = null;
        state.settings = null;
      }
      render();
    } catch (err) {
      if (reqId !== state.requestSeq) return;
      const errObj = toLoadErrorObj(err);
      if (errObj.status === 401 || errObj.status === 403) {
        session.bearerToken = null;
        session.csrfToken = null;
        state.paired = false;
        state.pairError = uiText('当前浏览器会话已失效（可能因本机服务重启），请重新输入配对码或重新打开配对链接。', 'Browser session expired (service may have restarted). Please pair again.');
      } else {
        state.homeError = errObj.message;
      }
      render();
    }
  }

  async function loadProjectData(projectId) {
    if (!state.paired || !projectId) return;
    const reqId = ++state.requestSeq;
    state.projectLoadError = null;
    state.projectSettingsLoadError = null;
    const q = '?ui_locale=' + encodeURIComponent(state.uiLocale) + '&design_language=' + encodeURIComponent(state.designLanguage);
    let settingsErr = null;
    let ov;
    let planRes;
    let settings;
    let cliInv;
    try {
      [ov, planRes, settings, cliInv] = await Promise.all([
        apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/overview' + q),
        apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/plan' + q).catch(() => null),
        apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/settings').catch((err) => { settingsErr = toLoadErrorObj(err); return null; }),
        apiFetch('/api/v1/settings/cli-inventory').catch(() => null),
      ]);
    } catch (err) {
      if (state.selectedProjectId !== projectId || reqId !== state.requestSeq) return;
      state.projectLoadError = toLoadErrorObj(err);
      if (settingsErr) state.projectSettingsLoadError = settingsErr;
      render();
      return;
    }
    let closeout = null;
    try {
      closeout = await apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/closeout');
    } catch (_) { closeout = null; }
    // Guard against stale async responses after rapid project or locale switch!
    if (state.selectedProjectId !== projectId || reqId !== state.requestSeq) return;
    state.overview = ov;
    state.planDetails = (planRes && planRes.node_details) ? planRes.node_details : {};
    if (settings) {
      state.settings = settings;
      state.projectSettingsLoadError = null;
    } else if (settingsErr) {
      state.projectSettingsLoadError = settingsErr;
    }
    if (settings) {
      const effectiveDesignLang = getEffectiveDesignContentLanguage(settings);
      if (!state.designLanguageManualView && effectiveDesignLang && state.designLanguage !== effectiveDesignLang) {
        state.designLanguage = effectiveDesignLang;
        // Re-fetch overview/plan in the persisted design language so UI strictly honors saved configuration!
        const q2 = '?ui_locale=' + encodeURIComponent(state.uiLocale) + '&design_language=' + encodeURIComponent(state.designLanguage);
        const [ov2, planRes2] = await Promise.all([
          apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/overview' + q2).catch(() => ov),
          apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/plan' + q2).catch(() => planRes),
        ]);
        if (state.selectedProjectId !== projectId || reqId !== state.requestSeq) return;
        state.overview = ov2;
        state.planDetails = (planRes2 && planRes2.node_details) ? planRes2.node_details : {};
      }
      if (!state.roleSeatDirty[projectId] && settings.role_seats) {
        state.roleSeatDrafts[projectId] = normalizeRoleSeatMatrix(settings.role_seats);
      }
      if (!state.internalSeatDirty[projectId] && settings.internal_review_seat) {
        state.internalSeatDrafts[projectId] = normalizeInternalSeat(settings.internal_review_seat);
      }
      if (!state.externalPoolDirty[projectId] && Array.isArray(settings.external_reviewer_pool)) {
        state.externalPoolDrafts[projectId] = mergeProjectExternalRoster(
          settings.global_external_reviewer_pool || settings.external_reviewer_pool,
          settings.external_reviewer_pool,
          settings.external_reviewer_pool_origin === 'project_override',
        );
      }
      if (!state.poolPolicyDirty[projectId] && settings.review_pool_policy) {
        state.poolPolicyDrafts[projectId] = normalizePoolPolicy(settings.review_pool_policy);
      }
    }
    state.cliInventory = cliInv;
    state.closeout = closeout;
    if (!state.selectedLocator || !state.planDetails[state.selectedLocator]) {
      state.selectedLocator = findFirstSelectableLocator(ov.plan_tree);
    }
    render();
  }

  const MACHINE_DRAFT_KEY = '__machine__';

  function isGlobalSettingsView() {
    return state.paired && state.activeTab === 'global_settings';
  }

  function activeSettingsKey() {
    return isGlobalSettingsView() ? MACHINE_DRAFT_KEY : state.selectedProjectId;
  }

  function activeSettingsPayload() {
    return isGlobalSettingsView() ? state.machineSettings : state.settings;
  }

  async function loadMachineSettings() {
    if (!state.paired) return;
    const reqId = ++state.requestSeq;
    state.machineSettingsLoadError = null;
    let machineCfg = null;
    let cliInv = null;
    try {
      [machineCfg, cliInv] = await Promise.all([
        apiFetch('/api/v1/settings/machine'),
        apiFetch('/api/v1/settings/cli-inventory').catch(() => null),
      ]);
    } catch (err) {
      if (reqId !== state.requestSeq) return;
      const errObj = toLoadErrorObj(err);
      state.machineSettingsLoadError = errObj;
      if (state.machineSettings) {
        state.settingsError = errObj.message;
      }
      render();
      return;
    }
    if (reqId !== state.requestSeq) return;
    state.machineSettings = machineCfg;
    state.machineSettingsLoadError = null;
    if (cliInv !== null) state.cliInventory = cliInv;
    if (machineCfg) {
      if (!state.roleSeatDirty[MACHINE_DRAFT_KEY] && machineCfg.role_seats) {
        state.roleSeatDrafts[MACHINE_DRAFT_KEY] = normalizeRoleSeatMatrix(machineCfg.role_seats);
      }
      if (!state.internalSeatDirty[MACHINE_DRAFT_KEY] && machineCfg.internal_review_seat) {
        state.internalSeatDrafts[MACHINE_DRAFT_KEY] = normalizeInternalSeat(machineCfg.internal_review_seat);
      }
      if (!state.externalPoolDirty[MACHINE_DRAFT_KEY] && Array.isArray(machineCfg.external_reviewer_pool)) {
        state.externalPoolDrafts[MACHINE_DRAFT_KEY] = machineCfg.external_reviewer_pool.map(normalizeExternalSeat);
      }
      if (!state.poolPolicyDirty[MACHINE_DRAFT_KEY] && machineCfg.review_pool_policy) {
        state.poolPolicyDrafts[MACHINE_DRAFT_KEY] = normalizePoolPolicy(machineCfg.review_pool_policy);
      }
      if (state.addSeatDraft && state.addSeatDraft.adapter_id && !state.addSeatDraft.model_custom) {
        const curAid = state.addSeatDraft.adapter_id;
        const curMid = state.addSeatDraft.model_id;
        if (!curMid || !isKnownModelForAdapter(curAid, curMid)) {
          const syncedModel = defaultModelForAdapter(curAid) || curMid;
          state.addSeatDraft = Object.assign({}, state.addSeatDraft, {
            model_id: syncedModel,
            reasoning_effort: clampEffortFor(curAid, syncedModel, state.addSeatDraft.reasoning_effort),
          });
        }
      }
    }
    render();
  }

  async function openGlobalSettings(sectionId) {
    if (!state.paired) return;
    if (state.selectedProjectId) state.returnProjectId = state.selectedProjectId;
    state.activeTab = 'global_settings';
    state.addSeatModalOpen = false;
    state.settingsNotice = null;
    state.settingsError = null;
    state.machineSettingsLoadError = null;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    render();
    await loadMachineSettings();
    if (sectionId) {
      setTimeout(() => {
        const target = document.getElementById('sec-' + sectionId);
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 30);
    }
  }

  function mergeProjectExternalRoster(globalPool, projectPool, isProjectOverride) {
    const gList = Array.isArray(globalPool) ? globalPool.map(normalizeExternalSeat) : [];
    const pList = Array.isArray(projectPool) ? projectPool.map(normalizeExternalSeat) : [];
    if (!isProjectOverride) return gList;
    const pById = {};
    for (const p of pList) pById[p.seat_id] = p;
    return gList.map(g => {
      const ov = pById[g.seat_id];
      if (!ov) return Object.assign({}, g, { enabled: false });
      return Object.assign({}, g, ov, { adapter_id: g.adapter_id });
    }).sort((a, b) => (Number(a.priority) || 100) - (Number(b.priority) || 100) || String(a.seat_id).localeCompare(String(b.seat_id)));
  }

  function getEffectiveDesignContentLanguage(settings) {
    if (!settings) return null;
    const f = Array.isArray(settings.resolved_fields)
      ? settings.resolved_fields.find(x => x && x.key === 'design_content_languages')
      : null;
    const raw = f ? f.effective_value : (
      (settings.machine_defaults && settings.machine_defaults.design_content_languages) ||
      'en'
    );
    return raw === 'en+zh-CN' ? 'zh-CN' : 'en';
  }

  const VALID_EFFORT_SET = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

  function normalizeEffortValue(val) {
    return typeof val === 'string' && VALID_EFFORT_SET.has(val) ? val : '';
  }

  function effortOptionLabel(level) {
    if (level === 'none') return uiText('关闭思考（none）', 'none (Off)');
    if (level === 'minimal') return uiText('极简（minimal）', 'minimal');
    if (level === 'low') return uiText('低（low · 快速）', 'low');
    if (level === 'medium') return uiText('中（medium · 均衡）', 'medium');
    if (level === 'high') return uiText('高（high · 深度思考）', 'high');
    if (level === 'xhigh') return uiText('极高（xhigh · 深度推理）', 'xhigh');
    if (level === 'max') return uiText('最高（max · 全力思考）', 'max');
    if (level === 'ultra') return uiText('极致（ultra · 超级推理）', 'ultra');
    if (level === 'persistent') return uiText('持久（persistent · 持续深思）', 'persistent');
    return level;
  }

  function getAdapterCatalog() {
    const src = activeSettingsPayload() || state.settings || state.machineSettings;
    if (src && Array.isArray(src.adapter_catalog) && src.adapter_catalog.length > 0) {
      return src.adapter_catalog;
    }
    return [
      { adapter_id: 'codex-cli', family: 'codex', role_kind: 'worker', label: 'Codex CLI', label_zh: 'Codex CLI', default_model: 'gpt-6.3-astra', default_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', label_zh: 'GPT-6.3-Astra', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }, { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', label_zh: 'GPT-6.2-Sol', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }] },
      { adapter_id: 'codex-cli-reviewer', family: 'codex', role_kind: 'reviewer', label: 'Codex CLI Reviewer', label_zh: 'Codex CLI 审核器', default_model: 'gpt-6.3-astra', default_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', label_zh: 'GPT-6.3-Astra', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }, { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', label_zh: 'GPT-6.2-Sol', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }] },
      { adapter_id: 'claude-cli', family: 'claude', role_kind: 'worker', label: 'Claude Code CLI', label_zh: 'Claude Code CLI', default_model: 'claude-sonnet-5-5', default_efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'claude-fable-5-2', label: 'Claude Fable 5.2', label_zh: 'Claude Fable 5.2' }, { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', label_zh: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', label_zh: 'Claude Sonnet 5.5' }] },
      { adapter_id: 'claude-cli-reviewer', family: 'claude', role_kind: 'reviewer', label: 'Claude Code Reviewer', label_zh: 'Claude Code 审核器', default_model: 'claude-sonnet-5-5', default_efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'claude-fable-5-2', label: 'Claude Fable 5.2', label_zh: 'Claude Fable 5.2' }, { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', label_zh: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', label_zh: 'Claude Sonnet 5.5' }] },
      { adapter_id: 'agy-cli', family: 'agy', role_kind: 'worker', label: 'Antigravity (AGY) CLI', label_zh: 'Antigravity (AGY) CLI', default_model: 'gemini-4-neon-medium', default_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', label_zh: 'Gemini 4 Neon (XHigh)' }, { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', label_zh: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', label_zh: 'Gemini 4 Neon (Medium)' }, { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', label_zh: 'Gemini 4 Neon (Low)' }] },
      { adapter_id: 'agy-reviewer', family: 'agy', role_kind: 'reviewer', label: 'Antigravity (AGY) Reviewer', label_zh: 'Antigravity (AGY) 审核器', default_model: 'gemini-4-neon-medium', default_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', label_zh: 'Gemini 4 Neon (XHigh)' }, { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', label_zh: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', label_zh: 'Gemini 4 Neon (Medium)' }, { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', label_zh: 'Gemini 4 Neon (Low)' }] },
      { adapter_id: 'grok-cli', family: 'grok', role_kind: 'worker', label: 'Grok Build (Grok) CLI', label_zh: 'Grok Build (Grok) CLI', default_model: 'grok-4.7', default_efforts: ['low', 'medium', 'high', 'xhigh'], models: [{ id: 'grok-4.7', label: 'Grok 4.7', label_zh: 'Grok 4.7' }, { id: 'grok-4.6', label: 'Grok 4.6', label_zh: 'Grok 4.6' }, { id: 'grok-4.5', label: 'Grok 4.5', label_zh: 'Grok 4.5' }] },
      { adapter_id: 'grok-cli-reviewer', family: 'grok', role_kind: 'reviewer', label: 'Grok CLI Reviewer', label_zh: 'Grok CLI 审核器', default_model: 'grok-4.7', default_efforts: ['low', 'medium', 'high', 'xhigh'], models: [{ id: 'grok-4.7', label: 'Grok 4.7', label_zh: 'Grok 4.7' }, { id: 'grok-4.6', label: 'Grok 4.6', label_zh: 'Grok 4.6' }, { id: 'grok-4.5', label: 'Grok 4.5', label_zh: 'Grok 4.5' }] },
      { adapter_id: 'opencode-cli', family: 'opencode', role_kind: 'worker', label: 'OpenCode CLI', label_zh: 'OpenCode CLI', default_model: 'anthropic/claude-sonnet-4-6', default_efforts: ['low', 'medium', 'high'], models: [{ id: 'anthropic/claude-sonnet-4-6', label: 'Anthropic Claude Sonnet 4.6 (via OpenCode)', label_zh: 'Anthropic Claude Sonnet 4.6（via OpenCode）' }, { id: 'openai/gpt-5', label: 'OpenAI GPT-5 (via OpenCode)', label_zh: 'OpenAI GPT-5（via OpenCode）' }, { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro (via OpenCode)', label_zh: 'Google Gemini 2.5 Pro（via OpenCode）' }] },
      { adapter_id: 'opencode-cli-reviewer', family: 'opencode', role_kind: 'reviewer', label: 'OpenCode CLI Reviewer', label_zh: 'OpenCode CLI 审核器', default_model: 'anthropic/claude-sonnet-4-6', default_efforts: ['low', 'medium', 'high'], models: [{ id: 'anthropic/claude-sonnet-4-6', label: 'Anthropic Claude Sonnet 4.6 (via OpenCode)', label_zh: 'Anthropic Claude Sonnet 4.6（via OpenCode）' }, { id: 'openai/gpt-5', label: 'OpenAI GPT-5 (via OpenCode)', label_zh: 'OpenAI GPT-5（via OpenCode）' }, { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro (via OpenCode)', label_zh: 'Google Gemini 2.5 Pro（via OpenCode）' }] },
      { adapter_id: 'host-self', family: 'host', role_kind: 'both', label: 'Active Host Default', label_zh: '跟随当前宿主默认', default_model: null, default_efforts: ['low', 'medium', 'high'], models: [] },
    ];
  }

  function findAdapterMeta(adapterId) {
    const list = getAdapterCatalog();
    return list.find(a => a.adapter_id === adapterId || (adapterId === 'agy-cli-reviewer' && a.adapter_id === 'agy-reviewer')) || null;
  }

  function defaultModelForAdapter(adapterId) {
    const meta = findAdapterMeta(adapterId);
    return meta && meta.default_model ? meta.default_model : '';
  }

  function supportedEffortsFor(adapterId, modelId) {
    const meta = findAdapterMeta(adapterId);
    if (meta) {
      const m = (Array.isArray(meta.models) ? meta.models : []).find(x => x.id === modelId);
      if (m && Array.isArray(m.supported_efforts) && m.supported_efforts.length > 0) return m.supported_efforts;
      if (Array.isArray(meta.default_efforts) && meta.default_efforts.length > 0) return meta.default_efforts;
    }
    return ['low', 'medium', 'high'];
  }

  function clampEffortFor(adapterId, modelId, currentEffort) {
    const cur = normalizeEffortValue(currentEffort);
    if (!cur) return '';
    const allowed = supportedEffortsFor(adapterId, modelId);
    if (allowed.includes(cur)) return cur;
    return allowed.includes('medium') ? 'medium' : (allowed[0] || '');
  }

  function autoSeatDisplayName(adapterId, modelId) {
    const am = findAdapterMeta(adapterId);
    const base = am ? (isZh() ? am.label_zh : am.label) : adapterId;
    return modelId ? (base + ' · ' + modelId) : base;
  }

  function isAutoGeneratedSeatName(label, adapterId, modelId) {
    const cur = String(label || '').trim();
    if (!cur) return true;
    const am = findAdapterMeta(adapterId);
    const candidates = [
      adapterId,
      adapterId + (modelId ? ' · ' + modelId : ''),
      am ? am.label : '',
      am ? am.label_zh : '',
      am && modelId ? (am.label + ' · ' + modelId) : '',
      am && modelId ? (am.label_zh + ' · ' + modelId) : '',
    ].filter(Boolean);
    return candidates.includes(cur);
  }

  function renderLinkedEffortControl(adapterId, modelId, currentEffort, selectAttrs) {
    const efforts = supportedEffortsFor(adapterId, modelId);
    const cur = normalizeEffortValue(currentEffort);
    const opts = (cur && !efforts.includes(cur)) ? efforts.concat([cur]) : efforts;
    return \`
      <select class="field-input" \${selectAttrs}>
        <option value="" \${!cur ? 'selected' : ''}>\${esc(uiText('默认', 'Default'))}</option>
        \${opts.map(lv => \`<option value="\${esc(lv)}" \${cur === lv ? 'selected' : ''}>\${esc(effortOptionLabel(lv))}</option>\`).join('')}
      </select>
    \`;
  }

  function isKnownModelForAdapter(adapterId, modelId) {
    if (!modelId) return true;
    const meta = findAdapterMeta(adapterId);
    if (!meta || !Array.isArray(meta.models)) return false;
    return meta.models.some(m => m.id === modelId);
  }

  function renderLinkedModelControl(adapterId, currentModelId, forceCustom, selectAttrs, inputAttrs) {
    const meta = findAdapterMeta(adapterId);
    const models = (meta && Array.isArray(meta.models)) ? meta.models : [];
    const trimmed = String(currentModelId || '').trim();
    const isCustom = Boolean(forceCustom) || (Boolean(trimmed) && !models.some(m => m.id === trimmed));
    const selectVal = isCustom ? '__custom__' : trimmed;
    return \`
      <div class="model-linked-stack">
        <select class="field-input" \${selectAttrs}>
          <option value="" \${selectVal === '' ? 'selected' : ''}>\${esc(uiText('跟随 CLI 默认', 'Follow CLI Default'))}\${meta && meta.default_model ? ' (' + esc(meta.default_model) + ')' : ''}</option>
          \${models.map(m => \`<option value="\${esc(m.id)}" \${selectVal === m.id ? 'selected' : ''}>\${esc(isZh() ? (m.label_zh || m.label) : m.label)}</option>\`).join('')}
          <option value="__custom__" \${selectVal === '__custom__' ? 'selected' : ''}>\${esc(uiText('自定义模型 ID…', 'Custom Model ID…'))}</option>
        </select>
        \${isCustom ? \`<input class="field-input" type="text" \${inputAttrs} value="\${esc(trimmed)}" placeholder="\${esc(meta && meta.default_model ? meta.default_model : 'model-id')}" />\` : ''}
      </div>
    \`;
  }

  function hostInternalReviewerAdapter(hostId) {
    if (hostId === 'claude') return 'claude-cli-reviewer';
    if (hostId === 'agy') return 'agy-reviewer';
    if (hostId === 'opencode') return 'opencode-cli-reviewer';
    if (hostId === 'grokbuild') return 'grok-cli-reviewer';
    return 'codex-cli-reviewer';
  }

  function normalizeRoleSeatMatrix(raw) {
    const r = raw || {};
    const host = (r.primary_host === 'claude' || r.primary_host === 'agy' || r.primary_host === 'opencode' || r.primary_host === 'grokbuild')
      ? r.primary_host
      : 'codex';
    const srcCfg = activeSettingsPayload() || state.settings || state.machineSettings;
    const presetSeats = (srcCfg && srcCfg.host_presets && srcCfg.host_presets[host] && srcCfg.host_presets[host].role_seats && srcCfg.host_presets[host].role_seats.seats) || {};
    const srcSeats = (r.seats && typeof r.seats === 'object') ? r.seats : {};
    const outSeats = {};
    for (const k of ['coordinator', 'implementation', 'repair', 'complex_repair', 'internal_review']) {
      const s = srcSeats[k] || presetSeats[k] || {};
      const fallbackAdapter = k === 'internal_review'
        ? hostInternalReviewerAdapter(host)
        : ((presetSeats[k] && presetSeats[k].adapter_id) || 'codex-cli');
      outSeats[k] = {
        label: typeof s.label === 'string' && s.label.trim() ? s.label : k,
        adapter_id: typeof s.adapter_id === 'string' && s.adapter_id.trim() ? s.adapter_id : fallbackAdapter,
        model_id: typeof s.model_id === 'string' ? s.model_id : '',
        model_custom: Boolean(s.model_custom),
        reasoning_effort: normalizeEffortValue(s.reasoning_effort),
        enabled: true,
      };
    }
    return { primary_host: host, seats: outSeats };
  }

  function normalizeInternalSeat(raw) {
    const r = raw || {};
    return {
      label: typeof r.label === 'string' && r.label.trim() ? r.label : 'Internal Self-Review',
      adapter_id: typeof r.adapter_id === 'string' && r.adapter_id.trim() ? r.adapter_id : 'codex-cli-reviewer',
      model_id: typeof r.model_id === 'string' ? r.model_id : '',
      model_custom: Boolean(r.model_custom),
      reasoning_effort: normalizeEffortValue(r.reasoning_effort),
      enabled: true,
    };
  }

  function normalizeExternalSeat(raw, idx) {
    const r = raw || {};
    return {
      seat_id: typeof r.seat_id === 'string' && r.seat_id.trim() ? r.seat_id : (r.adapter_id || ('reviewer-' + (idx + 1))),
      adapter_id: typeof r.adapter_id === 'string' && r.adapter_id.trim() ? r.adapter_id : 'codex-cli-reviewer',
      label: typeof r.label === 'string' && r.label.trim() ? r.label : (r.adapter_id || 'Reviewer'),
      model_id: typeof r.model_id === 'string' ? r.model_id : '',
      model_custom: Boolean(r.model_custom),
      reasoning_effort: normalizeEffortValue(r.reasoning_effort),
      priority: Number.isInteger(r.priority) ? r.priority : (idx + 1) * 10,
      enabled: Boolean(r.enabled),
      status: typeof r.status === 'string' && r.status.trim() ? r.status : (r.enabled ? 'available' : 'disabled'),
      purposes: Array.isArray(r.purposes) ? r.purposes.join(', ') : 'card_review',
      tags: Array.isArray(r.tags) ? r.tags.slice() : [],
    };
  }

  function normalizePoolPolicy(raw) {
    const r = raw || {};
    const strategy = r.strategy === 'round_robin' ? 'round_robin' : 'priority';
    const tags = Array.isArray(r.tags) ? r.tags.map((t, idx) => ({
      tag_id: typeof t.tag_id === 'string' && t.tag_id.trim() ? t.tag_id.trim() : ('custom-tag-' + (idx + 1)),
      name: typeof t.name === 'string' ? t.name : '',
      priority: Number.isInteger(Number(t.priority)) ? Number(t.priority) : (idx + 1) * 10,
      description: typeof t.description === 'string' ? t.description : '',
    })) : [];
    return { strategy, tags };
  }

  function jumpToSettingsSection(sectionId) {
    if (!isGlobalSettingsView()) {
      state.activeTab = 'settings';
      if (state.selectedProjectId && (sectionId === 'seat-pool' || sectionId === 'external-pool')) {
        state.projectSeatsExpanded[state.selectedProjectId] = true;
      }
      render();
    }
    if (sectionId) {
      setTimeout(() => {
        const target = document.getElementById('sec-' + sectionId);
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 30);
    }
  }

  const REVIEWER_PRESETS = {
    'codex-cli-reviewer': { adapter_id: 'codex-cli-reviewer', label: '', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium', purposes: 'card_review, plan_review' },
    'claude-cli-reviewer': { adapter_id: 'claude-cli-reviewer', label: '', model_id: 'claude-sonnet-5-5', reasoning_effort: 'medium', purposes: 'card_review, plan_review, design_adjudication' },
    'grok-cli-reviewer': { adapter_id: 'grok-cli-reviewer', label: '', model_id: 'grok-4.7', reasoning_effort: 'medium', purposes: 'card_review, plan_review' },
    'opencode-cli-reviewer': { adapter_id: 'opencode-cli-reviewer', label: '', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'medium', purposes: 'card_review, plan_review' },
    'agy-reviewer': { adapter_id: 'agy-reviewer', label: '', model_id: 'gemini-4-neon-medium', reasoning_effort: 'medium', purposes: 'card_review' },
    'custom': { adapter_id: '', label: '', model_id: '', reasoning_effort: 'medium', purposes: 'card_review' },
  };

  async function selectProject(projectId, tab, locator) {
    state.selectedProjectId = projectId;
    state.returnProjectId = null;
    state.overview = null;
    state.planDetails = {};
    state.closeout = null;
    state.settings = null;
    state.selectedLocator = locator || null;
    state.designLanguageManualView = false;
    state.batchErrors = [];
    state.settingsNotice = null;
    state.settingsError = null;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    state.activeTab = (tab && tab !== 'home' && tab !== 'global_settings' && tab !== 'closeout') ? tab : 'progress';
    render();
    await loadProjectData(projectId);
  }

  function returnToHome() {
    state.selectedProjectId = null;
    state.returnProjectId = null;
    state.activeTab = 'home';
    state.overview = null;
    state.planDetails = {};
    state.closeout = null;
    state.settings = null;
    state.selectedLocator = null;
    state.settingsNotice = null;
    state.settingsError = null;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    state.confirmRemoveProjectId = null;
    state.homeError = null;
    render();
    loadBootstrap().catch(() => {});
  }

  async function setUiLocale(locale) {
    state.uiLocale = locale;
    if (state.paired) {
      try {
        await apiFetch('/api/v1/ui/locale', { method: 'POST', body: JSON.stringify({ locale }) });
      } catch (_) { /* read-only fallback */ }
      await loadBootstrap();
      if (isGlobalSettingsView()) await loadMachineSettings();
      else if (state.selectedProjectId) await loadProjectData(state.selectedProjectId);
    } else {
      render();
    }
  }

  async function submitBatchDecisions() {
    if (!state.selectedProjectId || !state.overview) return;
    const prefix = state.selectedProjectId + ':';
    const items = [];
    for (const d of state.overview.pending_decisions) {
      const draft = state.drafts[prefix + d.id];
      if (!draft || !draft.choice) continue;
      items.push({
        decision_kind: d.decision_kind,
        id: d.id,
        choice: draft.choice,
        feedback: draft.feedback || '',
        reopen_card_ids: Array.isArray(draft.reopen_card_ids) ? draft.reopen_card_ids : [],
      });
    }
    if (items.length === 0) return;
    state.batchErrors = [];
    const res = await apiFetch('/api/v1/projects/' + encodeURIComponent(state.selectedProjectId) + '/decisions/batch', {
      method: 'POST',
      body: JSON.stringify({ decisions: items }),
    });
    for (const r of (res.results || [])) {
      if (r.ok) {
        delete state.drafts[prefix + r.id];
      } else {
        // Preserve failed draft AND display exact per-item error!
        state.batchErrors.push((r.id || '') + ': ' + (r.error || 'Failed'));
      }
    }
    await loadProjectData(state.selectedProjectId);
    await loadBootstrap();
  }

  function parseSettingValue(key, raw) {
    if (key === 'writing_attempts_per_project' || key === 'total_active_operations') {
      const n = Number(raw);
      return Number.isFinite(n) ? Math.floor(n) : raw;
    }
    return raw;
  }

  function getDirtySettingsSummary(scope) {
    const sk = scope === 'machine' ? MACHINE_DRAFT_KEY : state.selectedProjectId;
    const st = scope === 'machine' ? state.machineSettings : state.settings;
    if (!sk || !st) {
      return { count: 0, labels: [], paramKeys: [], roleDirty: false, externalDirty: false };
    }
    const fieldByKey = {};
    for (const f of (st.resolved_fields || [])) {
      if (f && f.key) fieldByKey[f.key] = f;
    }
    const keysToCheck = scope === 'machine'
      ? ['total_active_operations', 'login_startup', 'writing_attempts_per_project', 'design_content_languages']
      : ['writing_attempts_per_project'];
    const paramKeys = [];
    const labels = [];
    for (const k of keysToCheck) {
      const editKey = sk + ':' + k;
      if (!Object.prototype.hasOwnProperty.call(state.settingEdits, editKey)) continue;
      const rawDraft = String(state.settingEdits[editKey] ?? '').trim();
      const persisted = fieldByKey[k]
        ? String(fieldByKey[k].effective_value ?? '').trim()
        : (k === 'design_content_languages'
            ? String((st.machine_defaults && st.machine_defaults.design_content_languages) || 'en').trim()
            : '');
      if (rawDraft !== persisted) {
        paramKeys.push(k);
        labels.push(k === 'design_content_languages'
          ? uiText('全局设计语言', 'Global Design Language')
          : settingMeta(k).title);
      }
    }
    const roleDirty = Boolean(state.roleSeatDirty[sk]) || Boolean(state.internalSeatDirty[sk]);
    if (roleDirty) {
      labels.push(uiText('宿主与核心 5 席位', 'Host & Core 5 Seats'));
    }
    const externalDirty = Boolean(state.externalPoolDirty[sk]) || Boolean(state.poolPolicyDirty[sk]);
    if (externalDirty) {
      labels.push(scope === 'machine'
        ? uiText('全局外审目录与标签', 'Global External Reviewers & Tags')
        : uiText('本项目外审席位', 'Project External Reviewers'));
    }
    const count = paramKeys.length + (roleDirty ? 1 : 0) + (externalDirty ? 1 : 0);
    return { count, labels, paramKeys, roleDirty, externalDirty };
  }

  function buildUnifiedSaveMetaHtml(summary) {
    if (state.settingsSaveBusy) {
      return \`<span class="badge accent">\${esc(uiText('正在保存设置…', 'Saving settings…'))}</span>\`;
    }
    const errMsg = state.settingsError || state.reviewSeatError;
    if (errMsg) {
      return \`<span class="badge danger">\${esc(uiText('保存失败', 'Save Failed'))}</span><span class="small">\${esc(errMsg)}</span>\`;
    }
    if (summary.count > 0) {
      return \`<span class="badge warn">\${esc(uiText('有 ' + summary.count + ' 项未保存修改', summary.count + ' unsaved change(s)'))}</span><span class="muted small">\${esc(summary.labels.join(' · '))}</span>\`;
    }
    const okMsg = state.settingsNotice || state.reviewSeatNotice;
    if (okMsg) {
      return \`<span class="badge ok">\${esc(uiText('已保存', 'Saved'))}</span><span class="muted small">\${esc(okMsg)}</span>\`;
    }
    return \`<span class="badge">\${esc(uiText('所有更改已保存', 'All changes saved'))}</span><span class="muted small">\${esc(uiText('修改上方任意配置后，点击右侧按钮统一保存。', 'Edit any settings above, then click Save once.'))}</span>\`;
  }

  function renderUnifiedSaveBar(scope) {
    const summary = getDirtySettingsSummary(scope);
    const isDirty = summary.count > 0;
    const errMsg = state.settingsError || state.reviewSeatError;
    const saveLabel = state.settingsSaveBusy
      ? uiText('保存中…', 'Saving…')
      : (scope === 'machine' ? uiText('保存全局设置', 'Save Global Settings') : uiText('保存项目设置', 'Save Project Settings'));
    return \`
      <div class="unified-save-bar \${isDirty ? 'is-dirty' : ''} \${errMsg ? 'has-error' : ''}" id="unified-settings-save-bar" data-unified-save-scope="\${esc(scope)}">
        <div class="unified-save-meta" id="unified-save-meta">
          \${buildUnifiedSaveMetaHtml(summary)}
        </div>
        <div class="setting-actions">
          <button type="button" class="btn sm \${isDirty ? '' : 'hidden'}" id="btn-discard-unified-settings" data-discard-unified="\${esc(scope)}" \${state.settingsSaveBusy ? 'disabled' : ''}>\${esc(uiText('放弃修改', 'Discard Changes'))}</button>
          <button type="button" class="btn primary" id="btn-save-unified-settings" data-save-unified="\${esc(scope)}" \${(!isDirty || state.settingsSaveBusy) ? 'disabled' : ''}>\${esc(saveLabel)}</button>
        </div>
      </div>
    \`;
  }

  function syncUnifiedSaveBarDom() {
    const bar = document.getElementById('unified-settings-save-bar');
    if (!bar) return;
    const scope = bar.getAttribute('data-unified-save-scope');
    if (!scope) return;
    const summary = getDirtySettingsSummary(scope);
    const isDirty = summary.count > 0;
    const errMsg = state.settingsError || state.reviewSeatError;
    if (bar.classList && typeof bar.classList.toggle === 'function') {
      bar.classList.toggle('is-dirty', isDirty);
      bar.classList.toggle('has-error', Boolean(errMsg));
    }
    const metaEl = document.getElementById('unified-save-meta');
    if (metaEl) metaEl.innerHTML = buildUnifiedSaveMetaHtml(summary);
    const saveBtn = document.getElementById('btn-save-unified-settings');
    if (saveBtn) saveBtn.disabled = !isDirty || state.settingsSaveBusy;
    const discBtn = document.getElementById('btn-discard-unified-settings');
    if (discBtn) {
      if (discBtn.classList && typeof discBtn.classList.toggle === 'function') {
        discBtn.classList.toggle('hidden', !isDirty);
      }
      discBtn.disabled = state.settingsSaveBusy;
    }
  }

  async function saveUnifiedSettings(scope) {
    if (state.settingsSaveBusy) return;
    const sk = scope === 'machine' ? MACHINE_DRAFT_KEY : state.selectedProjectId;
    const cfg = scope === 'machine' ? state.machineSettings : state.settings;
    if (!sk || !cfg) return;
    if (scope === 'project' && !state.selectedProjectId) return;
    const summary = getDirtySettingsSummary(scope);
    if (summary.count === 0) return;

    state.settingsSaveBusy = true;
    state.settingsNotice = null;
    state.settingsError = null;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    render();

    try {
      for (const key of summary.paramKeys) {
        const editKey = sk + ':' + key;
        const rawVal = state.settingEdits[editKey];
        const value = parseSettingValue(key, rawVal);
        if (scope === 'machine') {
          await apiFetch('/api/v1/settings/defaults', {
            method: 'POST',
            body: JSON.stringify({ key, value }),
          });
          if (key === 'design_content_languages') {
            state.designLanguage = value === 'en+zh-CN' ? 'zh-CN' : 'en';
            state.designLanguageManualView = false;
          }
        } else {
          await apiFetch('/api/v1/projects/' + encodeURIComponent(state.selectedProjectId) + '/settings/override', {
            method: 'POST',
            body: JSON.stringify({ key, value }),
          });
        }
        delete state.settingEdits[editKey];
      }

      if (summary.roleDirty || summary.externalDirty) {
        const body = { scope };
        if (summary.roleDirty) {
          const matrix = state.roleSeatDrafts[sk] || normalizeRoleSeatMatrix(cfg && cfg.role_seats);
          const cleanSeats = {};
          for (const k of ['coordinator', 'implementation', 'repair', 'complex_repair', 'internal_review']) {
            const s = matrix.seats[k];
            cleanSeats[k] = {
              label: String(s.label || k).trim(),
              adapter_id: String(s.adapter_id || 'codex-cli').trim(),
              model_id: String(s.model_id || '').trim() ? String(s.model_id).trim() : null,
              reasoning_effort: s.reasoning_effort || null,
              enabled: true,
            };
          }
          body.role_seats = {
            primary_host: matrix.primary_host,
            seats: cleanSeats,
          };
        }
        if (summary.externalDirty) {
          const list = state.externalPoolDrafts[sk] || [];
          body.external_reviewer_pool = list.map((r, idx) => ({
            seat_id: String(r.seat_id || r.adapter_id || ('reviewer-' + (idx + 1))).trim(),
            adapter_id: String(r.adapter_id || '').trim(),
            label: String(r.label || '').trim(),
            model_id: String(r.model_id || '').trim() ? String(r.model_id).trim() : null,
            reasoning_effort: r.reasoning_effort || null,
            priority: Number.isFinite(Number(r.priority)) ? Math.floor(Number(r.priority)) : (idx + 1) * 10,
            enabled: Boolean(r.enabled),
            status: String(r.status || (r.enabled ? 'available' : 'disabled')),
            purposes: String(r.purposes || '').split(',').map(s => s.trim()).filter(Boolean),
            tags: Array.isArray(r.tags) ? r.tags.slice() : [],
          }));
          const pol = state.poolPolicyDrafts[sk] || normalizePoolPolicy(cfg && cfg.review_pool_policy);
          body.review_pool_policy = {
            strategy: pol.strategy === 'round_robin' ? 'round_robin' : 'priority',
            tags: (pol.tags || []).map((tg, idx) => ({
              tag_id: String(tg.tag_id || ('custom-tag-' + (idx + 1))).trim(),
              name: String(tg.name || '').trim(),
              priority: Number.isFinite(Number(tg.priority)) ? Math.floor(Number(tg.priority)) : (idx + 1) * 10,
              description: String(tg.description || '').trim(),
            })),
          };
        }
        const endpoint = scope === 'machine'
          ? '/api/v1/settings/review-seats'
          : '/api/v1/projects/' + encodeURIComponent(state.selectedProjectId) + '/settings/review-seats';
        await apiFetch(endpoint, {
          method: 'POST',
          body: JSON.stringify(body),
        });
        if (summary.roleDirty) {
          state.roleSeatDirty[sk] = false;
          state.internalSeatDirty[sk] = false;
        }
        if (summary.externalDirty) {
          state.externalPoolDirty[sk] = false;
          state.poolPolicyDirty[sk] = false;
        }
      }

      state.settingsNotice = scope === 'machine'
        ? uiText(
            '已保存 ' + summary.count + ' 项本机全局设置（' + summary.labels.join('、') + '）。',
            'Saved ' + summary.count + ' global setting change(s): ' + summary.labels.join(', ') + '.',
          )
        : uiText(
            '已保存 ' + summary.count + ' 项本项目设置（' + summary.labels.join('、') + '）。',
            'Saved ' + summary.count + ' project setting change(s): ' + summary.labels.join(', ') + '.',
          );
      if (scope === 'machine') await loadMachineSettings();
      else if (state.selectedProjectId) await loadProjectData(state.selectedProjectId);
    } catch (err) {
      state.settingsError = err instanceof Error ? err.message : String(err);
    } finally {
      state.settingsSaveBusy = false;
      render();
    }
  }

  function discardUnifiedSettings(scope) {
    const sk = scope === 'machine' ? MACHINE_DRAFT_KEY : state.selectedProjectId;
    const cfg = scope === 'machine' ? state.machineSettings : state.settings;
    if (!sk) return;
    const prefix = sk + ':';
    for (const k of Object.keys(state.settingEdits)) {
      if (k.startsWith(prefix)) delete state.settingEdits[k];
    }
    state.roleSeatDirty[sk] = false;
    state.internalSeatDirty[sk] = false;
    state.externalPoolDirty[sk] = false;
    state.poolPolicyDirty[sk] = false;
    if (cfg) {
      if (cfg.role_seats) state.roleSeatDrafts[sk] = normalizeRoleSeatMatrix(cfg.role_seats);
      if (cfg.internal_review_seat) state.internalSeatDrafts[sk] = normalizeInternalSeat(cfg.internal_review_seat);
      if (Array.isArray(cfg.external_reviewer_pool)) {
        state.externalPoolDrafts[sk] = scope === 'machine'
          ? cfg.external_reviewer_pool.map(normalizeExternalSeat)
          : mergeProjectExternalRoster(
              cfg.global_external_reviewer_pool || cfg.external_reviewer_pool,
              cfg.external_reviewer_pool,
              cfg.external_reviewer_pool_origin === 'project_override',
            );
      }
      if (cfg.review_pool_policy) state.poolPolicyDrafts[sk] = normalizePoolPolicy(cfg.review_pool_policy);
    }
    state.settingsNotice = null;
    state.settingsError = null;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    render();
  }

  async function resetSetting(key) {
    if (!state.selectedProjectId) return;
    state.settingsNotice = null;
    state.settingsError = null;
    try {
      await apiFetch('/api/v1/projects/' + encodeURIComponent(state.selectedProjectId) + '/settings/reset-override', {
        method: 'POST',
        body: JSON.stringify({ key }),
      });
      delete state.settingEdits[state.selectedProjectId + ':' + key];
      state.settingsNotice = uiText('已将「' + key + '」恢复为继承本机全局默认。', 'Reset "' + key + '" to inherit machine default.');
      await loadProjectData(state.selectedProjectId);
    } catch (err) {
      state.settingsError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  function applyHostPreset(hostId) {
    const sk = activeSettingsKey();
    const cfg = activeSettingsPayload();
    if (!sk || !cfg || !cfg.host_presets || !cfg.host_presets[hostId]) return;
    const preset = cfg.host_presets[hostId];
    state.roleSeatDrafts[sk] = normalizeRoleSeatMatrix(preset.role_seats);
    state.roleSeatDirty[sk] = true;
    state.internalSeatDrafts[sk] = normalizeInternalSeat(preset.role_seats.seats.internal_review);
    state.internalSeatDirty[sk] = true;
    state.reviewSeatError = null;
    state.reviewSeatNotice = isGlobalSettingsView()
      ? uiText(
          '已按默认宿主「' + (preset.label_zh || preset.label) + '」预填核心 5 席位（已建外审席位保持不变），请点击底部「保存全局设置」生效。',
          'Applied "' + preset.label + '" core 5-role preset (existing external reviewers kept intact). Click "Save Global Settings" at the bottom to persist.',
        )
      : uiText(
          '已按宿主「' + (preset.label_zh || preset.label) + '」预填本项目核心 5 席位，请点击底部「保存项目设置」生效。',
          'Applied "' + preset.label + '" core 5-role preset. Click "Save Project Settings" at the bottom to persist.',
        );
    render();
  }

  async function resetReviewSeat(target) {
    const pid = state.selectedProjectId;
    if (!pid) return;
    state.reviewSeatNotice = null;
    state.reviewSeatError = null;
    try {
      await apiFetch('/api/v1/projects/' + encodeURIComponent(pid) + '/settings/review-seats/reset', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      if (target === 'role_seats' || target === 'internal_review_seat' || target === 'all_seats') {
        state.roleSeatDirty[pid] = false;
        state.internalSeatDirty[pid] = false;
      }
      if (target === 'external_reviewer_pool' || target === 'all_seats') {
        state.externalPoolDirty[pid] = false;
        state.poolPolicyDirty[pid] = false;
      }
      if (target === 'all_seats') {
        state.projectSeatsExpanded[pid] = false;
      }
      state.reviewSeatNotice = uiText('已恢复继承本机全局默认席位配置。', 'Seat configuration reset to machine global defaults.');
      await loadProjectData(pid);
    } catch (err) {
      state.reviewSeatError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  function openAddExternalSeatModal() {
    const sk = activeSettingsKey();
    const existingList = (sk && Array.isArray(state.externalPoolDrafts[sk])) ? state.externalPoolDrafts[sk] : [];
    const existingAdapters = new Set(existingList.map(x => x && x.adapter_id).filter(Boolean));
    const preferredOrder = ['claude-cli-reviewer', 'codex-cli-reviewer', 'grok-cli-reviewer', 'opencode-cli-reviewer', 'agy-reviewer'];
    const suggestedPreset = preferredOrder.find(id => !existingAdapters.has(id)) || 'claude-cli-reviewer';
    const tpl = REVIEWER_PRESETS[suggestedPreset] || REVIEWER_PRESETS['claude-cli-reviewer'];
    const nextModel = defaultModelForAdapter(tpl.adapter_id) || tpl.model_id;
    const maxPrio = existingList.reduce((m, x) => Math.max(m, Number(x.priority) || 0), 0);
    state.addSeatDraft = {
      preset: suggestedPreset,
      seat_id: '',
      adapter_id: tpl.adapter_id,
      label: '',
      model_id: nextModel,
      model_custom: false,
      reasoning_effort: clampEffortFor(tpl.adapter_id, nextModel, tpl.reasoning_effort || 'medium'),
      priority: String(Math.min(999, maxPrio + 10)),
      purposes: tpl.purposes || 'card_review, plan_review',
      tags: [],
    };
    state.reviewSeatError = null;
    state.addSeatModalOpen = true;
    render();
    const sel = document.getElementById('add-ext-preset');
    if (sel && typeof sel.focus === 'function') sel.focus();
  }

  function closeAddExternalSeatModal() {
    if (!state.addSeatModalOpen) return;
    state.addSeatModalOpen = false;
    state.reviewSeatError = null;
    render();
  }

  function addExternalSeatToDraft() {
    const sk = activeSettingsKey();
    if (!sk) return;
    const d = state.addSeatDraft;
    const adapterId = String(d.adapter_id || '').trim();
    if (!adapterId) {
      state.reviewSeatError = uiText('请选择或填写有效的 CLI 适配器 ID（仅限小写字母、数字、点、横杠或下划线）。', 'Please select or enter a valid CLI adapter ID.');
      render();
      return;
    }
    const modelId = String(d.model_id || '').trim();
    const am = findAdapterMeta(adapterId);
    const autoName = (am ? (isZh() ? am.label_zh : am.label) : adapterId) + (modelId ? ' · ' + modelId : '');
    const label = String(d.label || '').trim() || autoName;
    const list = (state.externalPoolDrafts[sk] || []).slice();
    let seatId = String(d.seat_id || '').trim() || adapterId;
    let suffix = 2;
    while (list.some(x => x.seat_id === seatId)) {
      seatId = adapterId + '-' + suffix;
      suffix += 1;
    }
    const maxPrio = list.reduce((m, x) => Math.max(m, Number(x.priority) || 0), 0);
    list.push({
      seat_id: seatId,
      adapter_id: adapterId,
      label,
      model_id: modelId,
      model_custom: Boolean(d.model_custom),
      reasoning_effort: d.reasoning_effort || '',
      priority: Number.isFinite(Number(d.priority)) && Number(d.priority) >= 1 ? Math.floor(Number(d.priority)) : Math.min(999, maxPrio + 10),
      enabled: true,
      status: 'available',
      purposes: String(d.purposes || 'card_review, plan_review'),
      tags: Array.isArray(d.tags) ? d.tags.slice() : [],
    });
    state.externalPoolDrafts[sk] = list;
    state.externalPoolDirty[sk] = true;
    state.reviewSeatError = null;
    state.addSeatModalOpen = false;
    state.addSeatDraft = Object.assign({}, d, { seat_id: '', label: '', priority: String(Math.min(999, maxPrio + 20)), tags: [] });
    render();
  }

  async function probeLocalAdapters(adapterSpec) {
    if (state.adapterProbeBusy) return;
    const ids = typeof adapterSpec === 'string' && adapterSpec.trim()
      ? adapterSpec.split(',').map(s => s.trim()).filter(Boolean)
      : [];
    state.adapterProbeBusy = true;
    state.adapterProbeTarget = ids.length ? adapterSpec : '__all__';
    state.adapterProbeNotice = null;
    state.adapterProbeError = null;
    render();
    try {
      let reports = [];
      let nextCatalog = null;
      if (ids.length === 0) {
        const res = await apiFetch('/api/v1/settings/probe-adapters', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        reports = Array.isArray(res && res.capability_reports) ? res.capability_reports : [];
        if (Array.isArray(res && res.adapter_catalog)) nextCatalog = res.adapter_catalog;
      } else {
        for (const aid of ids) {
          const res = await apiFetch('/api/v1/settings/probe-adapters', {
            method: 'POST',
            body: JSON.stringify({ adapter_id: aid }),
          });
          reports = Array.isArray(res && res.capability_reports) ? res.capability_reports : reports;
          if (Array.isArray(res && res.adapter_catalog)) nextCatalog = res.adapter_catalog;
        }
      }
      if (state.machineSettings) {
        state.machineSettings = Object.assign(
          {},
          state.machineSettings,
          { capability_reports: reports },
          nextCatalog ? { adapter_catalog: nextCatalog } : {},
        );
      }
      if (state.settings) {
        state.settings = Object.assign(
          {},
          state.settings,
          { capability_reports: reports },
          nextCatalog ? { adapter_catalog: nextCatalog } : {},
        );
      }
      if (nextCatalog && state.addSeatDraft && state.addSeatDraft.adapter_id && !state.addSeatDraft.model_custom) {
        const curAid = state.addSeatDraft.adapter_id;
        const curMid = state.addSeatDraft.model_id;
        if (!curMid || !isKnownModelForAdapter(curAid, curMid)) {
          const syncedModel = defaultModelForAdapter(curAid) || curMid;
          state.addSeatDraft = Object.assign({}, state.addSeatDraft, {
            model_id: syncedModel,
            reasoning_effort: clampEffortFor(curAid, syncedModel, state.addSeatDraft.reasoning_effort),
          });
        }
      }
      const syncedFamilies = new Map();
      if (Array.isArray(nextCatalog)) {
        for (const entry of nextCatalog) {
          if (entry && entry.discovery && entry.family && !syncedFamilies.has(entry.family)) {
            syncedFamilies.set(entry.family, Array.isArray(entry.models) ? entry.models.length : 0);
          }
        }
      }
      const syncedModelTotal = [...syncedFamilies.values()].reduce((sum, n) => sum + n, 0);
      const syncSuffixZh = syncedModelTotal > 0
        ? '，并已自动带出 ' + syncedFamilies.size + ' 类 CLI 共 ' + syncedModelTotal + ' 个可用模型与思考等级（后续新增/编辑席位自动同步）。'
        : '。';
      const syncSuffixEn = syncedModelTotal > 0
        ? ' and synced ' + syncedModelTotal + ' live model(s) across ' + syncedFamilies.size + ' CLI family(ies) for seat selection.'
        : '.';
      state.adapterProbeNotice = ids.length
        ? uiText('已完成「' + ids.join(' / ') + '」本机 CLI 零额度探测' + syncSuffixZh, 'Probed local CLI "' + ids.join(', ') + '" (0 model calls)' + syncSuffixEn)
        : uiText('已完成全部 ' + reports.length + ' 项本机 CLI 零额度环境检测' + syncSuffixZh, 'Probed ' + reports.length + ' local CLI adapter(s) with 0 model calls' + syncSuffixEn);
    } catch (err) {
      state.adapterProbeError = err instanceof Error ? err.message : String(err);
    } finally {
      state.adapterProbeBusy = false;
      state.adapterProbeTarget = null;
      render();
    }
  }

  async function runCliVersionDiagnostic(installationRef) {
    state.cliDiagBusy[installationRef] = true;
    render();
    try {
      const receipt = await apiFetch('/api/v1/settings/cli-diagnostic', {
        method: 'POST',
        body: JSON.stringify({ action: 'version', installation_ref: installationRef, timeout_ms: 2500 }),
      });
      state.cliDiagnostics[installationRef] = receipt;
    } catch (err) {
      state.cliDiagnostics[installationRef] = { status: 'failed', stderr: err instanceof Error ? err.message : String(err) };
    } finally {
      state.cliDiagBusy[installationRef] = false;
      render();
    }
  }

  async function registerProjectFromHome() {
    const pathVal = String(state.addProjectPath || '').trim();
    const nameVal = String(state.addProjectName || '').trim();
    if (!pathVal) {
      state.homeError = uiText('请填写本地项目的绝对目录路径（例如 /path/to/your/project）。', 'Please enter an absolute local project directory path (e.g. /path/to/your/project).');
      render();
      return;
    }
    state.addProjectBusy = true;
    state.homeError = null;
    state.homeNotice = null;
    render();
    try {
      const res = await apiFetch('/api/v1/projects/register', {
        method: 'POST',
        body: JSON.stringify({
          workspace_path: pathVal,
          ...(nameVal ? { display_name: nameVal } : {}),
        }),
      });
      state.showAddProject = false;
      state.addProjectPath = '';
      state.addProjectName = '';
      state.homeNotice = uiText(
        '已接入项目「' + (res.title || pathVal) + '」。默认自动继承本机全局设置；如暂不手动配置，可直接与宿主聊天生成本项目推荐配置。',
        'Added project "' + (res.title || pathVal) + '". It inherits Global Settings automatically; without manual overrides, host chat can also propose an initial default config.',
      );
      await loadBootstrap();
    } catch (err) {
      state.homeError = err instanceof Error ? err.message : String(err);
    } finally {
      state.addProjectBusy = false;
      render();
    }
  }

  async function reorderProjects(nextIds) {
    const byId = {};
    for (const p of state.projects) byId[p.project_id] = p;
    const reordered = [];
    for (const id of nextIds) {
      if (byId[id]) { reordered.push(byId[id]); delete byId[id]; }
    }
    for (const rest of Object.values(byId)) reordered.push(rest);
    state.projects = reordered;
    state.homeError = null;
    render();
    try {
      await apiFetch('/api/v1/projects/order', {
        method: 'POST',
        body: JSON.stringify({ project_ids: reordered.map(p => p.project_id) }),
      });
      await loadBootstrap();
    } catch (err) {
      state.homeError = err instanceof Error ? err.message : String(err);
      await loadBootstrap().catch(() => {});
    }
  }

  function moveProjectByOffset(projectId, delta) {
    const ids = state.projects.map(p => p.project_id);
    const idx = ids.indexOf(projectId);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= ids.length) return;
    const tmp = ids[target];
    ids[target] = ids[idx];
    ids[idx] = tmp;
    reorderProjects(ids).catch(() => {});
  }

  function moveProjectBefore(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const ids = state.projects.map(p => p.project_id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx < 0 || toIdx < 0) return;
    ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, sourceId);
    reorderProjects(ids).catch(() => {});
  }

  async function removeProjectFromHome(projectId) {
    state.homeError = null;
    state.homeNotice = null;
    try {
      await apiFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/remove', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      state.confirmRemoveProjectId = null;
      state.homeNotice = uiText(
        '已从列表移除该项目（仅解除控制台托管，本地目录与代码文件未被删除，可随时重新添加）。',
        'Removed project from launcher list (local directory and files were NOT deleted; you can re-add it anytime).',
      );
      await loadBootstrap();
    } catch (err) {
      state.confirmRemoveProjectId = null;
      state.homeError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  async function decideConfigProposal(proposalId, decision) {
    if (!state.selectedProjectId || !proposalId) return;
    const pid = state.selectedProjectId;
    state.proposalBusy = true;
    state.settingsError = null;
    state.settingsNotice = null;
    render();
    try {
      await apiFetch('/api/v1/projects/' + encodeURIComponent(pid) + '/settings/config-proposal/decide', {
        method: 'POST',
        body: JSON.stringify({ proposal_id: proposalId, decision }),
      });
      if (decision === 'adopt') {
        state.roleSeatDirty[pid] = false;
        state.internalSeatDirty[pid] = false;
        state.externalPoolDirty[pid] = false;
        state.poolPolicyDirty[pid] = false;
        state.settingsNotice = uiText(
          '已采纳宿主推荐配置，并已作为本项目覆盖项持久生效。',
          'Adopted host-proposed project defaults as project overrides.',
        );
      } else {
        state.settingsNotice = uiText(
          '已忽略该推荐配置草案，项目继续继承本机全局设置。',
          'Dismissed host config proposal; project continues inheriting Global Settings.',
        );
      }
      await loadProjectData(pid);
      await loadBootstrap();
    } catch (err) {
      state.settingsError = err instanceof Error ? err.message : String(err);
    } finally {
      state.proposalBusy = false;
      render();
    }
  }

  function renderPendingConfigProposalBanner(st) {
    const prop = st && st.pending_config_proposal;
    if (!prop || prop.status !== 'pending') return '';
    const ov = prop.proposed_overrides || {};
    const chips = [];
    if (ov.writing_attempts_per_project !== undefined) {
      chips.push(uiText('每项目并行写入数：' + ov.writing_attempts_per_project, 'Writing Attempts: ' + ov.writing_attempts_per_project));
    }
    if (ov.review_default !== undefined) {
      chips.push(uiText('外审默认策略：' + formatSettingDefaultValue('review_default', ov.review_default), 'Review Policy: ' + formatSettingDefaultValue('review_default', ov.review_default)));
    }
    if (ov.role_seats && ov.role_seats.primary_host) {
      chips.push(uiText('默认宿主模板：' + ov.role_seats.primary_host, 'Primary Host: ' + ov.role_seats.primary_host));
    }
    if (Array.isArray(ov.external_reviewer_pool)) {
      const enabledNames = ov.external_reviewer_pool.filter(s => s && s.enabled).map(s => s.label || s.seat_id);
      chips.push(enabledNames.length > 0
        ? uiText('启用外审席位：' + enabledNames.join('、'), 'External Reviewers: ' + enabledNames.join(', '))
        : uiText('外审席位：无外审（默认关闭）', 'External Reviewers: None (disabled)'));
    }
    return \`
      <section class="proposal-banner" id="pending-config-proposal-banner" data-proposal-id="\${esc(prop.proposal_id)}">
        <div class="row-between">
          <div>
            <div class="controls">
              <span class="badge accent">\${esc(uiText('宿主推荐配置草案（待您确认）', 'Host-Proposed Default Config (Pending Review)'))}</span>
              <span class="muted small">\${esc(uiText('来源：', 'Source: '))}<code>\${esc(prop.source_host || 'host-chat')}</code></span>
            </div>
            <div class="small mt-8">\${esc(prop.rationale || uiText('宿主根据本项目的初始对话为您生成了默认覆盖建议，不会自动生效。', 'Generated from host chat for this unconfigured project; not applied until you adopt it.'))}</div>
          </div>
          <div class="controls">
            <button type="button" class="btn sm primary" data-decide-config-proposal="adopt" data-proposal-id="\${esc(prop.proposal_id)}" \${state.proposalBusy ? 'disabled' : ''}>\${esc(uiText('一键采纳推荐配置', 'Adopt Proposal'))}</button>
            <button type="button" class="btn sm" data-decide-config-proposal="dismiss" data-proposal-id="\${esc(prop.proposal_id)}" \${state.proposalBusy ? 'disabled' : ''}>\${esc(uiText('忽略（继续继承全局）', 'Dismiss'))}</button>
          </div>
        </div>
        \${chips.length > 0 ? \`<div class="proposal-kv-list">\${chips.map(c => \`<span class="proposal-kv-chip">\${esc(c)}</span>\`).join('')}</div>\` : ''}
        <div class="muted small">\${esc(uiText('说明：仅未做手动基础设置的项目可接收宿主草案；采纳后仅写入本项目覆盖项，绝不改动本机全局设置。', 'Note: Only unconfigured projects accept host proposals; adopting saves project overrides without modifying Global Settings.'))}</div>
      </section>
    \`;
  }

  function renderPairingGate() {
    const submitLabel = state.pairError ? t('ui.pair.retry') : t('ui.pair.submit');
    return \`
      <section class="card">
        <h2>\${esc(t('ui.pair.title'))}</h2>
        <p class="muted">\${esc(t('ui.pair.prompt'))}</p>
        \${state.pairNotice ? \`<div class="notice-box">\${esc(state.pairNotice)}</div>\` : ''}
        \${state.pairError ? \`<div class="error-box">\${esc(state.pairError)}</div>\` : ''}
        <input id="pair-code-input" class="pair-input" type="password" placeholder="\${esc(t('ui.pair.placeholder'))}" autocomplete="off" value="\${esc(state.pairCodeDraft || '')}" />
        <div class="mt-12">
          <button id="btn-pair-submit" class="btn primary">\${esc(submitLabel)}</button>
        </div>
        <div class="muted small mt-12">
          \${esc(uiText(
            '推荐免粘贴方式：直接打开「Milestone Flow.app」（聚焦搜索 / Dock）或在终端执行 milestone-flow-service open，将自动拉起浏览器并保持 14 天持久化登录（重启服务免重登）。手动配对码 10 分钟内有效。',
            'Zero-paste tip: open Milestone Flow.app (Spotlight / Dock) or run milestone-flow-service open to launch and sign in automatically with a 14-day persistent HttpOnly session. Manual pairing codes remain valid for 10 minutes.',
          ))}
        </div>
      </section>
    \`;
  }

  function renderTopbar() {
    const inGlobalSettings = state.paired && state.activeTab === 'global_settings';
    const inProject = state.paired && Boolean(state.selectedProjectId) && state.activeTab !== 'home' && state.activeTab !== 'global_settings';
    const currentProj = inProject ? state.projects.find(p => p.project_id === state.selectedProjectId) : null;
    const returnProj = inGlobalSettings && state.returnProjectId
      ? state.projects.find(p => p.project_id === state.returnProjectId)
      : null;
    const pendingCount = state.overview
      ? (state.overview.pending_decisions || []).length
      : (currentProj ? (Number(currentProj.pending_decisions_count) || 0) : 0);

    const leftHtml = inProject
      ? \`
        <div class="topbar-left">
          <button id="btn-back-home" class="back-btn" title="\${esc(t('ui.nav.home'))}">← \${esc(t('ui.nav.home'))}</button>
          <select id="topbar-project-select" class="project-select" aria-label="\${esc(t('ui.home.projects_heading'))}">
            \${state.projects.map(p => \`<option value="\${esc(p.project_id)}" \${state.selectedProjectId === p.project_id ? 'selected' : ''}>\${esc(displayProjectName(p))}</option>\`).join('')}
          </select>
        </div>
      \`
      : inGlobalSettings
        ? \`
          <div class="topbar-left">
            <button id="btn-back-home" class="back-btn" title="\${esc(t('ui.nav.home'))}">← \${esc(t('ui.nav.home'))}</button>
            \${returnProj ? \`<button id="btn-return-project" class="back-btn">← \${esc(uiText('返回项目：', 'Back to '))}\${esc(displayProjectName(returnProj))}</button>\` : ''}
            <span class="badge accent">\${esc(uiText('本机全局设置', 'Global Machine Settings'))}</span>
          </div>
        \`
        : \`
          <div class="brand">
            <h1>\${esc(t('ui.brand'))}\${publicCfg.app_version ? \` <span class="badge small" data-mf-version="1">v\${esc(publicCfg.app_version)}\${publicCfg.install_channel && publicCfg.install_channel !== 'source' ? ' · ' + esc(publicCfg.install_channel) : ''}</span>\` : ''}</h1>
            <span>\${esc(t('ui.tagline'))}</span>
          </div>
        \`;

    const navHtml = inProject
      ? \`
        <nav class="tabs" aria-label="Project Workspace">
          <button data-tab="progress" class="\${state.activeTab === 'progress' ? 'active' : ''}">\${esc(t('ui.nav.progress'))}\${pendingCount > 0 ? \`<span class="tab-dot">\${pendingCount}</span>\` : ''}</button>
          <button data-tab="plan" class="\${state.activeTab === 'plan' ? 'active' : ''}">\${esc(t('ui.nav.plan'))}</button>
          <button data-tab="settings" class="\${state.activeTab === 'settings' ? 'active' : ''}">\${esc(t('ui.nav.settings'))}</button>
        </nav>
      \`
      : '';

    return \`
      <header class="topbar">
        <div class="topbar-inner">
          \${leftHtml}
          \${navHtml}
          <div class="controls">
            \${state.paired && !inGlobalSettings ? \`<button id="btn-open-global-settings" class="btn sm" data-open-global-settings="1">⚙ \${esc(uiText('全局设置', 'Global Settings'))}</button>\` : ''}
            \${state.paired ? \`<button id="btn-refresh-now" class="btn sm">\${esc(uiText('刷新', 'Refresh'))}</button>\` : ''}
            \${state.paired ? \`<button id="btn-logout-current" class="btn sm" \${state.logoutBusy ? 'disabled' : ''}>\${esc(uiText('退出', 'Sign Out'))}</button>\` : ''}
            <div class="lang-toggle" role="group" aria-label="\${esc(uiText('外观主题切换', 'Appearance theme'))}" title="\${esc(uiText('切换页面主题（跟随系统 / 亮色 / 暗色）', 'Switch UI theme (System / Light / Dark)'))}">
              <button type="button" data-theme-choice="system" class="\${state.uiTheme === 'system' ? 'active' : ''}">\${esc(uiText('自动', 'Auto'))}</button>
              <button type="button" data-theme-choice="light" class="\${state.uiTheme === 'light' ? 'active' : ''}">\${esc(uiText('亮色', 'Light'))}</button>
              <button type="button" data-theme-choice="dark" class="\${state.uiTheme === 'dark' ? 'active' : ''}">\${esc(uiText('暗色', 'Dark'))}</button>
            </div>
            <div class="lang-toggle" title="\${esc(t('ui.locale.switch_note'))}">
              <button data-locale="zh-CN" class="\${state.uiLocale === 'zh-CN' ? 'active' : ''}">简体中文</button>
              <button data-locale="en" class="\${state.uiLocale === 'en' ? 'active' : ''}">English</button>
            </div>
          </div>
        </div>
      </header>
    \`;
  }

  function renderHome() {
    const totalPending = state.projects.reduce((acc, p) => acc + (Number(p.pending_decisions_count) || 0), 0);
    const totalRunning = state.projects.reduce((acc, p) => acc + (Number(p.runtime_telemetry && p.runtime_telemetry.running_tasks) || 0), 0);

    const addPanelHtml = state.showAddProject
      ? \`
        <section class="add-project-panel" id="add-project-panel">
          <div class="row-between">
            <div>
              <h3>\${esc(uiText('添加本地项目到工作台', 'Add Local Project Directory'))}</h3>
              <p class="muted small">\${esc(uiText('新项目须在此页面绑定已有本地目录（宿主聊天不可直接建项）；接入后自动继承本机全局设置，若不做手动覆盖，也可在宿主聊天中为本项目生成默认配置草案。', 'Bind an existing local project directory here (host chat cannot register projects directly). New projects automatically inherit Global Settings, and host chat may propose initial defaults while unconfigured.'))}</p>
            </div>
          </div>
          <div class="add-project-grid">
            <div class="field-stack">
              <label for="add-project-path">\${esc(uiText('本地项目绝对路径 *', 'Local Directory Path *'))}</label>
              <input id="add-project-path" class="field-input" type="text" value="\${esc(state.addProjectPath)}" placeholder="/path/to/your/project" />
            </div>
            <div class="field-stack">
              <label for="add-project-name">\${esc(uiText('显示名称（可选，默认取目录名）', 'Display Name (optional)'))}</label>
              <input id="add-project-name" class="field-input" type="text" value="\${esc(state.addProjectName)}" placeholder="\${esc(uiText('留空则使用文件夹名', 'Defaults to folder name'))}" />
            </div>
          </div>
          <div class="controls mt-12">
            <button type="button" id="btn-confirm-add-project" class="btn primary" \${state.addProjectBusy ? 'disabled' : ''}>\${esc(state.addProjectBusy ? uiText('正在接入…', 'Adding…') : uiText('确认添加', 'Add Project'))}</button>
            <button type="button" id="btn-cancel-add-project" class="btn" \${state.addProjectBusy ? 'disabled' : ''}>\${esc(uiText('取消', 'Cancel'))}</button>
          </div>
        </section>
      \`
      : '';

    const cards = state.projects.length === 0
      ? \`
        <div class="card">
          <div class="row-between">
            <p class="muted">\${esc(t('ui.home.empty'))}</p>
            <button type="button" class="btn primary" data-open-add-project="1">+ \${esc(uiText('添加项目', 'Add Project'))}</button>
          </div>
        </div>
      \`
      : \`<div class="launcher-list">\${state.projects.map((p, idx) => {
          const name = displayProjectName(p);
          const initial = (name[0] || 'P').toUpperCase();
          const rt = p.runtime_telemetry || {};
          const runningTasks = Number(rt.running_tasks) || 0;
          const writeLimit = Number(rt.writing_attempts_limit) || 1;
          const completedTasks = Number(rt.completed_tasks) || 0;
          const totalTasks = Number(rt.total_tasks) || 0;
          const budgetUsed = Number(rt.budget_used) || 0;
          const budgetLimit = rt.budget_limit;
          const isConfirmingRemove = state.confirmRemoveProjectId === p.project_id;
          return \`
            <div class="launcher-card" draggable="true" data-drag-project="\${esc(p.project_id)}" data-open-project="\${esc(p.project_id)}">
              <div class="row-between">
                <div class="launcher-title-row">
                  <span class="drag-handle" title="\${esc(uiText('拖拽调整显示顺序', 'Drag to reorder'))}">⋮⋮</span>
                  <div class="launcher-avatar">\${esc(initial)}</div>
                  <div>
                    <div class="launcher-name">\${esc(name)}</div>
                    <div class="launcher-path">\${esc(p.workspace_path || p.project_id)}</div>
                  </div>
                </div>
                <div class="controls">
                  \${p.has_pending_config_proposal ? \`<button type="button" class="btn sm" data-open-project-settings="\${esc(p.project_id)}">\${esc(uiText('有宿主推荐配置', 'Config Proposal'))}</button>\` : ''}
                  \${p.pending_decisions_count > 0 ? \`<span class="badge warn">\${esc(t('ui.decisions.heading'))}: \${p.pending_decisions_count}</span>\` : ''}
                  \${p.host_issues_count > 0 ? \`<span class="badge danger">\${esc(t('ui.host.heading'))}: \${p.host_issues_count}</span>\` : ''}
                  <span class="badge \${statusBadgeClass(p.run_intent)}">\${esc(statusLabel(p.run_intent))}</span>
                  \${state.projects.length > 1 ? \`<button type="button" class="btn sm" data-move-proj-up="\${esc(p.project_id)}" title="\${esc(uiText('上移', 'Move Up'))}" \${idx === 0 ? 'disabled' : ''}>↑</button><button type="button" class="btn sm" data-move-proj-down="\${esc(p.project_id)}" title="\${esc(uiText('下移', 'Move Down'))}" \${idx === state.projects.length - 1 ? 'disabled' : ''}>↓</button>\` : ''}
                  <button type="button" class="btn sm danger-soft" data-remove-project="\${esc(p.project_id)}">\${esc(uiText('移除', 'Remove'))}</button>
                  <button type="button" class="btn primary" data-open-project="\${esc(p.project_id)}">\${esc(t('ui.home.open_project'))} →</button>
                </div>
              </div>
              \${isConfirmingRemove ? \`
                <div class="remove-confirm-bar" data-stop-prop="1">
                  <span>\${esc(uiText('确认从列表移除「' + name + '」？仅解除控制台托管，绝不删除或改动本地目录文件。', 'Remove "' + name + '" from list? Local directory and files will NOT be deleted.'))}</span>
                  <div class="controls">
                    <button type="button" class="btn sm danger" data-confirm-remove-project="\${esc(p.project_id)}">\${esc(uiText('确认移除', 'Confirm Remove'))}</button>
                    <button type="button" class="btn sm" data-cancel-remove-project="1">\${esc(uiText('取消', 'Cancel'))}</button>
                  </div>
                </div>
              \` : ''}
              <div>
                <div class="row-between muted small">
                  <span>\${esc(t('ui.progress.level_milestone'))}: \${esc(p.progress_label)}\${totalTasks > 0 ? ' · ' + esc(uiText('任务卡 ' + completedTasks + '/' + totalTasks, 'Cards ' + completedTasks + '/' + totalTasks)) : ''}</span>
                  <span>\${esc(uiText('运行中 ' + runningTasks + '/' + writeLimit + ' · 额度 ' + budgetUsed + (budgetLimit ? '/' + budgetLimit : ''), 'Running ' + runningTasks + '/' + writeLimit + ' · Budget ' + budgetUsed + (budgetLimit ? '/' + budgetLimit : '')))}</span>
                </div>
                <progress class="mf-bar \${p.progress_percent >= 100 ? 'ok' : ''}" value="\${p.progress_percent}" max="100"></progress>
              </div>
            </div>
          \`;
        }).join('')}</div>\${state.projects.length > 1 ? \`<p class="muted small mt-12">\${esc(uiText('提示：按住项目卡片可拖拽调整显示顺序（或点击 ↑ / ↓ 微调）；点击「移除」仅从列表解绑，绝不删除本地文件。', 'Tip: Drag project cards (or use ↑ / ↓) to reorder; removing only unlists a project and never deletes local files.'))}</p>\` : ''}\`;

    return \`
      <section class="launcher-hero">
        <div class="row-between">
          <div>
            <h2>\${esc(uiText('选择一个项目进入工作台', 'Select a Project Workspace'))}</h2>
            <p class="muted">\${esc(t('ui.home.intro_title'))} — \${esc(uiText('在此添加、排序或安全移除项目；全局参数与默认模板可在顶栏右上角「全局设置」统一维护。', 'Add, reorder, or safely remove projects here; manage machine-wide defaults in Global Settings at the top right.'))}</p>
          </div>
          <div class="controls">
            <span class="badge accent">\${esc(uiText('项目数: ' + state.projects.length, 'Projects: ' + state.projects.length))}</span>
            <span class="badge \${totalRunning > 0 ? 'ok' : ''}">\${esc(uiText('运行中任务: ' + totalRunning, 'Running: ' + totalRunning))}</span>
            \${totalPending > 0 ? \`<span class="badge warn">\${esc(uiText('待您决定: ' + totalPending, 'Pending Decisions: ' + totalPending))}</span>\` : ''}
            <button type="button" id="btn-toggle-add-project" class="btn primary">+ \${esc(uiText('添加项目', 'Add Project'))}</button>
          </div>
        </div>
      </section>
      \${state.homeNotice ? \`<div class="notice-box">\${esc(state.homeNotice)}</div>\` : ''}
      \${state.homeError ? \`<div class="error-box">\${esc(state.homeError)}</div>\` : ''}
      \${addPanelHtml}
      <section>
        \${cards}
      </section>
    \`;
  }

  function renderEmbeddedCloseout() {
    const c = state.closeout;
    if (!c) {
      return \`
        <section class="card closeout-section">
          <h2>\${esc(t('ui.closeout.heading'))}</h2>
          <p class="muted">\${esc(t('ui.closeout.none'))}</p>
        </section>
      \`;
    }
    const s = c.scores;
    const nextStepView = localizeNextStepProposal(c.next_step_proposal);
    return \`
      <section class="card closeout-section">
        <div class="row-between">
          <h2>\${esc(t('ui.closeout.heading'))} (\${esc(c.milestone_id)})</h2>
          <span class="badge \${statusBadgeClass(s.human_acceptance_outcome)}">\${esc(t('ui.closeout.human'))}：\${esc(humanOutcomeLabel(s.human_acceptance_outcome))}</span>
        </div>
        <div class="grid-3">
          <div class="stat-box"><span class="muted small">\${esc(t('ui.closeout.technical'))}</span><strong>\${esc(statusLabel(s.technical_outcome))}</strong></div>
          <div class="stat-box"><span class="muted small">\${esc(t('ui.closeout.business'))}</span><strong>\${esc(s.business_outcome === 'insufficient_evidence' ? t('ui.review.insufficient_evidence') : statusLabel(s.business_outcome))}</strong></div>
          <div class="stat-box"><span class="muted small">\${esc(t('ui.closeout.human'))}</span><strong>\${esc(humanOutcomeLabel(s.human_acceptance_outcome))}</strong></div>
        </div>
        <div class="grid-2 mt-12">
          <div class="stat-box">
            <span class="muted small">\${esc(t('ui.closeout.execution_score'))}</span>
            <strong>\${s.execution_score === null ? esc(t('ui.closeout.unscored')) : s.execution_score}</strong>
            <span class="muted small">\${esc(t('ui.closeout.design_zero_deduction'))}</span>
          </div>
          <div class="stat-box">
            <span class="muted small">\${esc(t('ui.closeout.design_score'))}</span>
            <strong>\${s.design_score === null ? esc(t('ui.closeout.unscored')) : s.design_score}</strong>
            <span class="muted small">\${esc(uiText(
              '设计缺陷 ' + s.design_fault_count + ' · 执行缺陷 ' + s.execution_fault_count + ' · 历史失败运行 ' + s.historical_failed_runs,
              'Design faults ' + s.design_fault_count + ' · Exec faults ' + s.execution_fault_count + ' · Prior failed runs ' + s.historical_failed_runs,
            ))}</span>
          </div>
        </div>
        <div class="stat-box mt-12">
          <span class="muted small">\${esc(t('ui.closeout.next_step'))}</span>
          <div><strong>\${esc(nextStepView.title)}</strong> — \${esc(nextStepView.rationale)}</div>
          <span class="muted small">\${esc(t('ui.closeout.never_auto'))}</span>
        </div>
      </section>
    \`;
  }

  function renderProgress() {
    const ov = state.overview;
    if (!ov) {
      if (state.projectLoadError) {
        return renderLoadErrorCard(uiText('无法加载项目进度', 'Failed to Load Project Progress'), state.projectLoadError, 'btn-retry-project-data');
      }
      return \`<div class="card"><p class="muted">\${esc(t('ui.loading'))}</p></div>\`;
    }
    const prefix = ov.project_id + ':';
    const hasDrafts = Object.keys(state.drafts).some(k => k.startsWith(prefix) && state.drafts[k] && state.drafts[k].choice);
    const rt = ov.runtime_telemetry || {
      running_tasks: 0, ready_tasks: 0, blocked_tasks: 0, completed_tasks: 0, total_tasks: 0,
      writing_attempts_limit: 1, total_active_operations_limit: 4,
      budget_settled: 0, budget_held: 0, budget_used: 0, budget_limit: null,
      worker_adapter_id: null, internal_reviewer_adapter_id: null, account_group_id: null,
      seats: { internal_review_enabled: true, external_reviewers_total: 0, external_reviewers_enabled: 0, active_worker_sessions: 0, closed_worker_sessions: 0, adapters_ready: 0, adapters_total: 0 },
    };
    const seats = rt.seats || {};
    const listedProj = state.projects.find(p => p.project_id === ov.project_id);
    const projDisplayName = displayProjectName(listedProj ? Object.assign({}, ov, { display_name: listedProj.display_name }) : ov);

    const kpiHtml = \`
      <section class="kpi-grid">
        <div class="kpi-card">
          <span class="kpi-label">\${esc(uiText('运行中任务 / 并行上限', 'Running Tasks / Concurrency Cap'))}</span>
          <div class="kpi-value">\${rt.running_tasks} / \${rt.writing_attempts_limit}</div>
          <span class="kpi-sub">\${esc(uiText(
            '已完成 ' + rt.completed_tasks + '/' + rt.total_tasks + ' · 就绪 ' + rt.ready_tasks + ' · 阻断 ' + rt.blocked_tasks + ' · 全局上限 ' + rt.total_active_operations_limit,
            'Completed ' + rt.completed_tasks + '/' + rt.total_tasks + ' · Ready ' + rt.ready_tasks + ' · Blocked ' + rt.blocked_tasks + ' · Global cap ' + rt.total_active_operations_limit,
          ))}</span>
        </div>
        <div class="kpi-card">
          <div class="row-between">
            <span class="kpi-label">\${esc(uiText('活跃席位与复核配置', 'Active Seats & Review Pool'))}</span>
            <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('席位池设置 →', 'Pool Settings →'))}</button>
          </div>
          <div class="kpi-value">\${Number(seats.active_worker_sessions) || 0} \${esc(uiText('活跃', 'active'))}</div>
          <span class="kpi-sub">\${esc(uiText(
            '执行器 ' + (rt.worker_adapter_id || '—') + ' · 外审池 ' + (seats.external_reviewers_enabled || 0) + '/' + (seats.external_reviewers_total || 0) + ' · 本机适配器 ' + (seats.adapters_ready || 0) + '/' + (seats.adapters_total || 0),
            'Worker ' + (rt.worker_adapter_id || '—') + ' · Ext reviewers ' + (seats.external_reviewers_enabled || 0) + '/' + (seats.external_reviewers_total || 0) + ' · Adapters ' + (seats.adapters_ready || 0) + '/' + (seats.adapters_total || 0),
          ))}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">\${esc(uiText('本次运行额度消耗', 'Run Budget Usage'))}</span>
          <div class="kpi-value">\${rt.budget_used}\${rt.budget_limit ? ' / ' + rt.budget_limit : ''}</div>
          <span class="kpi-sub">\${esc(uiText(
            '已结算 ' + rt.budget_settled + ' · 预占中 ' + rt.budget_held + (rt.account_group_id ? ' · 组 ' + rt.account_group_id : ''),
            'Settled ' + rt.budget_settled + ' · Held ' + rt.budget_held + (rt.account_group_id ? ' · Group ' + rt.account_group_id : ''),
          ))}</span>
        </div>
        <div class="kpi-card \${ov.pending_decisions.length > 0 ? 'kpi-warn' : ''}">
          <span class="kpi-label">\${esc(t('ui.decisions.heading'))}</span>
          <div class="kpi-value">\${ov.pending_decisions.length}</div>
          <span class="kpi-sub">\${esc(ov.pending_decisions.length > 0 ? uiText('请审阅下方待办并提交决定', 'Review pending items below and submit') : uiText('当前无等待拍板事项', 'No decisions required'))}</span>
        </div>
      </section>
    \`;

    const activeMilestones = ov.progress.milestones.filter(m => !m.empty || (m.packages && m.packages.length > 0));
    const emptyMilestones = ov.progress.milestones.filter(m => m.empty && (!m.packages || m.packages.length === 0));
    const renderMilestoneBlock = (m) => \`
      <div class="ms-block">
        <div class="row-between">
          <div>
            <strong>\${esc(m.title)}</strong> <code class="locator">\${esc(m.milestone_id)}</code>
            <button class="btn sm" data-jump-locator="\${esc('proj:' + ov.project_id + '/ms:' + m.milestone_id)}">\${esc(uiText('查看里程碑详情', 'Inspect'))}</button>
          </div>
          <span><strong>\${m.percent === null ? '—' : ((m.awaiting_human_acceptance && !m.formally_accepted && m.percent >= 100) ? '99.9%' : m.percent + '%')}</strong> \${m.awaiting_human_acceptance ? \`<span class="badge warn">\${esc(t('ui.progress.awaiting_acceptance'))}</span>\` : ''}</span>
        </div>
        \${m.percent === null ? '' : \`<progress class="mf-bar \${m.formally_accepted ? 'ok' : ''}" value="\${m.percent}" max="100"></progress>\`}
        \${m.awaiting_human_acceptance ? \`<div class="muted small">\${esc(t('ui.progress.capped_note'))}</div>\` : ''}
        <div class="grid-2 mt-8">
          \${m.packages.map(p => {
            const pLoc = 'proj:' + ov.project_id + '/ms:' + m.milestone_id + '/pkg:' + p.package_id;
            return \`
              <div class="pkg-box">
                <button class="pkg-head-btn" data-jump-locator="\${esc(pLoc)}">
                  <div class="row-between">
                    <strong>\${esc(p.title)}</strong>
                    <span class="badge \${p.percent >= 100 ? 'ok' : 'accent'}">\${p.empty ? '0/0' : p.accepted_cards + '/' + p.total_cards + ' (' + p.percent + '%)'}</span>
                  </div>
                </button>
                \${p.percent === null ? '' : \`<progress class="mf-bar \${p.percent >= 100 ? 'ok' : ''}" value="\${p.percent}" max="100"></progress>\`}
                \${p.cards.map(c => {
                  const cLoc = pLoc + '/card:' + c.card_id;
                  return \`
                    <button class="card-jump-row" data-jump-locator="\${esc(cLoc)}">
                      <span><strong>\${esc(c.card_id)}</strong> · \${esc(c.title)}</span>
                      <span class="badge \${statusBadgeClass(c.formally_accepted ? 'accepted' : c.lifecycle)}">\${c.percent}% · \${esc(statusLabel(c.formally_accepted ? 'accepted' : c.lifecycle))}</span>
                    </button>
                  \`;
                }).join('')}
              </div>
            \`;
          }).join('')}
        </div>
      </div>
    \`;
    const msHtml = ov.progress.milestones.length === 0
      ? \`<p class="muted">\${esc(t('ui.progress.empty_roadmap'))}</p>\`
      : activeMilestones.map(renderMilestoneBlock).join('') + (emptyMilestones.length > 0
        ? \`<details class="muted-fold" data-fold-key="empty-milestones" \${state.openFolds.has('empty-milestones') ? 'open' : ''}><summary>\${esc(emptyMilestones.map(m => m.milestone_id).join(' · '))} (\${emptyMilestones.length})</summary><div class="mt-8">\${emptyMilestones.map(renderMilestoneBlock).join('')}</div></details>\`
        : '');

    const errorBanner = state.batchErrors.length > 0
      ? \`<div class="error-box"><strong>\${esc(t('ui.decisions.submit_errors'))}</strong><ul>\${state.batchErrors.map(e => \`<li>\${esc(e)}</li>\`).join('')}</ul></div>\`
      : '';

    const decisionsHtml = ov.pending_decisions.length === 0
      ? \`<p class="muted">\${esc(t('ui.decisions.empty'))}</p>\`
      : errorBanner + ov.pending_decisions.map(d => {
          const draft = state.drafts[prefix + d.id] || {};
          const isRev = d.decision_kind === 'revision_proposal';
          const isReverify = d.decision_kind === 'candidate_reverification';
          const eligibleCards = Array.isArray(d.details && d.details.eligible_cards) ? d.details.eligible_cards : [];
          const expectedPackages = Array.isArray(d.details && d.details.expected_packages) ? d.details.expected_packages : [];
          const selectedTargets = Array.isArray(draft.reopen_card_ids) ? draft.reopen_card_ids : [];
          const closeoutScores = state.closeout && state.closeout.scores ? state.closeout.scores : null;
          const cardSummaries = eligibleCards.map(cid => {
            const locKey = Object.keys(state.planDetails || {}).find(k => {
              const nd = state.planDetails[k];
              return nd && nd.kind === 'card' && nd.card_id === cid;
            });
            const nd = locKey ? state.planDetails[locKey] : null;
            const revs = nd && Array.isArray(nd.reviews) ? nd.reviews : [];
            const repairRounds = revs.filter(r => r.outcome === 'changes_required').length;
            const passedRev = revs.some(r => r.outcome === 'passed');
            return { card_id: cid, title: (nd && nd.title) || cid, locator: locKey || d.locator, repairRounds, passedRev, totalRevs: revs.length };
          });
          const totalRevsAll = cardSummaries.reduce((a, c) => a + c.totalRevs, 0);
          const totalRepairsAll = cardSummaries.reduce((a, c) => a + c.repairRounds, 0);
          const reviewEvStatus = d.details && d.details.review_evidence_status ? d.details.review_evidence_status : null;
          const canRecommendAccept = !isRev && !isReverify
            && reviewEvStatus === 'passed'
            && (!closeoutScores || (closeoutScores.technical_outcome === 'passed' && closeoutScores.business_outcome === 'passed'));
          const recBadge = isRev
            ? uiText('建议评估后采纳', 'Recommended: Review & Adopt')
            : isReverify
              ? uiText('系统推荐：重新核验', 'Recommended: Reverify Candidate')
              : canRecommendAccept
                ? uiText('系统推荐：接受并完成里程碑', 'Recommended: Accept & Complete Milestone')
                : uiText('建议复核证据后再决定', 'Caution: Inspect Evidence Before Deciding');
          const recRationale = isRev
            ? ((d.details && d.details.recommended_fix) || uiText('请结合下方事实依据判断是否采纳该修订提案。', 'Review the facts and recommended fix below before deciding.'))
            : isReverify
              ? uiText('呈交已过期或文件曾发生变动；选择「重新核验」会在原预算内重跑冻结检查与独立复核并签发新呈交，避免盲签或白废已完成工作。', 'Presentation expired or workspace drifted. Choosing Reverify re-runs frozen checks and independent review under the original budget before issuing a fresh presentation.')
              : canRecommendAccept
                ? uiText(
                    '全部 ' + rt.completed_tasks + '/' + rt.total_tasks + ' 张任务卡已完成，冻结自动化检查与独立复核均为通过（共 ' + totalRevsAll + ' 轮独立审核' + (totalRepairsAll > 0 ? '，其中 ' + totalRepairsAll + ' 次发现已返修闭环并复审通过' : '') + '），技术与业务结果均已通过，无未关闭阻塞发现，可直接签收。',
                    'All ' + rt.completed_tasks + '/' + rt.total_tasks + ' cards completed with passing frozen checks and independent reviews (' + totalRevsAll + ' reviews' + (totalRepairsAll > 0 ? ', ' + totalRepairsAll + ' rework round(s) resolved' : '') + '). Technical and business outcomes are passed with zero open blockers.',
                  )
                : uiText(
                    '当前独立审核证据状态为「' + statusLabel(reviewEvStatus || 'unknown') + '」，建议先点击下方卡片查看完整代码逻辑与审核发现，确认无风险后再决定接受或要求修改。',
                    'Current review evidence status is ' + statusLabel(reviewEvStatus || 'unknown') + '. Inspect card logic and review findings below before accepting or requesting changes.',
                  );
          const recIsWarn = !isRev && (isReverify || !canRecommendAccept);
          const digestShort = d.details && d.details.candidate_digest ? String(d.details.candidate_digest).slice(0, 23) + '…' : '—';
          const expiresAt = d.details && d.details.expires_at ? String(d.details.expires_at) : '—';
          return \`
            <div class="decision-item" data-decision-id="\${esc(d.id)}" data-decision-kind="\${esc(d.decision_kind)}">
              <div class="row-between">
                <strong>\${esc(d.title)}</strong>
                <div class="controls">
                  <button class="btn sm" data-jump-locator="\${esc(d.locator)}">\${esc(uiText('在任务清单中查看逻辑 →', 'Inspect in Plan Tree →'))}</button>
                  <code class="locator">\${esc(d.locator)}</code>
                </div>
              </div>
              <p class="muted">\${esc(d.summary)}</p>

              <div class="rec-box \${recIsWarn ? 'warn' : ''}" data-decision-recommendation="\${esc(d.id)}">
                <div class="rec-head">
                  <span class="badge \${recIsWarn ? 'warn' : 'ok'}">\${esc(recBadge)}</span>
                  \${reviewEvStatus ? \`<span class="badge \${reviewEvStatus === 'passed' ? 'ok' : 'warn'}">\${esc(uiText('审核：' + statusLabel(reviewEvStatus), 'Review: ' + statusLabel(reviewEvStatus)))}</span>\` : ''}
                  \${closeoutScores ? \`<span class="badge \${closeoutScores.technical_outcome === 'passed' ? 'ok' : 'warn'}">\${esc(uiText('技术：' + statusLabel(closeoutScores.technical_outcome), 'Tech: ' + statusLabel(closeoutScores.technical_outcome)))}</span>\` : ''}
                  \${closeoutScores ? \`<span class="badge \${closeoutScores.business_outcome === 'passed' ? 'ok' : 'warn'}">\${esc(uiText('业务：' + statusLabel(closeoutScores.business_outcome), 'Biz: ' + statusLabel(closeoutScores.business_outcome)))}</span>\` : ''}
                </div>
                <div class="small">\${esc(recRationale)}</div>
              </div>

              \${!isRev && !isReverify && d.details ? \`
                <div class="decision-facts-grid">
                  <div class="stat-box">
                    <span class="muted small">\${esc(uiText('交付范围', 'Delivery Scope'))}</span>
                    <strong>\${esc(uiText(expectedPackages.length + ' 个任务包 · ' + eligibleCards.length + ' 张任务卡', expectedPackages.length + ' packages · ' + eligibleCards.length + ' cards'))}</strong>
                    <span class="muted small">\${esc(uiText('已完成 ' + rt.completed_tasks + '/' + rt.total_tasks, 'Completed ' + rt.completed_tasks + '/' + rt.total_tasks))}</span>
                  </div>
                  <div class="stat-box">
                    <span class="muted small">\${esc(uiText('独立审核与返修', 'Independent Reviews'))}</span>
                    <strong>\${esc(uiText(totalRevsAll + ' 轮审核 · ' + totalRepairsAll + ' 轮返修闭环', totalRevsAll + ' reviews · ' + totalRepairsAll + ' rework(s) closed'))}</strong>
                    <span class="muted small">\${esc(uiText('审核结论：' + statusLabel(reviewEvStatus || ''), 'Evidence: ' + statusLabel(reviewEvStatus || '')))}</span>
                  </div>
                  <div class="stat-box">
                    <span class="muted small">\${esc(uiText('本次额度消耗', 'Budget Used'))}</span>
                    <strong>\${esc(String(rt.budget_used) + (rt.budget_limit ? ' / ' + rt.budget_limit : ''))}</strong>
                    <span class="muted small">\${esc(uiText('已结算 ' + rt.budget_settled + ' · 预占 ' + rt.budget_held, 'Settled ' + rt.budget_settled + ' · Held ' + rt.budget_held))}</span>
                  </div>
                  <div class="stat-box">
                    <span class="muted small">\${esc(uiText('候选快照与有效期', 'Candidate & Expiry'))}</span>
                    <code>\${esc(digestShort)}</code>
                    <span class="muted small">\${esc(uiText('截止: ' + expiresAt, 'Expires: ' + expiresAt))}</span>
                  </div>
                </div>
                \${cardSummaries.length > 0 ? \`
                  <div class="mt-8">
                    <span class="muted small">\${esc(uiText('快速核查本批任务卡（点击直达详情与审核结论）：', 'Quick-inspect delivered cards & reviews:'))}</span>
                    <div class="mt-8">
                      \${cardSummaries.map(cs => \`
                        <button type="button" class="card-jump-row" data-jump-locator="\${esc(cs.locator)}">
                          <span><strong>\${esc(cs.card_id)}</strong> · \${esc(cs.title)}</span>
                          <span class="badge \${cs.passedRev ? 'ok' : 'accent'}">\${esc(cs.passedRev ? uiText('审核通过 (' + cs.totalRevs + '轮) →', 'Reviewed (' + cs.totalRevs + ') →') : uiText('查看详情 →', 'Inspect →'))}</span>
                        </button>
                      \`).join('')}
                    </div>
                  </div>
                \` : ''}
              \` : ''}
              \${!isRev && !isReverify && d.details && d.details.review_evidence_status === 'insufficient_evidence' ? \`
                <div class="error-box" data-review-evidence="insufficient_evidence">
                  <span class="badge warn">\${esc(t('ui.review.insufficient_evidence'))}</span>
                  <span>\${esc(t('ui.review.insufficient_evidence_hint'))}</span>
                </div>
              \` : ''}
              \${isRev ? \`
                <div class="muted"><strong>\${esc(t('ui.decisions.facts'))}:</strong> \${esc(d.details.facts_summary)}</div>
                <div class="muted"><strong>\${esc(t('ui.decisions.recommended_fix'))}:</strong> \${esc(d.details.recommended_fix)}</div>
              \` : ''}
              <div class="choice-cards">
                \${isRev ? \`
                  <label class="choice-card \${draft.choice === 'adopted' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="adopted" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'adopted' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.adopt'))}</strong><span class="muted small">\${esc(uiText('采纳该修订提案并纳入后续执行。', 'Adopt this revision proposal for subsequent work.'))}</span></span>
                  </label>
                  <label class="choice-card \${draft.choice === 'rejected' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="rejected" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'rejected' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.reject'))}</strong><span class="muted small">\${esc(uiText('否决该提案，保持现有计划不变。', 'Reject this proposal and keep the current plan unchanged.'))}</span></span>
                  </label>
                \` : isReverify ? \`
                  <label class="choice-card \${draft.choice === 'reverify' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="reverify" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'reverify' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.reverify'))}</strong><span class="muted small">\${esc(uiText('在原批准预算内重新执行冻结检查与独立复核，并签发新的 7 天验收呈交。', 'Re-run frozen checks & review under original budget and issue a fresh 7-day presentation.'))}</span></span>
                  </label>
                  <label class="choice-card \${draft.choice === 'abandon_run' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="abandon_run" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'abandon_run' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.abandon_run'))}</strong><span class="muted small">\${esc(uiText('立即终止本次运行，清空待办且不再派发任何后续工作。', 'Terminate this run immediately with zero further dispatches.'))}</span></span>
                  </label>
                \` : \`
                  <label class="choice-card \${draft.choice === 'accept' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="accept" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'accept' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.accept'))}</strong><span class="muted small">\${esc(uiText('正式签收本批候选交付，里程碑标记为 100% 完成，不会再派发返修。', 'Formally sign off this candidate delivery and mark the milestone 100% completed.'))}</span></span>
                  </label>
                  <label class="choice-card \${draft.choice === 'changes_requested' ? 'selected' : ''}">
                    <input type="radio" name="dec-\${esc(d.id)}" value="changes_requested" data-dec-choice="\${esc(d.id)}" \${draft.choice === 'changes_requested' ? 'checked' : ''}>
                    <span class="choice-card-body"><strong>\${esc(t('ui.decisions.request_changes'))}</strong><span class="muted small">\${esc(uiText('退回指定任务卡重新进入隔离返修与复核，未勾选的任务卡保持不变。', 'Reopen only selected cards for isolated rework and re-review; unselected cards stay intact.'))}</span></span>
                  </label>
                \`}
                <label class="choice-card defer-card \${!draft.choice ? 'selected' : ''}" data-dec-defer="\${esc(d.id)}">
                  <input type="radio" name="dec-\${esc(d.id)}" value="" data-dec-choice="\${esc(d.id)}" \${!draft.choice ? 'checked' : ''}>
                  <span class="choice-card-body"><strong>\${esc(uiText('暂不决定（先看看）', 'Decide Later (Skip for Now)'))}</strong><span class="muted small">\${esc(uiText('暂不提交此项，可自由查看其他内容或先提交其余待办。', 'Leave unselected while inspecting other items or submitting other decisions.'))}</span></span>
                </label>
              </div>
              \${!isRev && !isReverify && draft.choice === 'changes_requested' && eligibleCards.length > 0 ? \`
                <div class="mt-8 muted">
                  <strong>\${esc(t('ui.decisions.select_targets'))}</strong>
                  <div class="choice-row">
                    \${eligibleCards.map(cid => \`
                      <label><input type="checkbox" data-reopen-card="\${esc(d.id)}" value="\${esc(cid)}" \${selectedTargets.includes(cid) ? 'checked' : ''}> \${esc(cid)}</label>
                    \`).join('')}
                  </div>
                </div>
              \` : ''}
              <textarea data-dec-feedback="\${esc(d.id)}" placeholder="\${esc(t('ui.decisions.feedback_placeholder'))}">\${esc(draft.feedback || '')}</textarea>
            </div>
          \`;
        }).join('') + \`
        <div class="row-between">
          <span class="muted small">\${hasDrafts ? esc(t('ui.decisions.draft_preserved')) : ''}</span>
          <button class="btn primary" id="btn-batch-submit" \${hasDrafts ? '' : 'disabled'}>\${esc(t('ui.decisions.batch_submit'))}</button>
        </div>\`;

    const activeWorkers = ov.worker_sessions.filter(w => w.status !== 'closed');
    const closedWorkers = ov.worker_sessions.filter(w => w.status === 'closed');
    const renderSeatLine = (w) => \`<div class="seat-line muted">\${esc(w.label)} · <code>\${esc(w.session_ref.slice(0, 8))}</code> · <span class="badge \${statusBadgeClass(w.status)}">\${esc(statusLabel(w.status))}</span></div>\`;
    const workersHtml = ov.worker_sessions.length === 0
      ? \`<div class="muted">\${esc(t('ui.progress.no_workers'))}</div>\`
      : activeWorkers.map(renderSeatLine).join('') + (closedWorkers.length <= 3
        ? closedWorkers.map(renderSeatLine).join('')
        : closedWorkers.slice(0, 2).map(renderSeatLine).join('') + \`<details class="muted-fold" data-fold-key="closed-workers" \${state.openFolds.has('closed-workers') ? 'open' : ''}><summary>\${esc(uiText('历史已关闭席位', 'Closed sessions'))}: \${closedWorkers.length}</summary><div class="mt-8">\${closedWorkers.map(renderSeatLine).join('')}</div></details>\`);

    const issuesHtml = ov.host_tracked_issues.length === 0
      ? \`<p class="muted">\${esc(t('ui.host.empty'))}</p>\`
      : ov.host_tracked_issues.map(i => \`
          <div class="row-between issue-row">
            <div><span class="badge danger">\${esc(i.issue_kind)}</span> <span>\${esc(i.summary)}</span></div>
            <code class="locator">\${esc(i.locator)}</code>
          </div>
        \`).join('');

    return \`
      <section class="card">
        <div class="row-between">
          <div>
            <h2>\${esc(projDisplayName)}</h2>
            \${ov.workspace_path ? \`<div class="launcher-path">\${esc(ov.workspace_path)}</div>\` : ''}
          </div>
          <div class="controls">
            <button type="button" class="btn sm" data-jump-settings="seat-pool">\${esc(uiText('宿主与席位设置', 'Host & Seats'))}</button>
            <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('外审席位池设置', 'Review Pool Settings'))}</button>
            \${ov.active_run ? \`<span class="badge \${statusBadgeClass(ov.active_run.intent)}">\${esc(statusLabel(ov.active_run.intent))}</span>\` : ''}
            <span class="muted small">\${esc(t('ui.progress.source_updated', { timestamp: ov.source_updated_at }))}</span>
          </div>
        </div>
        \${ov.purpose ? \`<p class="muted mt-8">\${esc(ov.purpose)}</p>\` : ''}
        \${ov.background ? \`<p class="muted">\${esc(ov.background)}</p>\` : ''}
      </section>

      \${renderPendingConfigProposalBanner(state.settings)}

      \${kpiHtml}

      <section class="card decisions-section \${ov.pending_decisions.length > 0 ? 'card-highlight' : ''}">
        <div class="row-between">
          <h2>\${esc(t('ui.decisions.heading'))}</h2>
          \${ov.pending_decisions.length > 0 ? \`<span class="badge warn">\${ov.pending_decisions.length}</span>\` : ''}
        </div>
        \${decisionsHtml}
      </section>

      <section class="card">
        <div class="row-between">
          <h2>\${esc(t('ui.progress.hierarchy'))}</h2>
          <div class="controls">
            <span class="badge accent">\${esc(t('ui.progress.level_project'))}: \${esc(ov.progress.label)}</span>
            <span class="muted small">\${esc(uiText('点击任意包或卡查看完整逻辑与审核详情', 'Click any package or card to inspect full logic & reviews'))}</span>
          </div>
        </div>
        \${msHtml}
      </section>

      \${renderEmbeddedCloseout()}

      <section class="card">
        <h2>\${esc(t('ui.progress.seats_heading'))}</h2>
        <div class="grid-2">
          <div>
            <h3>\${esc(t('ui.progress.control_seat'))}</h3>
            \${ov.control_binding
              ? \`<div class="muted"><code>\${esc(ov.control_binding.control_session_ref)}</code> · gen \${ov.control_binding.generation} · <span class="badge ok">\${esc(statusLabel(ov.control_binding.status))}</span></div>\`
              : \`<div class="muted">\${esc(t('ui.progress.no_binding'))}</div>\`}
          </div>
          <div>
            <h3>\${esc(t('ui.progress.worker_seats'))}</h3>
            \${workersHtml}
          </div>
        </div>
      </section>

      <section class="card">
        <h2>\${esc(t('ui.host.heading'))}</h2>
        \${issuesHtml}
      </section>
    \`;
  }

  function kindLabel(kind) {
    if (kind === 'project') return uiText('项目', 'Project');
    if (kind === 'milestone') return uiText('里程碑', 'Milestone');
    if (kind === 'package') return uiText('包', 'Pkg');
    if (kind === 'card') return uiText('卡', 'Card');
    return kind;
  }

  function renderTreeNode(node) {
    const collapsed = state.collapsedNodes.has(node.locator);
    const hasKids = node.children && node.children.length > 0;
    const isSel = state.selectedLocator === node.locator;
    const title = node.kind === 'project' && state.overview ? displayProjectName(state.overview) : node.title;
    return \`
      <div>
        <div class="tree-row \${isSel ? 'selected' : ''}" data-select-locator="\${esc(node.locator)}">
          <div class="tree-row-main">
            \${hasKids ? \`<button class="btn toggle" data-toggle-node="\${esc(node.locator)}">\${collapsed ? '+' : '−'}</button>\` : '<span class="tree-spacer"></span>'}
            <span class="badge \${node.kind === 'card' ? 'accent' : ''}">\${esc(kindLabel(node.kind))}</span>
            <span class="tree-title" title="\${esc(title)}">\${esc(title)}</span>
          </div>
          <span class="badge \${statusBadgeClass(node.status)}">\${node.percent === null ? '—' : node.percent + '%'}</span>
        </div>
        \${hasKids && !collapsed ? \`<div class="tree-children">\${node.children.map(renderTreeNode).join('')}</div>\` : ''}
      </div>
    \`;
  }

  function renderNodeDetailPane() {
    const loc = state.selectedLocator;
    const d = loc ? state.planDetails[loc] : null;
    if (!d) {
      return \`<div class="muted">\${esc(uiText('请在左侧任务树中点击任意里程碑、任务包或任务卡查看详细定义、代码路径、检查命令与独立复核结论。', 'Select any milestone, package, or card from the tree on the left to inspect its full specification, paths, checks, and review findings.'))}</div>\`;
    }

    const headerActions = \`
      <div class="controls">
        <code class="locator">\${esc(loc)}</code>
        <button class="btn sm" data-copy-locator="\${esc(loc)}">\${esc(t('ui.plan.copy_locator'))}</button>
      </div>
    \`;

    const renderBilingualBanner = () => {
      if (d.kind === 'project' || d.bilingual_complete === undefined) return '';
      const avail = Array.isArray(d.available_languages) ? d.available_languages : [];
      const missing = Array.isArray(d.missing_bilingual_fields) ? d.missing_bilingual_fields : [];
      if (d.requested_language && d.requested_language !== 'en' && !d.bilingual_complete) {
        return \`
          <div class="error-box mt-8" data-bilingual-status="incomplete">
            <strong>\${esc(uiText('未完成原子双语翻译（缺少 ' + d.requested_language + '）', 'Atomic Bilingual Translation Incomplete (missing ' + d.requested_language + ')'))}</strong>
            <div class="small mt-8">\${esc(uiText(
              '英文基准与所选语言必须作为一个整体同时完成（里程碑、全部任务包、全部任务卡缺一不可），否则整块内容按未翻译处理；当前展示英文执行基准。',
              'English baseline and selected language must be completed atomically across milestone, all packages, and all cards; otherwise the block is treated as untranslated. Showing English baseline.',
            ))}</div>
            \${missing.length > 0 ? \`<div class="small mt-8"><code>\${esc(missing.slice(0, 6).join(', '))}\${missing.length > 6 ? ' (+' + (missing.length - 6) + ')' : ''}</code></div>\` : ''}
          </div>
        \`;
      }
      if (avail.length > 1) {
        return \`<div class="notice-box mt-8" data-bilingual-status="complete">\${esc(uiText('原子双语完整：', 'Atomic Bilingual Complete: '))}<code>\${esc(avail.join(' + '))}</code> · \${esc(uiText('当前展示：' + d.active_language, 'Showing: ' + d.active_language))}</div>\`;
      }
      return '';
    };

    if (d.kind === 'card') {
      const allowed = Array.isArray(d.allowed_paths) ? d.allowed_paths : [];
      const readonlyPaths = Array.isArray(d.extra_readonly_paths) ? d.extra_readonly_paths : [];
      const deps = Array.isArray(d.depends_on) ? d.depends_on : [];
      const checks = Array.isArray(d.checks) ? d.checks : [];
      const attempts = Array.isArray(d.attempts) ? d.attempts : [];
      const verifs = Array.isArray(d.verifications) ? d.verifications : [];
      const reviews = Array.isArray(d.reviews) ? d.reviews : [];
      const promo = d.promotion;
      const showEnBaseline = d.active_language && d.active_language !== 'en' && d.en_initial_prompt && d.en_initial_prompt !== d.initial_prompt;

      return \`
        <div class="detail-section">
          <div class="row-between">
            <div>
              <div class="meta-pills">
                <span class="badge accent">\${esc(d.card_id)}</span>
                <span class="badge \${statusBadgeClass(d.lifecycle)}">\${esc(statusLabel(d.lifecycle))}</span>
                <span class="badge">\${esc(statusLabel(d.mode || 'write'))}</span>
                <span class="badge">model: \${esc(d.model || 'default')}</span>
                <span class="badge">\${esc(uiText('最大返修 ' + (d.max_repair_rounds ?? 3) + ' 轮', 'Max repairs: ' + (d.max_repair_rounds ?? 3)))}</span>
              </div>
              <h2 class="mt-8">\${esc(d.title)}</h2>
              \${showEnBaseline && d.en_title ? \`<div class="muted small">EN: \${esc(d.en_title)}</div>\` : ''}
            </div>
            \${headerActions}
          </div>
          \${renderBilingualBanner()}
        </div>

        <div class="detail-section">
          <h3>\${esc(uiText('任务目标与实现要求 (Initial Prompt)', 'Task Specification (Initial Prompt)'))}</h3>
          \${d.initial_prompt ? \`<pre class="detail-pre">\${esc(d.initial_prompt)}</pre>\` : \`<p class="muted">—</p>\`}
          \${showEnBaseline ? \`
            <details class="muted-fold" data-fold-key="en-prompt-\${esc(d.locator || d.card_id || '')}" \${state.openFolds.has('en-prompt-' + (d.locator || d.card_id || '')) ? 'open' : ''}>
              <summary>\${esc(uiText('查看英文执行基准原文 (Worker / Reviewer 实际消费)', 'Show English Execution Baseline (Consumed by Worker / Reviewer)'))}</summary>
              <pre class="detail-pre mt-8">\${esc(d.en_initial_prompt)}</pre>
            </details>
          \` : ''}
        </div>

        <div class="detail-section">
          <h3>\${esc(uiText('依赖关系与文件范围', 'Dependencies & File Scope'))}</h3>
          <div class="grid-2">
            <div class="stat-box">
              <span class="muted small">\${esc(uiText('允许写入路径 (allowed_paths)', 'Writable Scope (allowed_paths)'))}</span>
              <div class="chip-list">
                \${allowed.length ? allowed.map(p => \`<span class="path-chip">\${esc(p)}</span>\`).join('') : '<span class="muted small">—</span>'}
              </div>
            </div>
            <div class="stat-box">
              <span class="muted small">\${esc(uiText('只读上下文路径 & 前置依赖', 'Read-Only Paths & Dependencies'))}</span>
              <div class="chip-list">
                \${deps.map(dep => \`<span class="badge warn">depends: \${esc(dep)}</span>\`).join('')}
                \${readonlyPaths.map(p => \`<span class="path-chip ro">RO: \${esc(p)}</span>\`).join('')}
                \${deps.length === 0 && readonlyPaths.length === 0 ? '<span class="muted small">—</span>' : ''}
              </div>
            </div>
          </div>
        </div>

        <div class="detail-section">
          <h3>\${esc(uiText('冻结自动化检查 (' + checks.length + ')', 'Frozen Verification Checks (' + checks.length + ')'))}</h3>
          \${checks.length === 0 ? '<p class="muted">—</p>' : checks.map(ck => \`
            <div class="check-item">
              <div class="row-between">
                <strong>\${esc(ck.id || 'check')}</strong>
                <div class="controls">
                  <span class="badge">\${esc(ck.network_policy || 'none')}</span>
                  <span class="badge">\${esc(ck.timeout_seconds ?? 60)}s</span>
                </div>
              </div>
              <div class="launcher-path mt-8">\${esc((ck.executable || '') + ' ' + (Array.isArray(ck.argv) ? ck.argv.join(' ') : ''))}</div>
            </div>
          \`).join('')}
        </div>

        \${d.review_prompt ? \`
          <div class="detail-section">
            <details class="muted-fold" data-fold-key="rev-prompt-\${esc(d.locator || d.card_id || '')}" \${state.openFolds.has('rev-prompt-' + (d.locator || d.card_id || '')) ? 'open' : ''}>
              <summary>\${esc(uiText('查看冻结独立审核提示词 (Review Prompt)', 'Show Frozen Independent Review Prompt'))}</summary>
              <pre class="detail-pre mt-8">\${esc(d.review_prompt)}</pre>
              \${d.active_language && d.active_language !== 'en' && d.en_review_prompt && d.en_review_prompt !== d.review_prompt ? \`<pre class="detail-pre mt-8">EN:\\n\${esc(d.en_review_prompt)}</pre>\` : ''}
            </details>
          </div>
        \` : ''}

        <div class="detail-section">
          <h3>\${esc(uiText('独立审核结论与发现 (' + reviews.length + ')', 'Independent Reviews & Findings (' + reviews.length + ')'))}</h3>
          \${reviews.length === 0 ? \`<p class="muted">\${esc(uiText('尚无独立审核记录。', 'No independent review receipts yet.'))}</p>\` : reviews.map(rv => {
            const rvMissing = Array.isArray(rv.missing_bilingual_fields) ? rv.missing_bilingual_fields : [];
            const rvIncomplete = rv.requested_language && rv.requested_language !== 'en' && rv.bilingual_complete === false;
            const rvLocalized = rv.active_language && rv.active_language !== 'en' && rv.bilingual_complete !== false;
            const rvHasEnDiff = rvLocalized && (
              (rv.en_summary && rv.en_summary !== rv.summary) ||
              (Array.isArray(rv.findings) && rv.findings.some(f => (f.en_title && f.en_title !== f.title) || (f.en_detail && f.en_detail !== f.detail)))
            );
            return \`
            <div class="review-card" data-review-bilingual="\${rvIncomplete ? 'incomplete' : (rvLocalized ? 'complete' : 'en')}">
              <div class="row-between">
                <div>
                  <span class="badge \${statusBadgeClass(rv.outcome)}">\${esc(statusLabel(rv.outcome))}</span>
                  <strong>\${esc(rv.reviewer_adapter_id)}</strong>
                  <span class="muted small">(\${esc(statusLabel(rv.stage))})</span>
                  \${rvLocalized ? \`<span class="badge ok">\${esc(uiText('双语完整', 'Bilingual'))}</span>\` : ''}
                  \${rvIncomplete ? \`<span class="badge warn">\${esc(uiText('未完成原子双语', 'Untranslated'))}</span>\` : ''}
                </div>
                <div class="controls">
                  \${rv.isolation_mechanism ? \`<span class="badge accent">\${esc(rv.isolation_mechanism)}</span>\` : ''}
                  \${rv.duration_ms !== null ? \`<span class="badge">\${esc(formatDuration(rv.duration_ms))}</span>\` : ''}
                  \${rv.total_tokens !== null ? \`<span class="badge">\${rv.total_tokens} tok</span>\` : ''}
                </div>
              </div>
              \${rvIncomplete ? \`
                <div class="error-box mt-8" data-review-bilingual-status="incomplete">
                  <strong>\${esc(uiText('审核结论未完成原子双语翻译（缺少 ' + rv.requested_language + '）', 'Review Conclusion Atomic Bilingual Incomplete (missing ' + rv.requested_language + ')'))}</strong>
                  <div class="small mt-8">\${esc(uiText('审核总结与全部发现条目的中英文须作为整体同时完成，否则整条按未翻译处理并展示英文原文。', 'Review summary and all findings must complete both languages atomically; showing English baseline.'))}</div>
                  \${rvMissing.length > 0 ? \`<div class="small mt-8"><code>\${esc(rvMissing.slice(0, 4).join(', '))}\${rvMissing.length > 4 ? ' (+' + (rvMissing.length - 4) + ')' : ''}</code></div>\` : ''}
                </div>
              \` : ''}
              \${rv.summary ? \`<p class="mt-8 small">\${esc(rv.summary)}</p>\` : ''}
              \${Array.isArray(rv.findings) && rv.findings.length > 0 ? rv.findings.map(f => \`
                <div class="finding-item">
                  <span class="badge \${statusBadgeClass(f.severity === 'P0' || f.severity === 'P1' || f.severity === 'critical' ? 'failed' : 'warn')}">\${esc(f.severity || 'finding')}</span>
                  <strong>\${esc(f.title || '')}</strong>
                  \${f.file ? \` <code>\${esc(f.file)}\${f.line ? ':' + f.line : ''}</code>\` : ''}
                  \${f.detail ? \`<div class="muted mt-8">\${esc(f.detail)}</div>\` : ''}
                </div>
              \`).join('') : ''}
              \${rvHasEnDiff ? \`
                <details class="muted-fold mt-8" data-fold-key="rev-en-\${esc(rv.review_id || '')}" \${state.openFolds.has('rev-en-' + (rv.review_id || '')) ? 'open' : ''}>
                  <summary>\${esc(uiText('查看英文审核原文 (EN Baseline)', 'Show English Review Baseline'))}</summary>
                  \${rv.en_summary ? \`<p class="mt-8 small">\${esc(rv.en_summary)}</p>\` : ''}
                  \${Array.isArray(rv.findings) && rv.findings.length > 0 ? rv.findings.map(f => \`
                    <div class="finding-item">
                      <span class="badge">\${esc(f.severity || 'finding')}</span>
                      <strong>\${esc(f.en_title || f.title || '')}</strong>
                      \${f.file ? \` <code>\${esc(f.file)}\${f.line ? ':' + f.line : ''}</code>\` : ''}
                      \${f.en_detail || f.detail ? \`<div class="muted mt-8">\${esc(f.en_detail || f.detail || '')}</div>\` : ''}
                    </div>
                  \`).join('') : ''}
                </details>
              \` : ''}
            </div>
            \`;
          }).join('')}
        </div>

        <div class="detail-section">
          <h3>\${esc(uiText('执行尝试与计量 (' + attempts.length + ')', 'Execution Attempts & Metering (' + attempts.length + ')'))}</h3>
          \${attempts.length === 0 ? \`<p class="muted">\${esc(uiText('尚无执行尝试。', 'No execution attempts yet.'))}</p>\` : \`
            <table class="kv">
              <thead><tr>
                <th>Attempt</th>
                <th>\${esc(uiText('状态', 'Status'))}</th>
                <th>\${esc(uiText('耗时', 'Duration'))}</th>
                <th>Tokens</th>
                <th>\${esc(uiText('时间', 'Created'))}</th>
              </tr></thead>
              <tbody>
                \${attempts.map(a => \`
                  <tr>
                    <td><code>\${esc(String(a.attempt_id || '').slice(0, 8))}</code></td>
                    <td><span class="badge \${statusBadgeClass(a.status)}">\${esc(a.status)}</span>\${a.worker_status ? ' <span class="muted small">' + esc(a.worker_status) + '</span>' : ''}</td>
                    <td>\${esc(formatDuration(a.duration_ms))}</td>
                    <td>\${a.total_tokens === null ? '—' : esc(a.total_tokens)}</td>
                    <td class="muted small">\${esc(a.created_at)}</td>
                  </tr>
                \`).join('')}
              </tbody>
            </table>
          \`}
          \${verifs.length > 0 ? \`
            <div class="mt-12">
              \${verifs.map(v => \`
                <div class="seat-line">
                  <span class="badge \${v.passed ? 'ok' : 'danger'}">\${v.passed ? 'check passed' : 'check failed'}</span>
                  <code>\${esc(String(v.candidate_digest || '').slice(0, 19))}</code>
                  \${v.summary ? ' · <span class="muted">' + esc(v.summary) + '</span>' : ''}
                </div>
              \`).join('')}
            </div>
          \` : ''}
        </div>

        \${promo ? \`
          <div class="detail-section">
            <h3>\${esc(uiText('正式合入记录 (Promotion)', 'Formal Promotion'))}</h3>
            <div class="stat-box">
              <div class="row-between">
                <span><span class="badge \${statusBadgeClass(promo.phase)}">\${esc(promo.phase)}</span> <code>\${esc(String(promo.candidate_digest || '').slice(0, 23))}</code></span>
                <span class="muted small">\${esc(promo.updated_at)}</span>
              </div>
              <div class="chip-list mt-8">
                \${(promo.applied_paths || []).map(p => \`<span class="path-chip ok">\${esc(p)}</span>\`).join('')}
              </div>
            </div>
          </div>
        \` : ''}
      \`;
    }

    if (d.kind === 'package') {
      const checks = Array.isArray(d.integration_checks) ? d.integration_checks : [];
      const cards = Array.isArray(d.cards) ? d.cards : [];
      const integ = d.latest_integration;
      return \`
        <div class="detail-section">
          <div class="row-between">
            <div>
              <div class="meta-pills">
                <span class="badge accent">\${esc(d.package_id)}</span>
                \${integ ? \`<span class="badge \${statusBadgeClass(integ.status)}">integration: \${esc(integ.status)}</span>\` : ''}
              </div>
              <h2 class="mt-8">\${esc(d.title)}</h2>
              \${d.active_language && d.active_language !== 'en' && d.en_title && d.en_title !== d.title ? \`<div class="muted small">EN: \${esc(d.en_title)}</div>\` : ''}
            </div>
            \${headerActions}
          </div>
          \${renderBilingualBanner()}
        </div>
        <div class="detail-section">
          <h3>\${esc(uiText('包含的任务卡 (' + cards.length + ')', 'Cards in Package (' + cards.length + ')'))}</h3>
          \${cards.length === 0 ? '<p class="muted">—</p>' : cards.map(c => \`
            <button class="card-jump-row" data-select-locator="\${esc(c.locator)}">
              <span><strong>\${esc(c.card_id)}</strong> · \${esc(c.title)}</span>
              <span class="badge \${statusBadgeClass(c.lifecycle)}">\${esc(c.lifecycle)} →</span>
            </button>
          \`).join('')}
        </div>
        <div class="detail-section">
          <h3>\${esc(uiText('包级集成检查 (' + checks.length + ')', 'Package Integration Checks (' + checks.length + ')'))}</h3>
          \${checks.length === 0 ? '<p class="muted">—</p>' : checks.map(ck => \`
            <div class="check-item">
              <div class="row-between">
                <strong>\${esc(ck.id || 'integration-check')}</strong>
                <div class="controls">
                  <span class="badge">\${esc(ck.network_policy || 'none')}</span>
                  <span class="badge">\${esc(ck.timeout_seconds ?? 60)}s</span>
                </div>
              </div>
              <div class="launcher-path mt-8">\${esc((ck.executable || '') + ' ' + (Array.isArray(ck.argv) ? ck.argv.join(' ') : ''))}</div>
            </div>
          \`).join('')}
        </div>
        \${integ ? \`
          <div class="detail-section">
            <h3>\${esc(uiText('最新集成结果', 'Latest Integration Receipt'))}</h3>
            <div class="stat-box">
              <div class="row-between">
                <span class="badge \${statusBadgeClass(integ.status)}">\${esc(integ.status)}</span>
                <span class="muted small">\${esc(integ.recorded_at)}</span>
              </div>
              <div class="muted small">integration_id: <code>\${esc(integ.integration_id)}</code></div>
            </div>
          </div>
        \` : ''}
      \`;
    }

    if (d.kind === 'milestone') {
      const pres = d.latest_presentation;
      return \`
        <div class="detail-section">
          <div class="row-between">
            <div>
              <div class="meta-pills">
                <span class="badge accent">\${esc(d.milestone_id)}</span>
                \${d.intent ? \`<span class="badge \${statusBadgeClass(d.intent)}">\${esc(d.intent)}</span>\` : ''}
              </div>
              <h2 class="mt-8">\${esc(d.title)}</h2>
              \${d.active_language && d.active_language !== 'en' && d.en_title && d.en_title !== d.title ? \`<div class="muted small">EN: \${esc(d.en_title)}</div>\` : ''}
            </div>
            \${headerActions}
          </div>
          \${renderBilingualBanner()}
        </div>
        <div class="detail-section">
          <h3>\${esc(uiText('里程碑冻结配置与计量', 'Milestone Frozen Config & Metering'))}</h3>
          <table class="kv">
            <tbody>
              <tr><th>Run ID</th><td><code>\${esc(d.run_id || '—')}</code></td></tr>
              <tr><th>Approval ID</th><td><code>\${esc(d.approval_id || '—')}</code></td></tr>
              <tr><th>Plan Digest</th><td><code>\${esc(d.plan_digest || '—')}</code></td></tr>
              <tr><th>\${esc(uiText('执行 / 复核适配器', 'Worker / Reviewer Adapters'))}</th><td><code>\${esc(d.worker_adapter_id || '—')}</code> / <code>\${esc(d.internal_reviewer_adapter_id || '—')}</code></td></tr>
              <tr><th>\${esc(uiText('额度使用', 'Budget Usage'))}</th><td>\${esc(uiText('已结算 ' + (d.reservations_settled ?? 0) + ' · 预占 ' + (d.reservations_held ?? 0) + (d.budget_limit_units ? ' / 上限 ' + d.budget_limit_units : ''), 'Settled ' + (d.reservations_settled ?? 0) + ' · Held ' + (d.reservations_held ?? 0) + (d.budget_limit_units ? ' / Cap ' + d.budget_limit_units : '')))}</td></tr>
              <tr><th>\${esc(uiText('结构规模', 'Structure'))}</th><td>\${esc(uiText((d.packages_count ?? 0) + ' 个任务包 · ' + (d.cards_count ?? 0) + ' 张任务卡', (d.packages_count ?? 0) + ' packages · ' + (d.cards_count ?? 0) + ' cards'))}</td></tr>
            </tbody>
          </table>
        </div>
        \${pres ? \`
          <div class="detail-section">
            <h3>\${esc(uiText('最新真人验收呈交', 'Latest Acceptance Presentation'))}</h3>
            <div class="stat-box">
              <div class="row-between">
                <span class="badge \${statusBadgeClass(pres.status)}">\${esc(pres.status)}</span>
                \${pres.status === 'presented' ? \`<button class="btn primary sm" data-tab="progress">\${esc(uiText('前往任务推进签收 →', 'Go to Progress to Accept →'))}</button>\` : ''}
              </div>
              <div class="muted small">presentation_id: <code>\${esc(pres.presentation_id)}</code></div>
              <div class="muted small">candidate_digest: <code>\${esc(pres.candidate_digest)}</code></div>
              <div class="muted small">expires_at: \${esc(pres.expires_at)}</div>
            </div>
          </div>
        \` : ''}
      \`;
    }

    return \`
      <div class="detail-section">
        <div class="row-between">
          <h2>\${esc(d.workspace_name || d.project_id)}</h2>
          \${headerActions}
        </div>
        <table class="kv mt-12">
          <tbody>
            <tr><th>Project ID</th><td><code>\${esc(d.project_id)}</code></td></tr>
            <tr><th>\${esc(uiText('工作区路径', 'Workspace Path'))}</th><td><code>\${esc(d.workspace_path || '—')}</code></td></tr>
            <tr><th>\${esc(uiText('里程碑数', 'Milestones'))}</th><td>\${esc(d.milestones_count ?? 0)}</td></tr>
            <tr><th>\${esc(uiText('累计调用结算', 'Total Settled Calls'))}</th><td>\${esc(d.total_settled_calls ?? 0)} (held: \${esc(d.total_held_calls ?? 0)})</td></tr>
          </tbody>
        </table>
      </div>
    \`;
  }

  function renderPlan() {
    const ov = state.overview;
    if (!ov) return \`<div class="card"><p class="muted">\${esc(t('ui.loading'))}</p></div>\`;
    const bf = ov.bundle_freshness;
    return \`
      <div class="plan-toolbar">
        <div class="controls">
          <strong>\${esc(t('ui.plan.heading'))}</strong>
          <span class="badge \${bf.freshness === 'fresh' ? 'ok' : 'warn'}">\${esc(t('ui.plan.freshness_' + bf.freshness))}</span>
          \${Array.isArray(bf.available_languages) && bf.available_languages.length > 0 ? \`<span class="badge accent">\${esc(bf.available_languages.join(' + '))}</span>\` : ''}
          <span class="muted small">UI=\${esc(bf.ui_locale)} / Design=\${esc(bf.design_language)}</span>
        </div>
        <div class="controls">
          <label class="muted small">\${esc(t('ui.plan.design_lang'))}:
            <select id="design-lang-select" class="project-select">
              <option value="zh-CN" \${state.designLanguage === 'zh-CN' ? 'selected' : ''}>简体中文</option>
              <option value="en" \${state.designLanguage === 'en' ? 'selected' : ''}>English</option>
            </select>
          </label>
          <button class="btn sm" id="btn-expand-all">\${esc(t('ui.plan.expand_all'))}</button>
          <button class="btn sm" id="btn-collapse-all">\${esc(t('ui.plan.collapse_all'))}</button>
        </div>
      </div>
      <div class="plan-split">
        <aside class="plan-tree-pane">
          \${renderTreeNode(ov.plan_tree)}
        </aside>
        <section class="plan-detail-pane">
          \${renderNodeDetailPane()}
        </section>
      </div>
    \`;
  }

  function settingMeta(key) {
    const map = {
      writing_attempts_per_project: {
        title: uiText('每项目并行写入任务数', 'Writing Attempts per Project'),
        desc: uiText('同一项目最多同时运行的隔离写代码任务卡数量（1–64）。', 'Max parallel isolated coding cards per project (1–64).'),
        type: 'number',
      },
      total_active_operations: {
        title: uiText('全局最大同时执行数', 'Total Active Operations Cap'),
        desc: uiText('本机常驻服务跨所有项目的总并行上限（1–64），控制整个核心程序允许同时运行的任务总数。', 'Machine-wide active concurrency cap across all projects (1–64).'),
        type: 'number',
      },
      review_default: {
        title: uiText('独立外审默认策略', 'Independent Review Default'),
        desc: uiText('required：强制要求独立外审；when_configured：外审席位池有可用审核器时自动执行；disabled：默认关闭外审。', 'required: mandatory independent review; when_configured: review whenever external pool has an enabled seat; disabled: off by default.'),
        type: 'select',
        options: [
          ['required', uiText('强制要求独立外审 (required)', 'Required (required)')],
          ['when_configured', uiText('配置外审时执行 (when_configured)', 'When Configured (when_configured)')],
          ['disabled', uiText('关闭默认外审 (disabled)', 'Disabled (disabled)')],
        ],
      },
      login_startup: {
        title: uiText('登录自启常驻服务', 'Start Service on Login'),
        desc: uiText('预留配置：控制登录 macOS 后是否自动拉起本机常驻服务（当前版本尚未自动挂载系统 LaunchAgent 开机项，仅保存偏好，系统重启后需手动启动服务）。', 'Reserved preference: controls starting the local daemon at macOS login (system LaunchAgent registration is not yet mounted in this build; manual start is still required after reboot).'),
        type: 'select',
        options: [['disabled', uiText('关闭 (disabled)', 'Disabled (disabled)')], ['enabled', uiText('启用 (enabled)', 'Enabled (enabled)')]],
      },
      design_content_languages: {
        title: uiText('设计内容原子双语要求', 'Atomic Bilingual Plan Policy'),
        desc: uiText('设为 en+zh-CN 时，里程碑/包/卡必须将英文与中文作为一个原子整体一并完成，缺任一项均拒绝批准。', 'When set to en+zh-CN, milestone, every package, and every card must complete both English and Chinese atomically before approval.'),
        type: 'select',
        options: [
          ['en', uiText('English（仅英文基准 en）', 'English Only (en)')],
          ['en+zh-CN', uiText('简体中文（原子双语 en + zh-CN）', 'Simplified Chinese (Atomic en + zh-CN)')],
        ],
      },
    };
    return map[key] || { title: key, desc: '', type: 'text' };
  }

  function formatSettingDefaultValue(key, raw) {
    if (key === 'design_content_languages') {
      return raw === 'en+zh-CN'
        ? uiText('简体中文（原子双语 en + zh-CN）', 'Simplified Chinese (en + zh-CN)')
        : uiText('English（仅英文基准 en）', 'English Only (en)');
    }
    if (key === 'review_default') {
      if (raw === 'required' || raw === 'strict') return uiText('强制要求独立外审 (required)', 'Required (required)');
      if (raw === 'when_configured' || raw === 'standard') return uiText('配置外审时执行 (when_configured)', 'When Configured (when_configured)');
      if (raw === 'disabled' || raw === 'off') return uiText('关闭默认外审 (disabled)', 'Disabled (disabled)');
    }
    if (key === 'login_startup') {
      return raw === 'enabled' ? uiText('启用 (enabled)', 'Enabled (enabled)') : uiText('关闭 (disabled)', 'Disabled (disabled)');
    }
    return String(raw ?? '—');
  }

  function renderSeatsSection(mode, st) {
    const isMachine = mode === 'machine';
    const sk = isMachine ? MACHINE_DRAFT_KEY : state.selectedProjectId;
    const matrix = state.roleSeatDrafts[sk] || normalizeRoleSeatMatrix(st.role_seats);
    const roleDirty = Boolean(state.roleSeatDirty[sk]);
    const roleOrigin = isMachine ? 'machine' : ((st.role_seats && st.role_seats.origin) || 'inherited');
    const extList = state.externalPoolDrafts[sk] || (
      isMachine
        ? (st.external_reviewer_pool || []).map(normalizeExternalSeat)
        : mergeProjectExternalRoster(
            st.global_external_reviewer_pool || st.external_reviewer_pool || [],
            st.external_reviewer_pool || [],
            st.external_reviewer_pool_origin === 'project_override',
          )
    );
    const extDirty = Boolean(state.externalPoolDirty[sk]) || Boolean(state.poolPolicyDirty[sk]);
    const extOrigin = isMachine ? 'machine' : (st.external_reviewer_pool_origin || 'inherited');
    const poolPolicy = state.poolPolicyDrafts[sk] || normalizePoolPolicy(st.review_pool_policy);
    const anyDirty = roleDirty || extDirty;
    const anyOverride = !isMachine && (roleOrigin === 'project_override' || extOrigin === 'project_override');
    const expanded = isMachine || anyOverride || anyDirty || Boolean(state.projectSeatsExpanded[sk]);
    const enabledExtList = extList.filter(r => r.enabled);
    const enabledExtCount = enabledExtList.length;
    const addD = state.addSeatDraft;
    const presets = st.host_presets || {};
    const hostOrder = ['codex', 'claude', 'agy', 'opencode', 'grokbuild'];
    const workerAdapters = getAdapterCatalog().filter(a => a.role_kind === 'worker').map(a => a.adapter_id);
    const reviewerAdapters = getAdapterCatalog().filter(a => a.role_kind === 'reviewer' || a.role_kind === 'both').map(a => a.adapter_id);
    const roleDefs = [
      { key: 'coordinator', title: uiText('主持席位', 'Coordinator'), desc: uiText('架构讨论、拆卡、计划冻结与推进主持', 'Architecture, decomposition & progress coordination'), adapters: workerAdapters },
      { key: 'implementation', title: uiText('实现席位', 'Implementation'), desc: uiText('普通任务卡隔离编码实现', 'Isolated coding for standard cards'), adapters: workerAdapters },
      { key: 'repair', title: uiText('修复席位', 'Repair'), desc: uiText('单测或验收检查失败后的常规返修', 'Standard repair after check failures'), adapters: workerAdapters },
      { key: 'complex_repair', title: uiText('复杂修复席位', 'Complex Repair'), desc: uiText('复杂卡与多轮疑难故障深度返修', 'Deep repair for complex cards & multi-round faults'), adapters: workerAdapters },
      { key: 'internal_review', title: uiText('内审席位', 'Internal Review'), desc: uiText('检查通过后自动执行的宿主独立只读复核（流程标配，默认配均衡档位模型）', 'Always-on isolated read-only review after checks pass (standard step, balanced model by default)'), adapters: reviewerAdapters },
    ];
    const seatScopeTitle = isMachine
      ? uiText('本机默认宿主与全席位模板（主持 / 实现 / 修复 / 复杂修复 / 内审 / 外审）', 'Machine Default Host & Full 6-Role Seat Template')
      : uiText('本项目宿主与席位覆盖', 'Project Host & Seat Overrides');
    const seatScopeDesc = isMachine
      ? uiText('基础 5 席位（含常驻只读内审）为流程标配，无需开关；跨家族外审默认关闭，可在下方外审目录中按需勾选叠加并配置全局审核标签。', 'The 5 core roles (including always-on read-only internal review) are standard and always active; cross-family external reviewers default to off and can be enabled on demand below.')
      : uiText('未自定义时直接继承本机全局模板；基础 5 席位（含常驻只读内审）始终开启，跨家族外审可从全局已维护的 CLI 目录中按需勾选定制。', 'Inherits the machine global template by default; all 5 core roles (including always-on internal review) stay active, while cross-family external reviewers are optional from the global catalog.');
    const modeBadge = isMachine
      ? \`<span class="badge accent">\${esc(uiText('本机全局默认模板', 'Machine Global Template'))}</span>\`
      : \`<span class="badge \${roleOrigin === 'project_override' ? 'accent' : ''}">\${esc(roleOrigin === 'project_override' ? uiText('自定义模式（项目覆盖）', 'Custom (Project Override)') : uiText('默认模式（继承本机模板）', 'Default (Inherited)'))}</span>\`;
    const extBadge = isMachine
      ? \`<span class="badge accent">\${esc(uiText('全局外审目录', 'Global Reviewer Catalog'))}</span>\`
      : \`<span class="badge \${extOrigin === 'project_override' ? 'accent' : ''}">\${esc(extOrigin === 'project_override' ? uiText('自定义模式（项目覆盖）', 'Custom (Project Override)') : uiText('默认模式（继承本机模板）', 'Default (Inherited)'))}</span>\`;
    const extStatusBadge = enabledExtCount === 0
      ? \`<span class="badge">\${esc(uiText('无外审（0/' + extList.length + ' 已启用）', 'No External Review (0/' + extList.length + ')'))}</span>\`
      : \`<span class="badge ok">\${esc(uiText('已启用 ' + enabledExtCount + '/' + extList.length, enabledExtCount + '/' + extList.length + ' enabled'))}</span>\`;

    if (!isMachine && !expanded) {
      const hostMeta = presets[matrix.primary_host] || { label: matrix.primary_host, label_zh: matrix.primary_host };
      const hostLabel = isZh() ? (hostMeta.label_zh || hostMeta.label) : hostMeta.label;
      const implSeat = matrix.seats.implementation || {};
      const complexSeat = matrix.seats.complex_repair || {};
      const intSeat = matrix.seats.internal_review || {};
      const extSummaryText = enabledExtCount === 0
        ? uiText('无外审（跟随全局默认）', 'No External Review (Inherited)')
        : enabledExtList.map(r => r.label).join(' · ');
      return \`
        <section class="card review-seats-section" id="sec-seat-pool">
          <div class="row-between">
            <div>
              <h2>\${esc(seatScopeTitle)}</h2>
              <p class="muted small">\${esc(seatScopeDesc)}</p>
            </div>
            \${modeBadge}
          </div>
          \${state.reviewSeatNotice ? \`<div class="notice-box mt-8">\${esc(state.reviewSeatNotice)}</div>\` : ''}
          \${state.reviewSeatError ? \`<div class="error-box mt-8">\${esc(state.reviewSeatError)}</div>\` : ''}
          <div class="grid-3 mt-12">
            <div class="stat-box">
              <span class="muted small">\${esc(uiText('当前继承宿主与核心模型', 'Inherited Host & Core Models'))}</span>
              <strong>\${esc(hostLabel)}</strong>
              <span class="muted small">\${esc(uiText('实现：', 'Impl: '))}\${esc(implSeat.model_id || 'CLI default')} · \${esc(uiText('复杂修复：', 'Complex: '))}\${esc(complexSeat.model_id || 'CLI default')}</span>
            </div>
            <div class="stat-box">
              <span class="muted small">\${esc(uiText('宿主独立内审（流程标配）', 'Internal Review (Always On)'))}</span>
              <strong>\${esc(uiText('常驻开启', 'Always On'))}</strong>
              <span class="muted small">\${esc(intSeat.adapter_id || '—')} · \${esc(intSeat.model_id || 'CLI default')}</span>
            </div>
            <div class="stat-box" id="sec-external-pool">
              <span class="muted small">\${esc(uiText('第三方独立外审', 'External Reviewers'))}</span>
              <strong>\${esc(enabledExtCount === 0 ? uiText('无外审', 'None') : uiText('已启用 ' + enabledExtCount + ' 个席位', enabledExtCount + ' Enabled'))}</strong>
              <span class="muted small">\${esc(extSummaryText)}</span>
            </div>
          </div>
          <div class="setting-actions mt-12">
            <button type="button" class="btn sm" id="btn-customize-project-seats">\${esc(uiText('自定义本项目席位与外审', 'Customize Project Seats & Reviewers'))}</button>
            <button type="button" class="btn sm" data-open-global-settings="seat-pool">⚙ \${esc(uiText('前往本机全局修改默认模板 →', 'Edit Global Default Template →'))}</button>
          </div>
        </section>
      \`;
    }

    return \`
      <section class="card review-seats-section" id="sec-seat-pool">
        <div class="row-between">
          <div>
            <h2>\${esc(seatScopeTitle)}</h2>
            <p class="muted small">\${esc(seatScopeDesc)}</p>
          </div>
          \${!isMachine && !anyOverride && !anyDirty ? \`<button type="button" class="btn sm" id="btn-collapse-project-seats">\${esc(uiText('收起为继承摘要', 'Collapse to Inherited Summary'))}</button>\` : ''}
        </div>
        \${state.reviewSeatNotice ? \`<div class="notice-box mt-8">\${esc(state.reviewSeatNotice)}</div>\` : ''}
        \${state.reviewSeatError ? \`<div class="error-box mt-8">\${esc(state.reviewSeatError)}</div>\` : ''}

        <div class="detail-section">
          <div class="row-between">
            <div class="controls">
              <h3>\${esc(uiText('1. 选择默认宿主（切换后自动生成默认席位）', '1. Primary Host (Auto-Applies Default Seat Preset)'))}</h3>
              \${modeBadge}
              \${roleDirty ? \`<span class="badge warn">\${esc(uiText('有未保存修改', 'Unsaved edits'))}</span>\` : ''}
            </div>
            <button class="btn sm" data-apply-host-preset="\${esc(matrix.primary_host)}">\${esc(uiText('按当前宿主重置默认席位', 'Reset to Selected Host Defaults'))}</button>
          </div>
          <div class="host-preset-grid">
            \${hostOrder.map(hid => {
              const pr = presets[hid] || { label: hid, label_zh: hid, description: '', description_zh: '' };
              const isAct = matrix.primary_host === hid;
              return \`
                <button type="button" class="host-card \${isAct ? 'active' : ''}" data-select-host="\${esc(hid)}">
                  <div class="row-between">
                    <span class="host-card-title">\${esc(isZh() ? (pr.label_zh || pr.label) : pr.label)}</span>
                    \${isAct ? \`<span class="badge accent">\${esc(uiText('当前宿主', 'Active Host'))}</span>\` : ''}
                  </div>
                  <div class="host-card-desc">\${esc(isZh() ? (pr.description_zh || pr.description) : pr.description)}</div>
                </button>
              \`;
            }).join('')}
          </div>
        </div>

        <div class="detail-section">
          <div class="row-between">
            <h3>\${esc(uiText('2. 基础 5 席位配置（主持 / 实现 / 修复 / 复杂修复 / 常驻内审）', '2. Core 5 Seats (Coordinator / Implementation / Repair / Complex Repair / Always-On Internal Review)'))}</h3>
            <span class="muted small">\${esc(uiText('切换 CLI 适配器会自动联动该家族模型列表（如 AGY → Gemini）', 'Changing CLI adapter automatically updates its linked model catalog'))}</span>
          </div>
          <table class="kv role-table mt-8">
            <thead>
              <tr>
                <th>\${esc(uiText('席位角色', 'Role'))}</th>
                <th>\${esc(uiText('CLI 适配器', 'CLI Adapter'))}</th>
                <th>\${esc(uiText('模型（随 CLI 联动）', 'Linked Model'))}</th>
                <th>\${esc(uiText('推理档位', 'Reasoning'))}</th>
              </tr>
            </thead>
            <tbody>
              \${roleDefs.map(rd => {
                const seat = matrix.seats[rd.key];
                return \`
                  <tr data-role-row="\${esc(rd.key)}">
                    <td>
                      <strong>\${esc(rd.title)}</strong>
                      <div class="muted small">\${esc(rd.desc)}</div>
                    </td>
                    <td>
                      <select class="field-input" data-role-field="adapter_id" data-role-key="\${esc(rd.key)}">
                        \${rd.adapters.map(aid => {
                          const am = findAdapterMeta(aid);
                          const lbl = am ? (isZh() ? am.label_zh : am.label) : aid;
                          return \`<option value="\${esc(aid)}" \${seat.adapter_id === aid ? 'selected' : ''}>\${esc(lbl)} (\${esc(aid)})</option>\`;
                        }).join('')}
                      </select>
                    </td>
                    <td>
                      \${renderLinkedModelControl(
                        seat.adapter_id,
                        seat.model_id,
                        seat.model_custom,
                        'data-role-model-select="' + esc(rd.key) + '"',
                        'data-role-field="model_id" data-role-key="' + esc(rd.key) + '"',
                      )}
                    </td>
                    <td>
                      \${renderLinkedEffortControl(
                        seat.adapter_id,
                        seat.model_id,
                        seat.reasoning_effort,
                        'data-role-field="reasoning_effort" data-role-key="' + esc(rd.key) + '"',
                      )}
                    </td>
                  </tr>
                \`;
              }).join('')}
            </tbody>
          </table>
          \${(!isMachine && anyOverride) ? \`
            <div class="setting-actions mt-12">
              <button type="button" class="btn sm" data-reset-seat="all_seats">\${esc(uiText('恢复继承本机默认', 'Reset to Inherit Machine Default'))}</button>
            </div>
          \` : ''}
        </div>

        <div class="detail-section" id="sec-external-pool">
          <div class="row-between">
            <div class="controls">
              <h3>\${esc(isMachine
                ? uiText('3. 全局外审席位配置（按需新建，默认无外审）', '3. Global External Reviewer Seats (User-Created, Off by Default)')
                : uiText('3. 本项目外审席位选择（从全局已建席位中勾选）', '3. Project External Reviewer Selection (From Global Seats)'))}</h3>
              \${extStatusBadge}
              \${extBadge}
              \${extDirty ? \`<span class="badge warn">\${esc(uiText('有未保存修改', 'Unsaved edits'))}</span>\` : ''}
            </div>
            <div class="setting-actions">
              \${isMachine
                ? \`
                  <button type="button" class="btn sm" id="btn-focus-add-ext">\${esc(uiText('+ 新建外审席位', '+ New External Reviewer'))}</button>
                  <button type="button" class="btn sm danger-soft" id="btn-clear-ext-pool" \${extList.length === 0 ? 'disabled' : ''}>\${esc(uiText('清空外审席位', 'Clear All'))}</button>
                \`
                : \`
                  <button type="button" class="btn sm" data-open-global-settings="external-pool">⚙ \${esc(uiText('前往全局新建或管理外审席位 →', 'Manage Global Reviewers →'))}</button>
                  <button type="button" class="btn sm danger-soft" id="btn-disable-all-proj-ext" \${enabledExtCount === 0 ? 'disabled' : ''}>\${esc(uiText('本项目不用外审', 'Disable External Review'))}</button>
                \`}
            </div>
          </div>

          <div class="grid-2 mt-8">
            <div class="stat-box">
              <span class="muted small">\${esc(uiText('席位池调度策略', 'Pool Selection Strategy'))}</span>
              <select id="pool-strategy-select" class="field-input mt-8">
                <option value="priority" \${poolPolicy.strategy === 'priority' ? 'selected' : ''}>\${esc(uiText('标签优先级（命中最高优先级标签优先）', 'Tag Priority (highest priority match first)'))}</option>
                <option value="round_robin" \${poolPolicy.strategy === 'round_robin' ? 'selected' : ''}>\${esc(uiText('全池轮换（按实际调用轮询）', 'Round Robin (rotate across enabled seats)'))}</option>
              </select>
            </div>
            \${isMachine
              ? \`
                <div class="stat-box">
                  <span class="muted small">\${esc(uiText('全局审核标签词表管理（全项目共享）', 'Global Review Tags Dictionary (Shared)'))}</span>
                  <div class="setting-actions mt-8">
                    <button type="button" class="btn sm" id="btn-add-recommended-tags">\${esc(uiText('加载 5 个推荐标签', 'Load 5 Recommended Tags'))}</button>
                    <button type="button" class="btn sm" id="btn-add-review-tag">\${esc(uiText('+ 添加自定义标签', '+ Add Custom Tag'))}</button>
                  </div>
                </div>
              \`
              : \`
                <div class="stat-box">
                  <span class="muted small">\${esc(uiText('审核标签词表（继承自本机全局）', 'Review Tags Dictionary (From Global)'))}</span>
                  <div class="chip-list mt-8">
                    \${(poolPolicy.tags || []).length > 0
                      ? (poolPolicy.tags || []).map(tg => \`<span class="path-chip ro">\${esc(tg.name || tg.tag_id)}</span>\`).join('')
                      : \`<span class="muted small">\${esc(uiText('全局尚未定义审核标签', 'No global tags defined'))}</span>\`}
                  </div>
                  <span class="muted small">\${esc(uiText('下方可直接为本项目席位勾选标签；增删标签定义请前往本机全局设置。', 'Assign tags to project seats below; edit tag definitions in Global Settings.'))}</span>
                </div>
              \`}
          </div>

          \${isMachine ? \`
            <details class="muted-fold mt-8" id="review-tag-defs" data-fold-key="review-tag-defs" \${state.openFolds.has('review-tag-defs') ? 'open' : ''}>
              <summary>\${esc(uiText('全局审核标签定义 (' + (poolPolicy.tags || []).length + ')', 'Global Review Tag Definitions (' + (poolPolicy.tags || []).length + ')'))}</summary>
              <div class="tag-grid">
                \${(poolPolicy.tags || []).map((tg, tIdx) => \`
                  <div class="tag-card" data-tag-row="\${tIdx}">
                    <div class="row-between">
                      <code class="locator">\${esc(tg.tag_id)}</code>
                      <button type="button" class="btn sm danger-soft" data-tag-remove="\${tIdx}">\${esc(uiText('移除', 'Remove'))}</button>
                    </div>
                    <div class="grid-2">
                      <div class="field-stack">
                        <label>\${esc(uiText('标签名称', 'Tag Name'))}</label>
                        <input class="field-input" type="text" data-tag-field="name" data-tag-idx="\${tIdx}" value="\${esc(tg.name)}" />
                      </div>
                      <div class="field-stack">
                        <label>\${esc(uiText('优先级（越小越先）', 'Priority'))}</label>
                        <input class="field-input" type="number" min="1" max="999" step="1" data-tag-field="priority" data-tag-idx="\${tIdx}" value="\${esc(tg.priority)}" />
                      </div>
                    </div>
                    <div class="field-stack">
                      <label>\${esc(uiText('匹配范围描述', 'Scope Description'))}</label>
                      <input class="field-input" type="text" data-tag-field="description" data-tag-idx="\${tIdx}" value="\${esc(tg.description)}" />
                    </div>
                  </div>
                \`).join('')}
              </div>
            </details>
          \` : ''}

          \${extList.length === 0
            ? (isMachine
                ? \`<div class="stat-box mt-8"><div class="row-between"><span class="muted">\${esc(uiText('暂未新建外审席位（当前仅执行常驻宿主内审）。如需跨家族独立外审，请点击右侧「+ 新建外审席位」弹窗创建。', 'No external reviewer seats created yet (always-on internal review only). Click "+ New External Reviewer" to create one.'))}</span><button type="button" class="btn sm" data-open-add-ext-modal="1">\${esc(uiText('+ 新建外审席位', '+ New External Reviewer'))}</button></div></div>\`
                : \`<div class="stat-box mt-8"><span class="muted">\${esc(uiText('全局暂未新建外审席位，本项目当前仅执行常驻宿主内审。如需外审，请先前往「本机全局设置」新建外审席位。', 'No global external reviewer seats configured yet (internal review only). Create seats in Global Settings first.'))}</span><div class="mt-8"><button type="button" class="btn sm" data-open-global-settings="external-pool">⚙ \${esc(uiText('前往全局新建外审席位', 'Create Reviewer Seats in Global Settings'))}</button></div></div>\`)
            : extList.map((r, idx) => {
              const advFoldKey = 'ext-adv-' + r.seat_id;
              return \`
              <div class="pool-seat-card \${r.enabled ? '' : 'seat-disabled'}" data-ext-row="\${idx}">
                <div class="row-between">
                  <div class="controls">
                    <label class="toggle-label">
                      <input type="checkbox" data-ext-field="enabled" data-ext-idx="\${idx}" \${r.enabled ? 'checked' : ''} />
                      <strong>\${esc(r.label)}</strong>
                    </label>
                    <span class="badge">\${esc(r.adapter_id)}</span>
                    <span class="badge \${statusBadgeClass(r.status)}">\${esc(statusLabel(r.status))}</span>
                  </div>
                  <div class="setting-actions">
                    <button type="button" class="btn sm" data-ext-move-up="\${idx}" \${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="btn sm" data-ext-move-down="\${idx}" \${idx === extList.length - 1 ? 'disabled' : ''}>↓</button>
                    \${isMachine ? \`<button type="button" class="btn sm danger-soft" data-ext-remove="\${idx}">\${esc(uiText('移除', 'Remove'))}</button>\` : ''}
                  </div>
                </div>
                <div class="pool-seat-fields">
                  \${isMachine ? \`
                    <div class="field-stack">
                      <label>\${esc(uiText('CLI 适配器', 'CLI Adapter'))}</label>
                      <select class="field-input" data-ext-field="adapter_id" data-ext-idx="\${idx}">
                        \${(() => {
                          const reviewerIds = getAdapterCatalog().filter(a => a.role_kind === 'reviewer').map(a => a.adapter_id);
                          const opts = reviewerIds.includes(r.adapter_id) ? reviewerIds : reviewerIds.concat([r.adapter_id]);
                          return opts.map(aid => {
                            const am = findAdapterMeta(aid);
                            const lbl = am ? (isZh() ? am.label_zh : am.label) : aid;
                            return \`<option value="\${esc(aid)}" \${r.adapter_id === aid ? 'selected' : ''}>\${esc(lbl)} (\${esc(aid)})</option>\`;
                          }).join('');
                        })()}
                      </select>
                    </div>
                  \` : ''}
                  <div class="field-stack">
                    <label>\${esc(uiText('模型（随 CLI 联动）', 'Linked Model'))}</label>
                    \${renderLinkedModelControl(
                      r.adapter_id,
                      r.model_id,
                      r.model_custom,
                      'data-ext-model-select="' + idx + '"',
                      'data-ext-field="model_id" data-ext-idx="' + idx + '"',
                    )}
                  </div>
                  <div class="field-stack">
                    <label>\${esc(uiText('思考等级（随 CLI/模型联动）', 'Reasoning Effort'))}</label>
                    \${renderLinkedEffortControl(
                      r.adapter_id,
                      r.model_id,
                      r.reasoning_effort,
                      'data-ext-field="reasoning_effort" data-ext-idx="' + idx + '"',
                    )}
                  </div>
                  \${isMachine ? \`
                    <div class="field-stack">
                      <label>\${esc(uiText('显示名称', 'Display Name'))}</label>
                      <input class="field-input" type="text" data-ext-field="label" data-ext-idx="\${idx}" value="\${esc(r.label)}" />
                    </div>
                  \` : \`
                    <div class="field-stack">
                      <label>\${esc(uiText('优先级（越小越先）', 'Priority (lower first)'))}</label>
                      <input class="field-input" type="number" min="1" max="999" step="1" data-ext-field="priority" data-ext-idx="\${idx}" value="\${esc(r.priority)}" />
                    </div>
                  \`}
                </div>
                \${isMachine ? \`
                  <details class="muted-fold" data-fold-key="\${esc(advFoldKey)}" \${state.openFolds.has(advFoldKey) ? 'open' : ''}>
                    <summary>\${esc(uiText('高级选项（优先级 ' + r.priority + ' · ' + statusLabel(r.status) + '）', 'Advanced (Priority ' + r.priority + ' · ' + statusLabel(r.status) + ')'))}</summary>
                    <div class="pool-seat-fields mt-8">
                      <div class="field-stack">
                        <label>\${esc(uiText('优先级（越小越先）', 'Priority (lower first)'))}</label>
                        <input class="field-input" type="number" min="1" max="999" step="1" data-ext-field="priority" data-ext-idx="\${idx}" value="\${esc(r.priority)}" />
                      </div>
                      <div class="field-stack">
                        <label>\${esc(uiText('状态', 'Status'))}</label>
                        <select class="field-input" data-ext-field="status" data-ext-idx="\${idx}">
                          <option value="available" \${r.status === 'available' || r.status === 'activated' ? 'selected' : ''}>\${esc(statusLabel('available'))}</option>
                          <option value="disabled" \${r.status === 'disabled' ? 'selected' : ''}>\${esc(statusLabel('disabled'))}</option>
                          <option value="parked" \${r.status === 'parked' ? 'selected' : ''}>\${esc(statusLabel('parked'))}</option>
                          <option value="unverified" \${r.status === 'unverified' ? 'selected' : ''}>\${esc(statusLabel('unverified'))}</option>
                        </select>
                      </div>
                      <div class="field-stack">
                        <label>\${esc(uiText('适用范围（逗号分隔）', 'Purposes (comma-sep)'))}</label>
                        <input class="field-input" type="text" data-ext-field="purposes" data-ext-idx="\${idx}" value="\${esc(r.purposes)}" />
                      </div>
                    </div>
                  </details>
                \` : ''}
                \${(poolPolicy.tags || []).length > 0 ? \`
                  <div class="seat-tag-checks">
                    <span class="muted small">\${esc(uiText('负责标签：', 'Assigned Tags:'))}</span>
                    \${(poolPolicy.tags || []).map(tg => \`
                      <label class="seat-tag-chip">
                        <input type="checkbox" data-ext-tag-idx="\${idx}" value="\${esc(tg.tag_id)}" \${Array.isArray(r.tags) && r.tags.includes(tg.tag_id) ? 'checked' : ''} />
                        <span>\${esc(tg.name || tg.tag_id)}</span>
                      </label>
                    \`).join('')}
                  </div>
                \` : ''}
              </div>
            \`;
            }).join('')}

          \${(!isMachine && extOrigin === 'project_override') ? \`
            <div class="setting-actions mt-12">
              <button type="button" class="btn sm" data-reset-seat="external_reviewer_pool">\${esc(t('ui.settings.reset_inherit'))}</button>
            </div>
          \` : ''}
        </div>
      </section>
    \`;
  }

  function renderAddExternalSeatModal(st) {
    if (!state.addSeatModalOpen || !isGlobalSettingsView() || !st) return '';
    const addD = state.addSeatDraft;
    const poolPolicy = state.poolPolicyDrafts[MACHINE_DRAFT_KEY] || normalizePoolPolicy(st.review_pool_policy);
    const modalTags = Array.isArray(poolPolicy.tags) ? poolPolicy.tags : [];
    const selectedTags = Array.isArray(addD.tags) ? addD.tags : [];
    return \`
      <div class="modal-backdrop" id="add-ext-seat-modal" role="dialog" aria-modal="true" aria-labelledby="add-ext-modal-title">
        <div class="modal-dialog" data-stop-prop="1">
          <div class="modal-head">
            <div>
              <h3 id="add-ext-modal-title">\${esc(uiText('新建外审席位', 'Create External Reviewer Seat'))}</h3>
              <p class="muted small">\${esc(uiText('选择本机 CLI、模型、思考等级及负责标签；添加后会加入外审列表，并在卡片上支持随时修改。', 'Choose local CLI, model, reasoning effort, and assigned review tags. Added seats remain editable anytime.'))}</p>
            </div>
            <button type="button" class="btn sm" id="btn-close-add-ext-modal" aria-label="\${esc(uiText('关闭弹窗', 'Close dialog'))}">×</button>
          </div>
          \${state.reviewSeatError ? \`<div class="error-box">\${esc(state.reviewSeatError)}</div>\` : ''}
          <div class="modal-grid">
            <div class="field-stack">
              <label>\${esc(uiText('CLI 适配器', 'CLI Adapter'))}</label>
              <select class="field-input" id="add-ext-preset">
                <option value="claude-cli-reviewer" \${addD.preset === 'claude-cli-reviewer' ? 'selected' : ''}>Claude Code CLI (claude-cli-reviewer)</option>
                <option value="codex-cli-reviewer" \${addD.preset === 'codex-cli-reviewer' ? 'selected' : ''}>Codex CLI (codex-cli-reviewer)</option>
                <option value="agy-reviewer" \${addD.preset === 'agy-reviewer' ? 'selected' : ''}>Antigravity (AGY) CLI (agy-reviewer)</option>
                <option value="grok-cli-reviewer" \${addD.preset === 'grok-cli-reviewer' ? 'selected' : ''}>Grok CLI (grok-cli-reviewer)</option>
                <option value="opencode-cli-reviewer" \${addD.preset === 'opencode-cli-reviewer' ? 'selected' : ''}>OpenCode CLI (opencode-cli-reviewer)</option>
                \${getAdapterCatalog()
                  .filter(a => a.role_kind === 'reviewer' && !['claude-cli-reviewer', 'codex-cli-reviewer', 'agy-reviewer', 'grok-cli-reviewer', 'opencode-cli-reviewer'].includes(a.adapter_id))
                  .map(a => \`<option value="\${esc(a.adapter_id)}" \${addD.preset === a.adapter_id ? 'selected' : ''}>\${esc((isZh() ? a.label_zh : a.label) + ' (' + a.adapter_id + ')')}</option>\`)
                  .join('')}
                <option value="custom" \${addD.preset === 'custom' ? 'selected' : ''}>\${esc(uiText('自定义 CLI 适配器…', 'Custom CLI Adapter…'))}</option>
              </select>
            </div>
            \${addD.preset === 'custom' ? \`
              <div class="field-stack">
                <label>\${esc(uiText('自定义适配器 ID', 'Custom Adapter ID'))}</label>
                <input class="field-input" type="text" data-add-ext="adapter_id" value="\${esc(addD.adapter_id)}" placeholder="my-cli-reviewer" />
              </div>
            \` : ''}
            <div class="field-stack">
              <label>\${esc(uiText('模型（随 CLI 联动）', 'Linked Model'))}</label>
              \${renderLinkedModelControl(
                addD.adapter_id,
                addD.model_id,
                addD.model_custom,
                'id="add-ext-model-select"',
                'data-add-ext="model_id"',
              )}
            </div>
            <div class="field-stack">
              <label>\${esc(uiText('思考等级（随 CLI/模型联动）', 'Reasoning Effort'))}</label>
              \${renderLinkedEffortControl(
                addD.adapter_id,
                addD.model_id,
                addD.reasoning_effort,
                'id="add-ext-reasoning-select"',
              )}
            </div>
            <div class="field-stack">
              <label>\${esc(uiText('显示名称（可选）', 'Display Name (Optional)'))}</label>
              <input class="field-input" type="text" data-add-ext="label" value="\${esc(addD.label)}" placeholder="\${esc(uiText('留空则自动按 CLI 与模型命名', 'Auto-named from CLI & model if blank'))}" />
            </div>
          </div>
          \${modalTags.length > 0 ? \`
            <div class="seat-tag-checks">
              <span class="muted small">\${esc(uiText('负责标签（可选，建完后也可在卡片上随时增改）：', 'Assigned Tags (optional, editable anytime on card):'))}</span>
              \${modalTags.map(tg => \`
                <label class="seat-tag-chip">
                  <input type="checkbox" data-add-ext-tag="\${esc(tg.tag_id)}" value="\${esc(tg.tag_id)}" \${selectedTags.includes(tg.tag_id) ? 'checked' : ''} />
                  <span>\${esc(tg.name || tg.tag_id)}</span>
                </label>
              \`).join('')}
            </div>
          \` : ''}
          <div class="modal-footer">
            <span class="muted small">\${esc(uiText('添加后请点击页面底部「保存全局设置」持久化生效', 'After adding, click "Save Global Settings" at the bottom to persist'))}</span>
            <div class="setting-actions">
              <button type="button" class="btn" id="btn-cancel-add-ext-modal">\${esc(uiText('取消', 'Cancel'))}</button>
              <button type="button" class="btn primary" id="btn-add-ext-seat">\${esc(uiText('确认添加外审席位', 'Add External Reviewer Seat'))}</button>
            </div>
          </div>
        </div>
      </div>
    \`;
  }

  function cliFamilyKeyForAdapter(adapterId) {
    const id = String(adapterId || '').toLowerCase();
    if (id.startsWith('codex')) return 'codex';
    if (id.startsWith('agy')) return 'agy';
    if (id.startsWith('claude')) return 'claude';
    if (id.startsWith('opencode')) return 'opencode';
    if (id.startsWith('grok')) return 'grok';
    return id || 'other';
  }

  function cliFamilyDisplayName(family, fallbackId) {
    if (family === 'codex') return 'Codex CLI';
    if (family === 'agy') return 'Antigravity (AGY) CLI';
    if (family === 'claude') return 'Claude Code CLI';
    if (family === 'opencode') return 'OpenCode CLI';
    if (family === 'grok') return 'Grok Build (Grok) CLI';
    const meta = findAdapterMeta(fallbackId);
    return meta ? (isZh() ? meta.label_zh : meta.label) : fallbackId;
  }

  function renderCliInventorySection(st) {
    const capReports = Array.isArray(st.capability_reports) ? st.capability_reports : [];
    const cliObs = (state.cliInventory && Array.isArray(state.cliInventory.observations)) ? state.cliInventory.observations : [];
    const probingAll = state.adapterProbeBusy && state.adapterProbeTarget === '__all__';

    // Group Worker + Reviewer adapter reports by CLI tool family so each installed CLI renders as ONE clean card!
    const familyOrder = ['agy', 'codex', 'claude', 'opencode', 'grok'];
    const familyMap = new Map();
    for (const cap of capReports) {
      const probe = cap.probe || cap;
      const aid = cap.adapter_id || probe.adapter_id || cap.id || 'adapter';
      const fam = cliFamilyKeyForAdapter(aid);
      if (!familyMap.has(fam)) familyMap.set(fam, []);
      familyMap.get(fam).push({ cap, probe, ev: cap.evaluation || {}, aid });
    }
    const groupedFamilies = [...familyMap.entries()].sort((a, b) => {
      const ia = familyOrder.indexOf(a[0]);
      const ib = familyOrder.indexOf(b[0]);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a[0].localeCompare(b[0]);
    });

    return \`
      <section class="card cli-inventory-section" id="sec-cli-inventory">
        <div class="row-between">
          <div>
            <h2>\${esc(t('ui.settings.cli_inventory'))}</h2>
            <p class="muted small">\${esc(uiText('零模型调用探测 · 检测本机 CLI 安装状态与资质的同时，自动带出各 CLI 的最新模型列表与思考等级并持久化缓存，后续添加或调整席位自动生效。', 'Zero model calls · probes local CLI readiness and automatically discovers each CLI’s live models & reasoning effort levels for all seat dropdowns.'))}</p>
          </div>
          <button type="button" class="btn sm" id="btn-probe-all-adapters" \${state.adapterProbeBusy ? 'disabled' : ''}>\${esc(probingAll ? uiText('检测中…', 'Probing…') : uiText('重新检测全部 CLI', 'Probe All Local CLIs'))}</button>
        </div>
        \${state.adapterProbeNotice ? \`<div class="notice-box mt-8">\${esc(state.adapterProbeNotice)}</div>\` : ''}
        \${state.adapterProbeError ? \`<div class="error-box mt-8">\${esc(state.adapterProbeError)}</div>\` : ''}
        \${groupedFamilies.length === 0
          ? \`<div class="stat-box mt-8"><span class="muted">\${esc(uiText('尚未获取本机 CLI 检测快照，点击右上角「重新检测全部 CLI」立即执行零额度探测。', 'No local CLI probe snapshot yet. Click "Probe All Local CLIs" above to run a zero-model-call check.'))}</span></div>\`
          : \`<div class="grid-2 mt-12">\${groupedFamilies.map(([fam, items]) => {
              const title = cliFamilyDisplayName(fam, items[0].aid);
              const allIds = items.map(x => x.aid);
              const probeSpec = allIds.join(',');
              const probingThis = state.adapterProbeBusy && state.adapterProbeTarget === probeSpec;
              const readyCount = items.filter(x => x.ev.execution_ready === true).length;
              const installedItem = items.find(x => x.probe.observed_version || x.probe.executable_path || x.probe.executable) || items[0];
              const ver = installedItem.probe.observed_version || null;
              const execPath = installedItem.probe.executable_path || installedItem.probe.executable || null;
              const anyInstalled = Boolean(ver || execPath || items.some(x => x.probe.available === true));
              const badgeCls = readyCount === items.length ? 'ok' : (readyCount > 0 || anyInstalled ? 'warn' : 'danger');
              const badgeText = readyCount === items.length
                ? uiText('全部就绪', 'Ready')
                : readyCount > 0
                  ? uiText('部分就绪 (' + readyCount + '/' + items.length + ')', 'Partial (' + readyCount + '/' + items.length + ')')
                  : (anyInstalled ? uiText('已安装 · 待核验', 'Installed · Unverified') : uiText('未安装 / 不可用', 'Unavailable'));
              const foldKey = 'cli-detail-' + fam;
              const catEntry = getAdapterCatalog().find(a => a && a.family === fam) || null;
              const catModels = (catEntry && Array.isArray(catEntry.models)) ? catEntry.models : [];
              const catEfforts = (catEntry && Array.isArray(catEntry.default_efforts)) ? catEntry.default_efforts : [];
              const disc = (catEntry && catEntry.discovery && typeof catEntry.discovery === 'object') ? catEntry.discovery : null;
              const issueNotes = [];
              for (const x of items) {
                if (x.ev.execution_ready === true) continue;
                const notes = Array.isArray(x.probe.notes) ? x.probe.notes : [];
                const primaryMsg = notes[0] || x.ev.reason || '';
                if (primaryMsg && !issueNotes.includes(primaryMsg)) issueNotes.push(primaryMsg);
              }
              return \`
              <div class="cap-card" data-cap-family="\${esc(fam)}">
                <div class="row-between">
                  <strong>\${esc(title)}</strong>
                  <div class="controls">
                    <span class="badge \${badgeCls}">\${esc(badgeText)}</span>
                    <button type="button" class="btn sm" data-probe-adapter="\${esc(probeSpec)}" \${state.adapterProbeBusy ? 'disabled' : ''}>\${esc(probingThis ? uiText('检测中…', 'Checking…') : uiText('检测', 'Probe'))}</button>
                  </div>
                </div>
                <div class="muted small">\${esc(uiText('版本：', 'Version: '))}<code>\${esc(ver || uiText('未检测到', 'not detected'))}</code></div>
                \${execPath ? \`<div class="launcher-path">\${esc(execPath)}</div>\` : ''}
                <div class="cap-role-list">
                  \${items.map(x => {
                    const isRev = x.aid.includes('reviewer');
                    const roleLbl = isRev ? uiText('审核端（只读）', 'Reviewer (Read-Only)') : uiText('执行端（写代码）', 'Worker (Execution)');
                    const rReady = x.ev.execution_ready === true;
                    const rHasBin = Boolean(x.probe.observed_version || x.probe.executable_path || x.probe.executable || x.probe.available);
                    const rCls = rReady ? 'ok' : (rHasBin ? 'warn' : 'danger');
                    const rText = rReady ? uiText('就绪', 'Ready') : (rHasBin ? uiText('受限 / 待核验', 'Restricted') : uiText('不可用', 'Unavailable'));
                    return \`
                      <div class="cap-role-row" data-cap-adapter="\${esc(x.aid)}">
                        <div class="controls">
                          <strong>\${esc(roleLbl)}</strong>
                          <code>\${esc(x.aid)}</code>
                        </div>
                        <span class="badge \${rCls}">\${esc(rText)}</span>
                      </div>
                    \`;
                  }).join('')}
                </div>
                \${catModels.length > 0 ? \`
                  <div class="cap-model-summary" data-cap-models-family="\${esc(fam)}">
                    <div class="row-between">
                      <span>\${esc(uiText('已同步模型：' + catModels.length + ' 个', 'Synced Models: ' + catModels.length))}\${catEntry && catEntry.default_model ? ' · ' + esc(uiText('默认 ', 'Default ')) + '<code>' + esc(catEntry.default_model) + '</code>' : ''}</span>
                      <span class="badge \${disc ? 'accent' : ''}">\${esc(disc ? uiText('检测自动带出', 'Live Discovered') : uiText('内置目录', 'Built-in Baseline'))}</span>
                    </div>
                    \${catEfforts.length > 0 ? \`<div class="muted small">\${esc(uiText('思考等级：', 'Efforts: '))}\${esc(catEfforts.join(' / '))}</div>\` : ''}
                  </div>
                \` : ''}
                \${issueNotes.length > 0 ? \`<div class="cap-diag-note warn">\${esc(issueNotes.join(' · '))}</div>\` : ''}
                <details class="muted-fold" data-fold-key="\${esc(foldKey)}" \${state.openFolds.has(foldKey) ? 'open' : ''}>
                  <summary>\${esc(uiText('查看已发现模型、能力明细与诊断说明', 'Models, Capabilities & Diagnostics'))}</summary>
                  <div class="cap-role-list mt-8">
                    \${catModels.length > 0 ? \`
                      <div class="cap-diag-note">
                        <strong>\${esc(uiText('可用模型列表（新增/编辑席位自动带出）', 'Available Models (auto-fed to seat pickers)'))}</strong>
                        \${disc ? \`<div class="muted small mt-8">\${esc(uiText('探测来源：', 'Source: '))}<code>\${esc(disc.source)}</code>\${disc.observed_version ? ' · ' + esc(disc.observed_version) : ''}</div>\` : ''}
                        <div class="chip-list mt-8">
                          \${catModels.map(m => \`<span class="path-chip">\${esc(m.id)}</span>\`).join('')}
                        </div>
                      </div>
                    \` : ''}
                    \${items.map(x => {
                      const capsObj = (x.probe.capabilities && typeof x.probe.capabilities === 'object') ? x.probe.capabilities : {};
                      const supportedCaps = Object.keys(capsObj).filter(k => capsObj[k] === 'supported');
                      const missingCaps = Array.isArray(x.ev.missing_capabilities) ? x.ev.missing_capabilities : [];
                      const notes = Array.isArray(x.probe.notes) ? x.probe.notes : [];
                      return \`
                        <div class="cap-diag-note">
                          <strong><code>\${esc(x.aid)}</code></strong>
                          \${supportedCaps.length > 0 ? \`<div class="chip-list mt-8">\${supportedCaps.map(k => \`<span class="path-chip ok">\${esc(k)}</span>\`).join('')}</div>\` : ''}
                          \${missingCaps.length > 0 ? \`<div class="chip-list mt-8">\${missingCaps.map(k => \`<span class="badge danger">\${esc(uiText('缺失: ', 'missing: '))}\${esc(k)}</span>\`).join('')}</div>\` : ''}
                          \${notes.length > 0 ? \`<div class="muted small mt-8">\${esc(notes.join(' · '))}</div>\` : ''}
                        </div>
                      \`;
                    }).join('')}
                  </div>
                </details>
              </div>
            \`;
            }).join('')}</div>\`}

        \${cliObs.length > 0 ? \`
          <div class="detail-section">
            <h3>\${esc(uiText('已登记安装清单与有界版本探测', 'Registered CLI Installations & Bounded Version Probe'))}</h3>
            \${cliObs.map(obs => {
              const diag = state.cliDiagnostics[obs.installation_ref];
              const busy = Boolean(state.cliDiagBusy[obs.installation_ref]);
              const qualified = Array.isArray(obs.available_actions) && obs.available_actions.includes('version') && obs.channel !== 'unknown' && obs.version !== 'unknown' && Boolean(obs.source_id);
              return \`
                <div class="check-item">
                  <div class="row-between">
                    <div>
                      <strong>\${esc((obs.role_refs || []).join(', ') || obs.installation_ref)}</strong>
                      <span class="badge">\${esc(obs.channel)}</span>
                      <span class="badge \${obs.version !== 'unknown' ? 'ok' : ''}">\${esc(obs.version)}</span>
                    </div>
                    <button class="btn sm" data-cli-diagnose="\${esc(obs.installation_ref)}" \${(!qualified || busy) ? 'disabled' : ''}>\${busy ? esc(uiText('探测中…', 'Checking…')) : esc(t('ui.settings.run_diagnostic'))}</button>
                  </div>
                  \${Array.isArray(obs.aliases) && obs.aliases.length ? \`<div class="launcher-path mt-8">\${esc(obs.aliases.join(', '))}</div>\` : ''}
                  \${diag ? \`<pre class="detail-pre mt-8">status=\${esc(diag.status)} exit=\${esc(diag.exit_code ?? '—')} version=\${esc(diag.version ?? '—')}\${diag.stdout ? '\\n' + esc(diag.stdout) : ''}\${diag.stderr ? '\\n' + esc(diag.stderr) : ''}</pre>\` : ''}
                </div>
              \`;
            }).join('')}
          </div>
        \` : ''}
      </section>
    \`;
  }

  function renderGlobalSettings() {
    const st = state.machineSettings;
    if (!st) {
      if (state.machineSettingsLoadError) {
        return renderLoadErrorCard(uiText('无法加载本机全局设置', 'Failed to Load Global Settings'), state.machineSettingsLoadError, 'btn-retry-global-settings');
      }
      return \`<div class="card"><p class="muted">\${esc(t('ui.loading'))}</p></div>\`;
    }
    const prefix = MACHINE_DRAFT_KEY + ':';
    const keyOrder = ['total_active_operations', 'login_startup', 'writing_attempts_per_project'];
    const fieldByKey = {};
    for (const f of (st.resolved_fields || [])) {
      if (f && f.key) fieldByKey[f.key] = f;
    }
    const tableFields = keyOrder.map(k => fieldByKey[k]).filter(Boolean);
    const draftDesignPolicy = Object.prototype.hasOwnProperty.call(state.settingEdits, prefix + 'design_content_languages')
      ? state.settingEdits[prefix + 'design_content_languages']
      : null;
    const effLang = draftDesignPolicy
      ? (draftDesignPolicy === 'en+zh-CN' ? 'zh-CN' : 'en')
      : (getEffectiveDesignContentLanguage(st) || 'en');
    const globalExtPool = Array.isArray(state.externalPoolDrafts[MACHINE_DRAFT_KEY])
      ? state.externalPoolDrafts[MACHINE_DRAFT_KEY]
      : (Array.isArray(st.external_reviewer_pool) ? st.external_reviewer_pool : []);
    const globalEnabledExt = globalExtPool.filter(s => s && s.enabled && (s.status === 'available' || s.status === 'activated' || !s.status));
    const globalExtNames = globalEnabledExt.map(s => s.label || s.seat_id || s.adapter_id);

    return \`
      <nav class="settings-quick-nav" aria-label="\${esc(uiText('全局设置导航', 'Global Settings Sections'))}">
        <button type="button" class="btn sm" data-jump-settings="machine-params">\${esc(uiText('本机服务与全局参数', 'Service & Global Defaults'))}</button>
        <button type="button" class="btn sm" data-jump-settings="global-lang">\${esc(uiText('语言与默认双语策略', 'Languages'))}</button>
        <button type="button" class="btn sm" data-jump-settings="seat-pool">\${esc(uiText('默认宿主与 5 席位模板', 'Default Host & 5 Roles'))}</button>
        <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('默认外审席位池', 'Default External Pool'))}</button>
        <button type="button" class="btn sm" data-jump-settings="cli-inventory">\${esc(uiText('本机 CLI 清单与诊断', 'Local CLI Diagnostics'))}</button>
      </nav>

      <section class="card global-settings-section" id="sec-machine-params">
        <div class="row-between">
          <div>
            <h2>\${esc(uiText('本机全局设置（常驻服务与跨项目默认）', 'Machine Global Settings (Local Service & Defaults)'))}</h2>
            <p class="muted small">\${esc(uiText('此处管理整个 Milestone Flow 本机后台服务的全局限制（全局并发、登录自启）以及所有未自定义项目的继承默认值；修改后统一在页面底部点击保存。', 'Manages machine-wide background service limits and inherited defaults for all projects. Save all changes once using the bottom bar.'))}</p>
          </div>
          <span class="badge accent">\${esc(uiText('外层本机级配置', 'Machine-Wide Scope'))}</span>
        </div>
        \${state.settingsNotice ? \`<div class="notice-box mt-8">\${esc(state.settingsNotice)}</div>\` : ''}
        \${state.settingsError ? \`<div class="error-box mt-8">\${esc(state.settingsError)}</div>\` : ''}
        <table class="kv mt-12">
          <thead>
            <tr>
              <th>\${esc(t('ui.settings.key'))}</th>
              <th>\${esc(uiText('本机生效值', 'Machine Value'))}</th>
              <th>\${esc(uiText('作用域', 'Scope'))}</th>
            </tr>
          </thead>
          <tbody>
            \${tableFields.map(f => {
              const meta = settingMeta(f.key);
              const curVal = Object.prototype.hasOwnProperty.call(state.settingEdits, prefix + f.key)
                ? state.settingEdits[prefix + f.key]
                : String(f.effective_value ?? '');
              let inputHtml = '';
              if (meta.type === 'select') {
                inputHtml = \`<select class="setting-input" data-setting-input="\${esc(f.key)}">\${meta.options.map(([v, lbl]) => \`<option value="\${esc(v)}" \${String(curVal) === v ? 'selected' : ''}>\${esc(lbl)}</option>\`).join('')}</select>\`;
              } else if (meta.type === 'number') {
                inputHtml = \`<input class="setting-input" type="number" min="1" max="64" step="1" data-setting-input="\${esc(f.key)}" value="\${esc(curVal)}" />\`;
              } else {
                inputHtml = \`<input class="setting-input" type="text" data-setting-input="\${esc(f.key)}" value="\${esc(curVal)}" />\`;
              }
              const isMachineOnly = f.scope === 'machine_only';
              return \`
                <tr>
                  <td>
                    <strong>\${esc(meta.title)}</strong> <code class="locator">\${esc(f.key)}</code>
                    \${meta.desc ? \`<div class="muted small">\${esc(meta.desc)}</div>\` : ''}
                  </td>
                  <td>\${inputHtml}</td>
                  <td><span class="badge \${isMachineOnly ? 'warn' : 'accent'}">\${esc(isMachineOnly ? uiText('仅本机全局', 'Machine Only') : uiText('本机默认 · 项目可覆盖', 'Default · Overridable'))}</span></td>
                </tr>
              \`;
            }).join('')}
            <tr data-derived-external-review="machine">
              <td>
                <strong>\${esc(uiText('跨家族独立外审', 'Cross-Family External Review'))}</strong>
                <div class="muted small">\${esc(uiText('直接由下方「全局外审 CLI 目录」的勾选状态自动决定，无需单独策略开关；默认无外审（仅执行常驻宿主内审）。', 'Automatically derived from enabled seats in the Global External Reviewer Catalog below; defaults to off (always-on internal review only).'))}</div>
              </td>
              <td>
                \${globalEnabledExt.length === 0
                  ? \`<span class="badge">\${esc(uiText('无外审（仅常驻宿主内审）', 'No External Review (Internal Only)'))}</span>\`
                  : \`<span class="badge ok">\${esc(uiText('已开启（' + globalEnabledExt.length + ' 个全局席位）', 'Enabled (' + globalEnabledExt.length + ' global)'))}</span><div class="muted small mt-8">\${esc(globalExtNames.join(' · '))}</div>\`}
              </td>
              <td>
                <div class="controls">
                  <span class="badge accent">\${esc(uiText('由外审目录联动', 'Derived from Pool'))}</span>
                  <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('去配置 ↓', 'Configure ↓'))}</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" id="sec-global-lang">
        <div class="row-between">
          <div>
            <h2>\${esc(uiText('全局语言与外观主题（全项目通用）', 'Global Languages & Appearance (All Projects)'))}</h2>
            <p class="muted small">\${esc(uiText('界面语言、设计内容语言与界面明暗风格均在全局维护（查看单个计划时仍可在任务清单右上角临时切换中英文对照）。', 'UI language, design content language, and light/dark appearance apply globally across all projects (Plan Tree still supports temporary EN/ZH view switching).'))}</p>
          </div>
          <span class="badge warn">\${esc(uiText('仅本机全局', 'Machine Only'))}</span>
        </div>
        <div class="grid-3 mt-8">
          <div class="stat-box">
            <span class="muted small">\${esc(uiText('界面外观主题', 'UI Appearance Theme'))}</span>
            <div class="controls mt-8">
              <div class="lang-toggle" role="group" aria-label="\${esc(uiText('界面外观主题', 'UI Appearance Theme'))}">
                <button type="button" data-theme-choice="system" class="\${state.uiTheme === 'system' ? 'active' : ''}">\${esc(uiText('跟随系统', 'System'))}</button>
                <button type="button" data-theme-choice="light" class="\${state.uiTheme === 'light' ? 'active' : ''}">\${esc(uiText('亮色', 'Light'))}</button>
                <button type="button" data-theme-choice="dark" class="\${state.uiTheme === 'dark' ? 'active' : ''}">\${esc(uiText('暗色', 'Dark'))}</button>
              </div>
            </div>
            <span class="muted small">\${esc(uiText('立即生效并保存在当前浏览器，支持跟随 macOS 系统明暗切换。', 'Applies immediately and persists in this browser; System tracks OS light/dark mode automatically.'))}</span>
          </div>
          <div class="stat-box">
            <span class="muted small">\${esc(t('ui.locale.label'))}</span>
            <div class="controls mt-8">
              <div class="lang-toggle">
                <button type="button" class="\${state.uiLocale === 'zh-CN' ? 'active' : ''}" data-locale="zh-CN">简体中文</button>
                <button type="button" class="\${state.uiLocale === 'en' ? 'active' : ''}" data-locale="en">English</button>
              </div>
            </div>
            <span class="muted small">\${esc(t('ui.locale.switch_note'))}</span>
          </div>
          <div class="stat-box">
            <span class="muted small">\${esc(uiText('全局设计内容语言（design_content_languages）', 'Global Design Content Language (design_content_languages)'))}</span>
            <div class="controls mt-8">
              <select id="global-design-lang-select" class="setting-input">
                <option value="zh-CN" \${effLang === 'zh-CN' ? 'selected' : ''}>\${esc(uiText('简体中文（原子双语 en + zh-CN）', 'Simplified Chinese (Atomic en + zh-CN)'))}</option>
                <option value="en" \${effLang === 'en' ? 'selected' : ''}>\${esc(uiText('English（仅英文基准 en）', 'English Only (en)'))}</option>
              </select>
            </div>
            <span class="muted small">\${esc(uiText('对本机所有项目生效；选择简体中文时，里程碑/包/卡及独立审核均强制英文与中文原子双语交付。', 'Applies to all projects on this machine; Simplified Chinese enforces atomic en + zh-CN across milestones, packages, cards, and reviews.'))}</span>
          </div>
        </div>
      </section>

      \${renderSeatsSection('machine', st)}
      \${renderCliInventorySection(st)}
      <section class="card" id="sec-browser-sessions">
        <div class="row-between">
          <div>
            <h2>\${esc(uiText('浏览器持久会话与快捷启动', 'Persistent Browser Sessions & Quick Launch'))}</h2>
            <p class="muted small">\${esc(uiText(
              '当前控制台使用端口隔离双因子持久会话（HttpOnly Cookie + 仅限当前端口的 localStorage 密钥；14 天滑动有效、最长 30 天上限，仅存哈希，刷新页面与重启服务均免重新配对）。平时可直接点击 Milestone Flow.app 或运行 milestone-flow-service open 一键打开。',
              'Uses a port-bound two-factor persistent session (HttpOnly cookie + origin-isolated localStorage key; 14-day sliding TTL, 30-day hard cap, hashed on disk, survives page reload and service restart). Use Milestone Flow.app or milestone-flow-service open for one-click launch.',
            ))}</p>
            \${state.logoutError ? \`<div class="error-box mt-8">\${esc(state.logoutError)}</div>\` : ''}
            <div class="muted small mt-8">
              \${esc(uiText('本机活跃浏览器会话数：', 'Active browser sessions on this machine: '))}<strong>\${esc(String(state.activeSessionCount || 1))}</strong>
            </div>
          </div>
          <div class="controls">
            <button type="button" id="btn-logout-all" class="btn danger sm" \${state.logoutBusy ? 'disabled' : ''}>\${esc(uiText('注销所有浏览器会话', 'Sign Out All Sessions'))}</button>
          </div>
        </div>
      </section>
      \${renderUnifiedSaveBar('machine')}
      \${renderAddExternalSeatModal(st)}
    \`;
  }

  function renderSettings() {
    const st = state.settings;
    if (!st) {
      if (state.projectSettingsLoadError || state.projectLoadError) {
        return renderLoadErrorCard(uiText('无法加载本项目设置', 'Failed to Load Project Settings'), state.projectSettingsLoadError || state.projectLoadError, 'btn-retry-project-data');
      }
      return \`<div class="card"><p class="muted">\${esc(t('ui.loading'))}</p></div>\`;
    }
    const prefix = state.selectedProjectId + ':';
    const fieldByKey = {};
    for (const f of (st.resolved_fields || [])) {
      if (f && f.key) fieldByKey[f.key] = f;
    }
    const projectParamKeys = ['writing_attempts_per_project'];
    const tableFields = projectParamKeys.map(k => fieldByKey[k]).filter(Boolean);
    const projExtPool = Array.isArray(state.externalPoolDrafts[state.selectedProjectId])
      ? state.externalPoolDrafts[state.selectedProjectId]
      : (Array.isArray(st.external_reviewer_pool) ? st.external_reviewer_pool : []);
    const projEnabledExt = projExtPool.filter(s => s && s.enabled && (s.status === 'available' || s.status === 'activated' || !s.status));
    const projExtNames = projEnabledExt.map(s => s.label || s.seat_id || s.adapter_id);
    const projExtIsOverride = st.external_reviewer_pool_origin === 'project_override';

    return \`
      <nav class="settings-quick-nav" aria-label="\${esc(uiText('项目设置导航', 'Project Settings Sections'))}">
        <button type="button" class="btn sm" data-jump-settings="project-params">\${esc(uiText('本项目运行与外审策略', 'Project Execution & Review'))}</button>
        <button type="button" class="btn sm" data-jump-settings="seat-pool">\${esc(uiText('本项目宿主与席位覆盖', 'Project Host & Seats'))}</button>
        <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('本项目外审选择', 'Project External Reviewers'))}</button>
        <button type="button" class="btn sm settings-quick-nav-end" data-open-global-settings="1">⚙ \${esc(uiText('打开本机全局设置 →', 'Open Global Settings →'))}</button>
      </nav>

      \${renderPendingConfigProposalBanner(st)}

      <section class="card runtime-settings-section" id="sec-project-params">
        <div class="row-between">
          <div>
            <h2>\${esc(t('ui.settings.heading'))}</h2>
            <p class="muted small">\${esc(uiText('仅管理当前项目的个性化覆盖；未覆盖项自动继承本机全局默认。修改后统一在页面底部点击保存。', 'Manages per-project overrides only; unset items inherit global defaults. Save all changes once using the bottom bar.'))}</p>
          </div>
          <span class="badge accent">\${esc(uiText('当前项目作用域', 'Project Scope'))}</span>
        </div>
        \${state.settingsNotice ? \`<div class="notice-box mt-8">\${esc(state.settingsNotice)}</div>\` : ''}
        \${state.settingsError ? \`<div class="error-box mt-8">\${esc(state.settingsError)}</div>\` : ''}
        <table class="kv mt-12">
          <thead>
            <tr>
              <th>\${esc(t('ui.settings.key'))}</th>
              <th>\${esc(t('ui.settings.effective_value'))}</th>
              <th>\${esc(t('ui.settings.origin'))}</th>
              <th>\${esc(uiText('操作', 'Actions'))}</th>
            </tr>
          </thead>
          <tbody>
            \${tableFields.map(f => {
              const meta = settingMeta(f.key);
              const curVal = Object.prototype.hasOwnProperty.call(state.settingEdits, prefix + f.key)
                ? state.settingEdits[prefix + f.key]
                : String(f.effective_value ?? '');
              let inputHtml = '';
              if (meta.type === 'select') {
                inputHtml = \`<select class="setting-input" data-setting-input="\${esc(f.key)}">\${meta.options.map(([v, lbl]) => \`<option value="\${esc(v)}" \${String(curVal) === v ? 'selected' : ''}>\${esc(lbl)}</option>\`).join('')}</select>\`;
              } else if (meta.type === 'number') {
                inputHtml = \`<input class="setting-input" type="number" min="1" max="64" step="1" data-setting-input="\${esc(f.key)}" value="\${esc(curVal)}" />\`;
              } else {
                inputHtml = \`<input class="setting-input" type="text" data-setting-input="\${esc(f.key)}" value="\${esc(curVal)}" />\`;
              }
              return \`
                <tr>
                  <td>
                    <strong>\${esc(meta.title)}</strong> <code class="locator">\${esc(f.key)}</code>
                    \${meta.desc ? \`<div class="muted small">\${esc(meta.desc)}</div>\` : ''}
                  </td>
                  <td>\${inputHtml}</td>
                  <td><span class="badge \${f.origin === 'project_override' ? 'accent' : ''}">\${esc(f.origin === 'project_override' ? t('ui.settings.origin_override') : t('ui.settings.origin_inherited'))}</span></td>
                  <td>
                    <div class="setting-actions">
                      \${f.origin === 'project_override' ? \`<button type="button" class="btn sm" data-reset-override="\${esc(f.key)}">\${esc(t('ui.settings.reset_inherit'))}</button>\` : \`<span class="muted small">—</span>\`}
                    </div>
                  </td>
                </tr>
              \`;
            }).join('')}
            <tr data-derived-external-review="project">
              <td>
                <strong>\${esc(uiText('跨家族独立外审', 'Cross-Family External Review'))}</strong>
                <div class="muted small">\${esc(uiText('直接根据全局与本项目的已启用外审席位自动决定，无需单独开关；已启用席位不可用时自动停等恢复。', 'Automatically derived from enabled global or project external reviewer seats (no separate toggle; fails closed if an enabled seat is unavailable).'))}</div>
              </td>
              <td>
                \${projEnabledExt.length === 0
                  ? \`<span class="badge">\${esc(uiText('未开启外审（仅执行常驻宿主内审）', 'Off (Always-On Internal Review Only)'))}</span>\`
                  : \`<span class="badge ok">\${esc(uiText('已开启外审（' + projEnabledExt.length + ' 个席位）', 'Enabled (' + projEnabledExt.length + ' seats)'))}</span><div class="muted small mt-8">\${esc(projExtNames.join(' · '))}</div>\`}
              </td>
              <td><span class="badge \${projExtIsOverride ? 'accent' : ''}">\${esc(projExtIsOverride ? t('ui.settings.origin_override') : t('ui.settings.origin_inherited'))}</span></td>
              <td>
                <div class="setting-actions">
                  <button type="button" class="btn sm" data-jump-settings="external-pool">\${esc(uiText('去调整外审席位 ↓', 'Configure Seats ↓'))}</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      \${renderSeatsSection('project', st)}

      <section class="card">
        <div class="row-between">
          <div>
            <strong>\${esc(uiText('需要调整全局总并发、登录自启、语言、外审 CLI 目录、审核标签或本机 CLI 检测？', 'Need to edit global concurrency, login startup, languages, external CLI catalog, review tags, or local CLI diagnostics?'))}</strong>
            <div class="muted small">\${esc(uiText('这些属于本机全局配置，设置一次全项目共享。', 'These are machine-wide settings shared across all projects.'))}</div>
          </div>
          <button type="button" class="btn sm" data-open-global-settings="1">⚙ \${esc(uiText('前往本机全局设置', 'Go to Global Settings'))}</button>
        </div>
      </section>

      \${renderUnifiedSaveBar('project')}
    \`;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    document.querySelectorAll('details[data-fold-key]').forEach(el => {
      const k = el.getAttribute('data-fold-key');
      if (!k) return;
      if (el.open) state.openFolds.add(k);
      else state.openFolds.delete(k);
    });
    if (!state.paired) {
      const livePairInput = document.getElementById('pair-code-input');
      if (livePairInput && typeof livePairInput.value === 'string') {
        state.pairCodeDraft = livePairInput.value;
      }
    }
    const prevScrollY = window.scrollY;
    let body = '';
    const isLauncher = !state.paired || state.activeTab === 'home' || (!state.selectedProjectId && state.activeTab !== 'global_settings');
    if (!state.paired) body = renderPairingGate();
    else if (state.activeTab === 'global_settings') body = renderGlobalSettings();
    else if (isLauncher) body = renderHome();
    else if (state.activeTab === 'progress') body = renderProgress();
    else if (state.activeTab === 'plan') body = renderPlan();
    else if (state.activeTab === 'settings') body = renderSettings();
    else body = renderProgress();
    const logoutAlert = state.paired && state.logoutError && state.activeTab !== 'global_settings'
      ? '<div class="error-box mb-12">' + esc(state.logoutError) + '</div>'
      : '';
    root.innerHTML = renderTopbar() + '<main class="' + (isLauncher ? 'launcher-main' : '') + '">' + logoutAlert + body + '</main>';
    bindEvents();
    window.scrollTo(0, prevScrollY);
  }

  function bindEvents() {
    document.querySelectorAll('[data-theme-choice]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextTheme = btn.getAttribute('data-theme-choice');
        if (!nextTheme) return;
        applyUiTheme(nextTheme, true);
        render();
      });
    });

    const pairBtn = document.getElementById('btn-pair-submit');
    if (pairBtn) {
      pairBtn.addEventListener('click', () => {
        const input = document.getElementById('pair-code-input');
        if (input && input.value.trim()) pairWithCode(input.value.trim());
      });
    }
    const pairInput = document.getElementById('pair-code-input');
    if (pairInput) {
      pairInput.value = state.pairCodeDraft || '';
      pairInput.addEventListener('input', () => {
        state.pairCodeDraft = pairInput.value;
      });
      pairInput.addEventListener('keydown', (e) => {
        if (e && e.key === 'Enter' && pairInput.value.trim()) {
          pairWithCode(pairInput.value.trim());
        }
      });
    }
    const logoutBtn = document.getElementById('btn-logout-current');
    if (logoutBtn) logoutBtn.addEventListener('click', () => logoutSession(false));
    const logoutAllBtn = document.getElementById('btn-logout-all');
    if (logoutAllBtn) logoutAllBtn.addEventListener('click', () => logoutSession(true));
    const backHome = document.getElementById('btn-back-home');
    if (backHome) backHome.addEventListener('click', () => returnToHome());

    document.querySelectorAll('[data-back-home-inline]').forEach(btn => {
      btn.addEventListener('click', () => returnToHome());
    });
    document.querySelectorAll('[data-reenter-pairing]').forEach(btn => {
      btn.addEventListener('click', () => {
        const failedKey = session.originKey;
        session.bearerToken = null;
        session.originKey = null;
        session.csrfToken = null;
        if (failedKey) clearSavedOriginKey(failedKey);
        state.paired = false;
        state.pairError = null;
        state.logoutError = null;
        state.machineSettings = null;
        state.machineSettingsLoadError = null;
        render();
      });
    });
    const retryGlobalBtn = document.getElementById('btn-retry-global-settings');
    if (retryGlobalBtn) {
      retryGlobalBtn.addEventListener('click', () => {
        state.machineSettingsLoadError = null;
        render();
        loadMachineSettings().catch(() => {});
      });
    }
    const retryProjBtn = document.getElementById('btn-retry-project-data');
    if (retryProjBtn) {
      retryProjBtn.addEventListener('click', () => {
        state.projectLoadError = null;
        state.projectSettingsLoadError = null;
        render();
        if (state.selectedProjectId) loadProjectData(state.selectedProjectId).catch(() => {});
      });
    }

    const returnProjBtn = document.getElementById('btn-return-project');
    if (returnProjBtn) {
      returnProjBtn.addEventListener('click', () => {
        if (state.returnProjectId) selectProject(state.returnProjectId, 'settings');
      });
    }

    document.querySelectorAll('[data-open-global-settings]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetSec = btn.getAttribute('data-open-global-settings');
        openGlobalSettings(targetSec && targetSec !== '1' ? targetSec : null).catch(() => {});
      });
    });

    const refreshBtn = document.getElementById('btn-refresh-now');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        refreshCurrentSessionMeta().catch(() => {}).finally(() => {
          if (isGlobalSettingsView()) loadMachineSettings().catch(() => {});
          else if (state.selectedProjectId) loadProjectData(state.selectedProjectId).catch(() => {});
          else loadBootstrap().catch(() => {});
        });
      });
    }

    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab');
        if (!tab || tab === 'closeout') return;
        if (tab === 'home') { returnToHome(); return; }
        if (!state.selectedProjectId) return;
        state.activeTab = tab;
        render();
      });
    });

    const projSel = document.getElementById('topbar-project-select');
    if (projSel) {
      projSel.addEventListener('change', () => {
        if (projSel.value) selectProject(projSel.value, state.activeTab === 'home' ? 'progress' : state.activeTab);
      });
    }

    document.querySelectorAll('[data-locale]').forEach(btn => {
      btn.addEventListener('click', () => setUiLocale(btn.getAttribute('data-locale')));
    });

    document.querySelectorAll('[data-open-project]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = el.getAttribute('data-open-project');
        if (pid) selectProject(pid, 'progress');
      });
    });

    document.querySelectorAll('[data-open-project-settings]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = btn.getAttribute('data-open-project-settings');
        if (pid) selectProject(pid, 'settings');
      });
    });

    document.querySelectorAll('[data-stop-prop]').forEach(el => {
      el.addEventListener('click', (e) => e.stopPropagation());
    });

    const toggleAddProjBtn = document.getElementById('btn-toggle-add-project');
    if (toggleAddProjBtn) {
      toggleAddProjBtn.addEventListener('click', () => {
        state.showAddProject = !state.showAddProject;
        state.homeError = null;
        render();
        if (state.showAddProject) {
          const inp = document.getElementById('add-project-path');
          if (inp && typeof inp.focus === 'function') inp.focus();
        }
      });
    }
    document.querySelectorAll('[data-open-add-project]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.showAddProject = true;
        state.homeError = null;
        render();
        const inp = document.getElementById('add-project-path');
        if (inp && typeof inp.focus === 'function') inp.focus();
      });
    });
    const addPathInp = document.getElementById('add-project-path');
    if (addPathInp) {
      addPathInp.addEventListener('input', () => { state.addProjectPath = addPathInp.value; });
      addPathInp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !state.addProjectBusy) registerProjectFromHome(); });
    }
    const addNameInp = document.getElementById('add-project-name');
    if (addNameInp) {
      addNameInp.addEventListener('input', () => { state.addProjectName = addNameInp.value; });
      addNameInp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !state.addProjectBusy) registerProjectFromHome(); });
    }
    const confirmAddProjBtn = document.getElementById('btn-confirm-add-project');
    if (confirmAddProjBtn) {
      confirmAddProjBtn.addEventListener('click', () => registerProjectFromHome());
    }
    const cancelAddProjBtn = document.getElementById('btn-cancel-add-project');
    if (cancelAddProjBtn) {
      cancelAddProjBtn.addEventListener('click', () => {
        state.showAddProject = false;
        state.homeError = null;
        render();
      });
    }
    document.querySelectorAll('[data-move-proj-up]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        moveProjectByOffset(btn.getAttribute('data-move-proj-up'), -1);
      });
    });
    document.querySelectorAll('[data-move-proj-down]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        moveProjectByOffset(btn.getAttribute('data-move-proj-down'), 1);
      });
    });
    document.querySelectorAll('[data-remove-project]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = btn.getAttribute('data-remove-project');
        state.confirmRemoveProjectId = state.confirmRemoveProjectId === pid ? null : pid;
        state.homeError = null;
        render();
      });
    });
    document.querySelectorAll('[data-confirm-remove-project]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = btn.getAttribute('data-confirm-remove-project');
        if (pid) removeProjectFromHome(pid);
      });
    });
    document.querySelectorAll('[data-cancel-remove-project]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.confirmRemoveProjectId = null;
        render();
      });
    });
    document.querySelectorAll('[data-drag-project]').forEach(card => {
      const pid = card.getAttribute('data-drag-project');
      card.addEventListener('dragstart', (e) => {
        state.draggingProjectId = pid;
        card.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', pid || ''); } catch (_) {}
        }
      });
      card.addEventListener('dragover', (e) => {
        if (!state.draggingProjectId || state.draggingProjectId === pid) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        card.classList.add('drag-over');
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('drag-over');
      });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        const src = state.draggingProjectId || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : null);
        state.draggingProjectId = null;
        if (src && pid && src !== pid) moveProjectBefore(src, pid);
      });
      card.addEventListener('dragend', () => {
        state.draggingProjectId = null;
        card.classList.remove('dragging');
        document.querySelectorAll('.launcher-card.drag-over').forEach(el => el.classList.remove('drag-over'));
      });
    });
    document.querySelectorAll('[data-decide-config-proposal]').forEach(btn => {
      btn.addEventListener('click', () => {
        const decision = btn.getAttribute('data-decide-config-proposal');
        const propId = btn.getAttribute('data-proposal-id');
        if ((decision === 'adopt' || decision === 'dismiss') && propId) {
          decideConfigProposal(propId, decision);
        }
      });
    });

    document.querySelectorAll('[data-jump-locator]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const loc = el.getAttribute('data-jump-locator');
        if (!loc) return;
        state.collapsedNodes.clear();
        state.selectedLocator = loc;
        state.activeTab = 'plan';
        render();
      });
    });

    document.querySelectorAll('[data-dec-choice]').forEach(el => {
      el.addEventListener('change', () => {
        const id = el.getAttribute('data-dec-choice');
        const key = state.selectedProjectId + ':' + id;
        const val = el.value || '';
        if (!val) {
          const prev = state.drafts[key] || {};
          if (prev.feedback) state.drafts[key] = Object.assign({}, prev, { choice: '' });
          else delete state.drafts[key];
        } else {
          state.drafts[key] = Object.assign({}, state.drafts[key] || {}, { choice: val });
        }
        render();
      });
    });
    document.querySelectorAll('[data-reopen-card]').forEach(el => {
      el.addEventListener('change', () => {
        const id = el.getAttribute('data-reopen-card');
        const key = state.selectedProjectId + ':' + id;
        const cur = new Set(Array.isArray(state.drafts[key] && state.drafts[key].reopen_card_ids) ? state.drafts[key].reopen_card_ids : []);
        if (el.checked) cur.add(el.value); else cur.delete(el.value);
        state.drafts[key] = Object.assign({}, state.drafts[key] || {}, { reopen_card_ids: [...cur].sort() });
      });
    });
    document.querySelectorAll('[data-dec-feedback]').forEach(el => {
      el.addEventListener('input', () => {
        const id = el.getAttribute('data-dec-feedback');
        const key = state.selectedProjectId + ':' + id;
        state.drafts[key] = Object.assign({}, state.drafts[key] || {}, { feedback: el.value });
      });
    });
    const batchBtn = document.getElementById('btn-batch-submit');
    if (batchBtn) batchBtn.addEventListener('click', () => submitBatchDecisions());

    document.querySelectorAll('[data-toggle-node]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const loc = btn.getAttribute('data-toggle-node');
        if (state.collapsedNodes.has(loc)) state.collapsedNodes.delete(loc);
        else state.collapsedNodes.add(loc);
        render();
      });
    });
    document.querySelectorAll('[data-select-locator]').forEach(row => {
      row.addEventListener('click', () => {
        const loc = row.getAttribute('data-select-locator');
        if (loc) { state.selectedLocator = loc; render(); }
      });
    });
    document.querySelectorAll('[data-copy-locator]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const loc = btn.getAttribute('data-copy-locator');
        if (navigator.clipboard) navigator.clipboard.writeText(loc).catch(() => {});
        btn.textContent = t('ui.plan.copied');
      });
    });

    const dlSel = document.getElementById('design-lang-select');
    if (dlSel) {
      dlSel.addEventListener('change', () => {
        state.designLanguage = dlSel.value;
        state.designLanguageManualView = true;
        if (state.selectedProjectId) loadProjectData(state.selectedProjectId);
      });
    }
    const globalDlSel = document.getElementById('global-design-lang-select');
    if (globalDlSel) {
      globalDlSel.addEventListener('change', () => {
        const policyVal = globalDlSel.value === 'zh-CN' ? 'en+zh-CN' : 'en';
        state.settingEdits[MACHINE_DRAFT_KEY + ':design_content_languages'] = policyVal;
        state.settingsNotice = null;
        state.settingsError = null;
        render();
      });
    }

    const customizeSeatsBtn = document.getElementById('btn-customize-project-seats');
    if (customizeSeatsBtn) {
      customizeSeatsBtn.addEventListener('click', () => {
        if (state.selectedProjectId) {
          state.projectSeatsExpanded[state.selectedProjectId] = true;
          render();
        }
      });
    }
    const collapseSeatsBtn = document.getElementById('btn-collapse-project-seats');
    if (collapseSeatsBtn) {
      collapseSeatsBtn.addEventListener('click', () => {
        if (state.selectedProjectId) {
          state.projectSeatsExpanded[state.selectedProjectId] = false;
          render();
        }
      });
    }

    const expAll = document.getElementById('btn-expand-all');
    if (expAll) expAll.addEventListener('click', () => { state.collapsedNodes.clear(); render(); });
    const colAll = document.getElementById('btn-collapse-all');
    if (colAll) colAll.addEventListener('click', () => {
      if (state.overview && state.overview.plan_tree) {
        const walk = (n) => { if (n.children && n.children.length) { state.collapsedNodes.add(n.locator); n.children.forEach(walk); } };
        walk(state.overview.plan_tree);
        render();
      }
    });

    document.querySelectorAll('[data-setting-input]').forEach(el => {
      const ev = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(ev, () => {
        const key = el.getAttribute('data-setting-input');
        const sk = activeSettingsKey();
        if (key && sk) {
          state.settingEdits[sk + ':' + key] = el.value;
          state.settingsNotice = null;
          state.settingsError = null;
          if (el.tagName === 'SELECT') render();
          else syncUnifiedSaveBarDom();
        }
      });
    });
    document.querySelectorAll('[data-save-unified]').forEach(btn => {
      btn.addEventListener('click', () => saveUnifiedSettings(btn.getAttribute('data-save-unified')));
    });
    document.querySelectorAll('[data-discard-unified]').forEach(btn => {
      btn.addEventListener('click', () => discardUnifiedSettings(btn.getAttribute('data-discard-unified')));
    });
    document.querySelectorAll('[data-reset-override]').forEach(btn => {
      btn.addEventListener('click', () => resetSetting(btn.getAttribute('data-reset-override')));
    });
    document.querySelectorAll('[data-cli-diagnose]').forEach(btn => {
      btn.addEventListener('click', () => runCliVersionDiagnostic(btn.getAttribute('data-cli-diagnose')));
    });
    const probeAllBtn = document.getElementById('btn-probe-all-adapters');
    if (probeAllBtn) {
      probeAllBtn.addEventListener('click', () => probeLocalAdapters(null));
    }
    document.querySelectorAll('[data-probe-adapter]').forEach(btn => {
      btn.addEventListener('click', () => probeLocalAdapters(btn.getAttribute('data-probe-adapter')));
    });
    document.querySelectorAll('details[data-fold-key]').forEach(el => {
      el.addEventListener('toggle', () => {
        const k = el.getAttribute('data-fold-key');
        if (!k) return;
        if (el.open) state.openFolds.add(k);
        else state.openFolds.delete(k);
      });
    });

    // Host preset selector & 5-role seat matrix controls
    document.querySelectorAll('[data-select-host]').forEach(btn => {
      btn.addEventListener('click', () => applyHostPreset(btn.getAttribute('data-select-host')));
    });
    document.querySelectorAll('[data-apply-host-preset]').forEach(btn => {
      btn.addEventListener('click', () => applyHostPreset(btn.getAttribute('data-apply-host-preset')));
    });
    document.querySelectorAll('[data-role-field]').forEach(el => {
      const field = el.getAttribute('data-role-field');
      const roleKey = el.getAttribute('data-role-key');
      const ev = (el.type === 'checkbox' || el.tagName === 'SELECT') ? 'change' : 'input';
      el.addEventListener(ev, () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        if (!sk || !field || !roleKey) return;
        const matrix = normalizeRoleSeatMatrix(state.roleSeatDrafts[sk] || (cfg && cfg.role_seats));
        const seat = Object.assign({}, matrix.seats[roleKey]);
        if (el.type === 'checkbox') {
          seat[field] = Boolean(el.checked);
        } else {
          seat[field] = el.value;
          if (field === 'adapter_id') {
            seat.model_custom = false;
            if (!seat.model_id || !isKnownModelForAdapter(el.value, seat.model_id)) {
              seat.model_id = defaultModelForAdapter(el.value);
            }
            seat.reasoning_effort = clampEffortFor(el.value, seat.model_id, seat.reasoning_effort);
          }
        }
        matrix.seats[roleKey] = seat;
        state.roleSeatDrafts[sk] = matrix;
        state.roleSeatDirty[sk] = true;
        if (el.type === 'checkbox' || field === 'adapter_id') render();
        else syncUnifiedSaveBarDom();
      });
    });
    document.querySelectorAll('[data-role-model-select]').forEach(sel => {
      sel.addEventListener('change', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        const roleKey = sel.getAttribute('data-role-model-select');
        if (!sk || !roleKey) return;
        const matrix = normalizeRoleSeatMatrix(state.roleSeatDrafts[sk] || (cfg && cfg.role_seats));
        const seat = Object.assign({}, matrix.seats[roleKey]);
        if (sel.value === '__custom__') {
          seat.model_custom = true;
        } else {
          seat.model_custom = false;
          seat.model_id = sel.value;
          seat.reasoning_effort = clampEffortFor(seat.adapter_id, seat.model_id, seat.reasoning_effort);
        }
        matrix.seats[roleKey] = seat;
        state.roleSeatDrafts[sk] = matrix;
        state.roleSeatDirty[sk] = true;
        render();
      });
    });

    // External reviewer pool controls (with linked adapter -> model -> reasoning effort catalog)
    document.querySelectorAll('[data-ext-field]').forEach(el => {
      const field = el.getAttribute('data-ext-field');
      const idx = Number(el.getAttribute('data-ext-idx'));
      const ev = (el.type === 'checkbox' || el.tagName === 'SELECT') ? 'change' : 'input';
      el.addEventListener(ev, () => {
        const sk = activeSettingsKey();
        if (!sk || !field || !Number.isInteger(idx)) return;
        const list = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x));
        if (!list[idx]) return;
        if (el.type === 'checkbox') {
          list[idx][field] = Boolean(el.checked);
          if (field === 'enabled' && list[idx].enabled && list[idx].status === 'disabled') {
            list[idx].status = 'available';
          }
        } else {
          const prevAdapter = list[idx].adapter_id;
          const prevModel = list[idx].model_id;
          list[idx][field] = el.value;
          if (field === 'adapter_id') {
            const wasAutoName = isAutoGeneratedSeatName(list[idx].label, prevAdapter, prevModel);
            list[idx].model_custom = false;
            if (!list[idx].model_id || !isKnownModelForAdapter(el.value, list[idx].model_id)) {
              list[idx].model_id = defaultModelForAdapter(el.value);
            }
            list[idx].reasoning_effort = clampEffortFor(el.value, list[idx].model_id, list[idx].reasoning_effort);
            if (wasAutoName) {
              list[idx].label = autoSeatDisplayName(el.value, list[idx].model_id);
            }
          }
        }
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        if (el.type === 'checkbox' || field === 'status' || field === 'adapter_id') render();
        else syncUnifiedSaveBarDom();
      });
    });
    document.querySelectorAll('[data-ext-model-select]').forEach(sel => {
      sel.addEventListener('change', () => {
        const sk = activeSettingsKey();
        const idx = Number(sel.getAttribute('data-ext-model-select'));
        const list = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x));
        if (!sk || !Number.isInteger(idx) || !list[idx]) return;
        const prevModel = list[idx].model_id;
        const wasAutoName = isAutoGeneratedSeatName(list[idx].label, list[idx].adapter_id, prevModel);
        if (sel.value === '__custom__') {
          list[idx].model_custom = true;
        } else {
          list[idx].model_custom = false;
          list[idx].model_id = sel.value;
          list[idx].reasoning_effort = clampEffortFor(list[idx].adapter_id, list[idx].model_id, list[idx].reasoning_effort);
          if (wasAutoName) {
            list[idx].label = autoSeatDisplayName(list[idx].adapter_id, list[idx].model_id);
          }
        }
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        render();
      });
    });
    document.querySelectorAll('[data-ext-move-up]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const idx = Number(btn.getAttribute('data-ext-move-up'));
        const list = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x));
        if (!sk || idx <= 0 || !list[idx]) return;
        const tmp = list[idx - 1];
        list[idx - 1] = list[idx];
        list[idx] = tmp;
        list.forEach((item, i) => { item.priority = (i + 1) * 10; });
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        render();
      });
    });
    document.querySelectorAll('[data-ext-move-down]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const idx = Number(btn.getAttribute('data-ext-move-down'));
        const list = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x));
        if (!sk || idx < 0 || idx >= list.length - 1 || !list[idx]) return;
        const tmp = list[idx + 1];
        list[idx + 1] = list[idx];
        list[idx] = tmp;
        list.forEach((item, i) => { item.priority = (i + 1) * 10; });
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        render();
      });
    });
    document.querySelectorAll('[data-ext-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const idx = Number(btn.getAttribute('data-ext-remove'));
        const list = (state.externalPoolDrafts[sk] || []).slice();
        if (!sk || idx < 0 || idx >= list.length) return;
        list.splice(idx, 1);
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        render();
      });
    });
    document.querySelectorAll('[data-jump-settings]').forEach(btn => {
      btn.addEventListener('click', () => jumpToSettingsSection(btn.getAttribute('data-jump-settings')));
    });

    const poolStratSel = document.getElementById('pool-strategy-select');
    if (poolStratSel) {
      poolStratSel.addEventListener('change', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        if (!sk) return;
        const pol = normalizePoolPolicy(state.poolPolicyDrafts[sk] || (cfg && cfg.review_pool_policy));
        pol.strategy = poolStratSel.value === 'round_robin' ? 'round_robin' : 'priority';
        state.poolPolicyDrafts[sk] = pol;
        state.poolPolicyDirty[sk] = true;
        render();
      });
    }
    const addRecTagsBtn = document.getElementById('btn-add-recommended-tags');
    if (addRecTagsBtn) {
      addRecTagsBtn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        if (!sk) return;
        const pol = normalizePoolPolicy(state.poolPolicyDrafts[sk] || (cfg && cfg.review_pool_policy));
        const recTags = (cfg && Array.isArray(cfg.recommended_review_tags)) ? cfg.recommended_review_tags : [];
        const existing = new Set((pol.tags || []).map(x => x.tag_id));
        for (const rt of recTags) {
          if (!existing.has(rt.tag_id)) pol.tags.push(Object.assign({}, rt));
        }
        state.poolPolicyDrafts[sk] = pol;
        state.poolPolicyDirty[sk] = true;
        state.openFolds.add('review-tag-defs');
        render();
      });
    }
    const addCustomTagBtn = document.getElementById('btn-add-review-tag');
    if (addCustomTagBtn) {
      addCustomTagBtn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        if (!sk) return;
        const pol = normalizePoolPolicy(state.poolPolicyDrafts[sk] || (cfg && cfg.review_pool_policy));
        const n = (pol.tags || []).length + 1;
        pol.tags.push({ tag_id: 'custom-tag-' + Date.now().toString(36).slice(-4) + '-' + n, name: uiText('自定义标签 ' + n, 'Custom Tag ' + n), priority: n * 10, description: '' });
        state.poolPolicyDrafts[sk] = pol;
        state.poolPolicyDirty[sk] = true;
        state.openFolds.add('review-tag-defs');
        render();
      });
    }
    document.querySelectorAll('[data-tag-field]').forEach(el => {
      el.addEventListener('input', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        const idx = Number(el.getAttribute('data-tag-idx'));
        const field = el.getAttribute('data-tag-field');
        if (!sk || !field || !Number.isInteger(idx)) return;
        const pol = normalizePoolPolicy(state.poolPolicyDrafts[sk] || (cfg && cfg.review_pool_policy));
        if (!pol.tags[idx]) return;
        pol.tags[idx][field] = field === 'priority' ? Number(el.value) : el.value;
        state.poolPolicyDrafts[sk] = pol;
        state.poolPolicyDirty[sk] = true;
        syncUnifiedSaveBarDom();
      });
    });
    document.querySelectorAll('[data-tag-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        const cfg = activeSettingsPayload();
        const idx = Number(btn.getAttribute('data-tag-remove'));
        if (!sk || !Number.isInteger(idx)) return;
        const pol = normalizePoolPolicy(state.poolPolicyDrafts[sk] || (cfg && cfg.review_pool_policy));
        pol.tags.splice(idx, 1);
        state.poolPolicyDrafts[sk] = pol;
        state.poolPolicyDirty[sk] = true;
        render();
      });
    });
    document.querySelectorAll('[data-ext-tag-idx]').forEach(cb => {
      cb.addEventListener('change', () => {
        const sk = activeSettingsKey();
        const idx = Number(cb.getAttribute('data-ext-tag-idx'));
        const list = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x));
        if (!sk || !list[idx]) return;
        const set = new Set(Array.isArray(list[idx].tags) ? list[idx].tags : []);
        if (cb.checked) set.add(cb.value); else set.delete(cb.value);
        list[idx].tags = [...set];
        state.externalPoolDrafts[sk] = list;
        state.externalPoolDirty[sk] = true;
        syncUnifiedSaveBarDom();
      });
    });
    const focusAddBtn = document.getElementById('btn-focus-add-ext');
    if (focusAddBtn) {
      focusAddBtn.addEventListener('click', () => openAddExternalSeatModal());
    }
    document.querySelectorAll('[data-open-add-ext-modal]').forEach(btn => {
      btn.addEventListener('click', () => openAddExternalSeatModal());
    });
    const addModalBackdrop = document.getElementById('add-ext-seat-modal');
    if (addModalBackdrop) {
      addModalBackdrop.addEventListener('click', () => closeAddExternalSeatModal());
    }
    const closeAddModalBtn = document.getElementById('btn-close-add-ext-modal');
    if (closeAddModalBtn) {
      closeAddModalBtn.addEventListener('click', () => closeAddExternalSeatModal());
    }
    const cancelAddModalBtn = document.getElementById('btn-cancel-add-ext-modal');
    if (cancelAddModalBtn) {
      cancelAddModalBtn.addEventListener('click', () => closeAddExternalSeatModal());
    }
    document.querySelectorAll('[data-add-ext-tag]').forEach(cb => {
      cb.addEventListener('change', () => {
        const set = new Set(Array.isArray(state.addSeatDraft.tags) ? state.addSeatDraft.tags : []);
        if (cb.checked) set.add(cb.value); else set.delete(cb.value);
        state.addSeatDraft = Object.assign({}, state.addSeatDraft, { tags: [...set] });
      });
    });

    const clearPoolBtn = document.getElementById('btn-clear-ext-pool');
    if (clearPoolBtn) {
      clearPoolBtn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        if (!sk) return;
        state.externalPoolDrafts[sk] = [];
        state.externalPoolDirty[sk] = true;
        render();
      });
    }
    const disableAllProjExtBtn = document.getElementById('btn-disable-all-proj-ext');
    if (disableAllProjExtBtn) {
      disableAllProjExtBtn.addEventListener('click', () => {
        const sk = activeSettingsKey();
        if (!sk) return;
        state.externalPoolDrafts[sk] = (state.externalPoolDrafts[sk] || []).map(x => Object.assign({}, x, { enabled: false }));
        state.externalPoolDirty[sk] = true;
        render();
      });
    }
    const addPresetSel = document.getElementById('add-ext-preset');
    if (addPresetSel) {
      addPresetSel.addEventListener('change', () => {
        const preset = addPresetSel.value;
        const tpl = REVIEWER_PRESETS[preset] || (preset === 'custom'
          ? REVIEWER_PRESETS.custom
          : { adapter_id: preset, label: '', model_id: '', reasoning_effort: 'medium', purposes: 'card_review, plan_review' });
        const nextModel = defaultModelForAdapter(tpl.adapter_id) || tpl.model_id;
        state.addSeatDraft = Object.assign({}, state.addSeatDraft, {
          preset,
          adapter_id: tpl.adapter_id,
          model_id: nextModel,
          model_custom: false,
          reasoning_effort: clampEffortFor(tpl.adapter_id, nextModel, state.addSeatDraft.reasoning_effort || tpl.reasoning_effort),
          purposes: tpl.purposes,
        });
        render();
      });
    }
    const addReasoningSel = document.getElementById('add-ext-reasoning-select');
    if (addReasoningSel) {
      addReasoningSel.addEventListener('change', () => {
        state.addSeatDraft = Object.assign({}, state.addSeatDraft, { reasoning_effort: addReasoningSel.value });
      });
    }
    const addModelSel = document.getElementById('add-ext-model-select');
    if (addModelSel) {
      addModelSel.addEventListener('change', () => {
        if (addModelSel.value === '__custom__') {
          state.addSeatDraft = Object.assign({}, state.addSeatDraft, { model_custom: true });
        } else {
          state.addSeatDraft = Object.assign({}, state.addSeatDraft, {
            model_custom: false,
            model_id: addModelSel.value,
            reasoning_effort: clampEffortFor(state.addSeatDraft.adapter_id, addModelSel.value, state.addSeatDraft.reasoning_effort),
          });
        }
        render();
      });
    }
    document.querySelectorAll('[data-add-ext]').forEach(el => {
      el.addEventListener('input', () => {
        const field = el.getAttribute('data-add-ext');
        if (field) {
          const next = Object.assign({}, state.addSeatDraft, { [field]: el.value });
          if (field === 'adapter_id' && findAdapterMeta(el.value.trim())) {
            next.model_custom = false;
            next.model_id = defaultModelForAdapter(el.value.trim());
            state.addSeatDraft = next;
            render();
            return;
          }
          state.addSeatDraft = next;
        }
      });
    });
    const addExtBtn = document.getElementById('btn-add-ext-seat');
    if (addExtBtn) addExtBtn.addEventListener('click', () => addExternalSeatToDraft());

    document.querySelectorAll('[data-reset-seat]').forEach(btn => {
      btn.addEventListener('click', () => resetReviewSeat(btn.getAttribute('data-reset-seat')));
    });
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (e) => {
      if (e && e.key === 'Escape' && state.addSeatModalOpen) {
        closeAddExternalSeatModal();
      }
    });
  }

  applyUiTheme(state.uiTheme, false);

  // Auto-exchange one-time #pair=<code> URL fragment (never logged by HTTP server) and immediately strip fragment!
  function consumeHashPairingIfPresent() {
    const hashMatch = /^#pair=([^&]+)/.exec(window.location.hash || '');
    if (!hashMatch) return false;
    let code = '';
    try { code = decodeURIComponent(hashMatch[1]).trim(); } catch (_) { return false; }
    if (!code) return false;
    try { window.history.replaceState(null, '', window.location.pathname + (window.location.search || '')); } catch (_) {}
    pairWithCode(code, { fromHash: true });
    return true;
  }

  if (!consumeHashPairingIfPresent()) {
    render();
    void tryResumeSession();
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('hashchange', () => {
      consumeHashPairingIfPresent();
    });
  }

  // Silently refresh ephemeral CSRF / origin key when tab regains focus after a service restart (zero DOM re-render).
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => {
      if (state.paired && !document.hidden) refreshCurrentSessionMeta().catch(() => {});
    });
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (state.paired && !document.hidden) refreshCurrentSessionMeta().catch(() => {});
    });
  }

  // Live refresh loop (skips settings forms & active inputs/drags so folds, dropdowns, and edits never reset!).
  setInterval(() => {
    if (!state.paired || document.hidden) return;
    // Keep in-memory CSRF token synced across silent service restarts without disturbing form drafts.
    refreshCurrentSessionMeta().catch(() => {});
    if (state.draggingProjectId || state.confirmRemoveProjectId || state.settingsSaveBusy) return;
    if (isGlobalSettingsView() || state.activeTab === 'settings') return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
    if (state.selectedProjectId) loadProjectData(state.selectedProjectId).catch(() => {});
    else loadBootstrap().catch(() => {});
  }, 5000);
})();
`;

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function applySecurityHeaders(reply: HttpReply, csp: string): void {
  reply.header('content-security-policy', csp);
  reply.header('x-frame-options', 'DENY');
  reply.header('x-content-type-options', 'nosniff');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('cross-origin-resource-policy', 'same-origin');
}

function rejectCrossSiteWebUiFetch(
  request: HttpRequest,
  allowedOrigin?: string,
  allowTopLevelDocumentNavigate = false,
): void {
  const secFetchSite = request.headers['sec-fetch-site'];
  const isTopLevelDocNavigate =
    allowTopLevelDocumentNavigate &&
    request.method.toUpperCase() === 'GET' &&
    request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['sec-fetch-dest'] === 'document';
  if (secFetchSite === 'cross-site' && !isTopLevelDocNavigate) {
    throw new ProtocolError('FORBIDDEN', 'Cross-site requests to the local Web UI are denied.');
  }
  const origin = request.headers.origin;
  const host = request.headers.host;
  const isOpaqueFileOriginNav = isTopLevelDocNavigate && origin === 'null';
  if (allowedOrigin) {
    if (origin !== undefined && origin !== allowedOrigin && !isOpaqueFileOriginNav) {
      throw new ProtocolError('FORBIDDEN', 'Cross-origin request to the local Web UI are denied.');
    }
    if (host && `http://${host.toLowerCase()}` !== allowedOrigin.toLowerCase()) {
      throw new ProtocolError('FORBIDDEN', 'Unexpected Host header for local Web UI.');
    }
  } else if (origin !== undefined && host && origin.toLowerCase() !== `http://${host.toLowerCase()}` && !isOpaqueFileOriginNav) {
    throw new ProtocolError('FORBIDDEN', 'Cross-origin request to the local Web UI is denied.');
  }
}

export interface WebUiRuntimeMetadata {
  readonly version?: string;
  readonly install_channel?: string;
}

export function mountBuiltInWebUi(
  app: HttpApp,
  hub: MultiProjectHub,
  runtimeMeta?: WebUiRuntimeMetadata,
): void {
  const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

  app.get('/assets/styles.css', async (request, reply) => {
    rejectCrossSiteWebUiFetch(request, hub.allowed_origin);
    applySecurityHeaders(reply, csp);
    reply.type('text/css; charset=utf-8').send(WEB_UI_CSS);
  });

  app.get('/assets/app.js', async (request, reply) => {
    rejectCrossSiteWebUiFetch(request, hub.allowed_origin);
    applySecurityHeaders(reply, csp);
    reply.type('application/javascript; charset=utf-8').send(WEB_UI_JS);
  });

  // Public credential-free HTML shell — NEVER embeds bearer_token or csrf_token!
  // Embeds ONLY static public bilingual UI labels so first render works immediately in both en and zh-CN!
  app.get('/', async (request, reply) => {
    // Allow top-level browser document navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`)
    // so Windows/Linux `file://` redirect trampolines can land on `/#pair=<code>` without hitting HTTP 403,
    // while keeping cross-site fetch/XHR/iframe/asset/API requests strictly forbidden.
    rejectCrossSiteWebUiFetch(request, hub.allowed_origin, true);
    applySecurityHeaders(reply, csp);
    const query = request.query as { lang?: string; ui_locale?: string } | undefined;
    const rawLang = query?.lang ?? query?.ui_locale;
    let initialLocale: Locale = hub.getLocale();
    if (rawLang === 'en' || rawLang === 'zh-CN') {
      initialLocale = rawLang;
    } else if (!hub.hasPersistedLocale()) {
      const acceptLang = String(request.headers['accept-language'] ?? '').toLowerCase();
      if (acceptLang.startsWith('en')) initialLocale = 'en';
      else if (acceptLang.startsWith('zh')) initialLocale = 'zh-CN';
    }
    const publicBootstrap = {
      initial_locale: initialLocale,
      pairing_required: true,
      catalogs: PUBLIC_UI_CATALOGS,
      ...(runtimeMeta?.version ? { app_version: runtimeMeta.version } : {}),
      ...(runtimeMeta?.install_channel ? { install_channel: runtimeMeta.install_channel } : {}),
    };
    const html = `<!doctype html>
<html lang="${initialLocale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${PUBLIC_UI_CATALOGS[initialLocale]['ui.brand'] ?? 'Milestone Flow'}</title>
  <link rel="stylesheet" href="/assets/styles.css" />
</head>
<body>
  <div id="app"></div>
  <script id="mf-bootstrap-config" type="application/json">${escapeInlineJson(publicBootstrap)}</script>
  <script src="/assets/app.js" defer></script>
</body>
</html>`;
    reply.type('text/html; charset=utf-8').send(html);
  });
}
