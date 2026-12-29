import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { openCompatSqlite } from '../storage/sqlite-compat.ts';
import type { Locale } from '../locales/messages.ts';
import {
  isValidReasoningEffort,
  VALID_REASONING_EFFORTS,
  type ReasoningEffort,
} from '../domain/execution/adapters.ts';
import { ProtocolError } from '../protocol/errors.ts';
import {
  readDiscoveredCliCatalogCache,
  type DiscoveredCliFamilyCatalog,
} from '../adapters/cli-model-discovery.ts';
import type {
  ExternalReviewerSeatProjection,
  InternalReviewSeatProjection,
  PrimaryHostId,
  ProjectSettingsProjection,
  ReviewPoolPolicyProjection,
  ReviewPoolTagDefinition,
  RoleSeatMatrixProjection,
  RoleSeatProjection,
} from '../server/multi-project-hub.ts';

export interface EffectiveConcurrencyConfig {
  writing_attempts_per_project: number;
  total_active_operations: number;
}

export interface ProjectConfigProposalOverrides {
  writing_attempts_per_project?: number;
  review_default?: CanonicalReviewDefault;
  role_seats?: RoleSeatMatrixProjection;
  external_reviewer_pool?: ExternalReviewerSeatProjection[];
  review_pool_policy?: { strategy: 'priority' | 'round_robin' };
}

export interface ProjectConfigProposal {
  proposal_id: string;
  project_id: string;
  source_host: string;
  rationale: string;
  proposed_at: string;
  status: 'pending' | 'adopted' | 'dismissed';
  resolved_at: string | null;
  proposed_overrides: ProjectConfigProposalOverrides;
}

export interface PersistedRuntimePreferences {
  ui_locale: Locale | null;
  machine_defaults: Record<string, unknown>;
  /** Keys explicitly saved via machine default update (never overwritten by older SQLite rows). */
  explicit_machine_defaults?: string[];
  project_overrides: Record<string, Record<string, unknown>>;
  /** Explicit per-project tombstones for reset/inherited keys so historical project_settings_revisions
   * rows in project_db CANNOT resurrect cleared overrides! */
  cleared_project_overrides?: Record<string, string[]>;
  internal_review_seat?: InternalReviewSeatProjection;
  external_reviewer_pool?: ExternalReviewerSeatProjection[];
  role_seats?: RoleSeatMatrixProjection;
  review_pool_policy?: ReviewPoolPolicyProjection;
  project_internal_review_overrides?: Record<string, InternalReviewSeatProjection>;
  project_external_reviewer_overrides?: Record<string, ExternalReviewerSeatProjection[]>;
  project_role_seat_overrides?: Record<string, RoleSeatMatrixProjection>;
  project_review_pool_policy_overrides?: Record<string, ReviewPoolPolicyProjection>;
  project_display_order?: string[];
  project_display_names?: Record<string, string>;
  removed_project_ids?: string[];
  project_config_proposals?: Record<string, ProjectConfigProposal>;
}

export interface AdapterModelOption {
  id: string;
  label: string;
  label_zh: string;
  supported_efforts?: readonly ReasoningEffort[];
  default_effort?: ReasoningEffort | null;
}

export interface AdapterCatalogDiscoveryMeta {
  source: string;
  observed_version: string | null;
  discovered_at: string;
  model_count: number;
}

export interface AdapterCatalogEntry {
  adapter_id: string;
  family: string;
  role_kind: 'worker' | 'reviewer' | 'both';
  label: string;
  label_zh: string;
  default_model: string | null;
  default_efforts: readonly ReasoningEffort[];
  models: AdapterModelOption[];
  discovery?: AdapterCatalogDiscoveryMeta | null;
}

const CODEX_EFFORTS_PERSISTENT: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const CODEX_EFFORTS_ULTRA: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX_EFFORTS_MAX: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_EFFORTS_XHIGH: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const CLAUDE_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const GROK_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

// Aligned directly with Codex CLI (`0.179.0-alpha.5.1`) embedded visible models & supported_reasoning_levels.
const CODEX_MODELS: AdapterModelOption[] = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra (Flagship · up to persistent)', label_zh: 'GPT-6.3-Astra（旗舰 · 最高支持 persistent）', supported_efforts: CODEX_EFFORTS_PERSISTENT, default_effort: 'medium' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol (Balanced · up to ultra)', label_zh: 'GPT-6.2-Sol（均衡主力 · 最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra (Deep Reasoning · up to ultra)', label_zh: 'GPT-6.2-Astra（深度推理 · 最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (up to ultra)', label_zh: 'GPT-6.1 Terra（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol (up to ultra)', label_zh: 'GPT-6.1-Sol（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra (up to ultra)', label_zh: 'GPT-6-Astra（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol (up to ultra)', label_zh: 'GPT-6-Sol（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna (Fast · up to max)', label_zh: 'GPT-6-Luna（轻量快速 · 最高支持 max）', supported_efforts: CODEX_EFFORTS_MAX, default_effort: 'medium' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol (up to ultra)', label_zh: 'GPT-5.6-Sol（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra (up to ultra)', label_zh: 'GPT-5.6-Terra（最高支持 ultra）', supported_efforts: CODEX_EFFORTS_ULTRA, default_effort: 'medium' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna (Fast · up to max)', label_zh: 'GPT-5.6-Luna（轻量 · 最高支持 max）', supported_efforts: CODEX_EFFORTS_MAX, default_effort: 'medium' },
  { id: 'gpt-5.5', label: 'GPT-5.5 (up to xhigh)', label_zh: 'GPT-5.5（最高支持 xhigh）', supported_efforts: CODEX_EFFORTS_XHIGH, default_effort: 'medium' },
];

// Aligned directly with Claude Code CLI (`2.1.352`) model catalog & `--effort (low|medium|high|xhigh|max)`.
const CLAUDE_MODELS: AdapterModelOption[] = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 (Frontier Reasoning)', label_zh: 'Claude Fable 5.2（旗舰深度推理）', supported_efforts: CLAUDE_EFFORTS, default_effort: 'high' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (Architecture / Deep Review)', label_zh: 'Claude Opus 5.5（主持架构 / 复杂修复 / 深度审核）', supported_efforts: CLAUDE_EFFORTS, default_effort: 'high' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Default Balanced Coding & Review)', label_zh: 'Claude Sonnet 5.5（默认均衡实现 / 常规修复 / 独立审核）', supported_efforts: CLAUDE_EFFORTS, default_effort: 'medium' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (Fast Lightweight)', label_zh: 'Claude Haiku 5.5（高速轻量）', supported_efforts: CLAUDE_EFFORTS, default_effort: 'low' },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8 (Previous Gen Opus)', label_zh: 'Claude Opus 4.8（上一代深度模型）', supported_efforts: CLAUDE_EFFORTS, default_effort: 'high' },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', label_zh: 'Claude Opus 4.7', supported_efforts: CLAUDE_EFFORTS, default_effort: 'high' },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', label_zh: 'Claude Opus 4.6', supported_efforts: CLAUDE_EFFORTS, default_effort: 'high' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', label_zh: 'Claude Sonnet 4.6', supported_efforts: CLAUDE_EFFORTS, default_effort: 'medium' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', label_zh: 'Claude Haiku 4.5', supported_efforts: CLAUDE_EFFORTS, default_effort: 'low' },
];

// Aligned directly with Grok CLI (`1.0.67`) models & `--reasoning-effort (low|medium|high|xhigh)`.
const GROK_MODELS: AdapterModelOption[] = [
  { id: 'grok-4.7', label: 'Grok 4.7 (Flagship Review)', label_zh: 'Grok 4.7（旗舰跨家族审核）', supported_efforts: GROK_EFFORTS, default_effort: 'medium' },
  { id: 'grok-4.7-high-fast', label: 'Grok 4.7 High Fast', label_zh: 'Grok 4.7 High Fast（高速深度）', supported_efforts: GROK_EFFORTS, default_effort: 'high' },
  { id: 'grok-4.6', label: 'Grok 4.6', label_zh: 'Grok 4.6', supported_efforts: GROK_EFFORTS, default_effort: 'medium' },
  { id: 'grok-4.5', label: 'Grok 4.5 (CLI Default)', label_zh: 'Grok 4.5（CLI 默认）', supported_efforts: GROK_EFFORTS, default_effort: 'medium' },
  { id: 'grok-4.20-0309-reasoning', label: 'Grok 4.20 Reasoning', label_zh: 'Grok 4.20 Reasoning（推理版）', supported_efforts: GROK_EFFORTS, default_effort: 'high' },
];

const OPENCODE_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high'];
const OPENCODE_MODELS: AdapterModelOption[] = [
  { id: 'anthropic/claude-sonnet-4-6', label: 'Anthropic Claude Sonnet 4.6 (via OpenCode)', label_zh: 'Anthropic Claude Sonnet 4.6（via OpenCode）', supported_efforts: OPENCODE_EFFORTS, default_effort: 'medium' },
  { id: 'openai/gpt-5', label: 'OpenAI GPT-5 (via OpenCode)', label_zh: 'OpenAI GPT-5（via OpenCode）', supported_efforts: OPENCODE_EFFORTS, default_effort: 'medium' },
  { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro (via OpenCode)', label_zh: 'Google Gemini 2.5 Pro（via OpenCode）', supported_efforts: OPENCODE_EFFORTS, default_effort: 'medium' },
];

// Aligned directly with Antigravity (`agy 1.6.0`) `agy models` & `--effort (none|low|medium|high|xhigh|max)`.
const AGY_GEMINI_MODELS: AdapterModelOption[] = [
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', label_zh: 'Gemini 4 Neon (XHigh · 深度架构/复杂修复)', supported_efforts: AGY_EFFORTS, default_effort: 'xhigh' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', label_zh: 'Gemini 4 Neon (High · 主持架构/复杂修复)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', label_zh: 'Gemini 4 Neon (Medium · 默认均衡实现/内审)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', label_zh: 'Gemini 4 Neon (Low · 快速轻量)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', label_zh: 'Gemini 4 Carbon (High)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)', label_zh: 'Gemini 4 Carbon (Medium)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)', label_zh: 'Gemini 4 Carbon (Low)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', label_zh: 'Gemini Helium (XHigh)', supported_efforts: AGY_EFFORTS, default_effort: 'xhigh' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)', label_zh: 'Gemini Helium (High)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', label_zh: 'Gemini Helium (Medium)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)', label_zh: 'Gemini Helium (Low)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', label_zh: 'Gemini 4 Hydrogen (XHigh)', supported_efforts: AGY_EFFORTS, default_effort: 'xhigh' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', label_zh: 'Gemini 4 Hydrogen (High)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', label_zh: 'Gemini 4 Hydrogen (Medium)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', label_zh: 'Gemini 4 Hydrogen (Low)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', label_zh: 'Orchestrator (Neon · 编排主持)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', label_zh: 'Orchestrator (Carbon · 编排主持)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High · via AGY)', label_zh: 'Claude Opus 5.5 (High · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium · via AGY)', label_zh: 'Claude Opus 5.5 (Medium · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low · via AGY)', label_zh: 'Claude Opus 5.5 (Low · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High · via AGY)', label_zh: 'Claude Sonnet 5.5 (High · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'high' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium · via AGY)', label_zh: 'Claude Sonnet 5.5 (Medium · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'medium' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low · via AGY)', label_zh: 'Claude Sonnet 5.5 (Low · AGY 托管)', supported_efforts: AGY_EFFORTS, default_effort: 'low' },
];

export const ADAPTER_MODEL_CATALOG: readonly AdapterCatalogEntry[] = [
  {
    adapter_id: 'codex-cli',
    family: 'codex',
    role_kind: 'worker',
    label: 'Codex CLI',
    label_zh: 'Codex CLI',
    default_model: 'gpt-6.3-astra',
    default_efforts: CODEX_EFFORTS_PERSISTENT,
    models: CODEX_MODELS,
  },
  {
    adapter_id: 'codex-cli-reviewer',
    family: 'codex',
    role_kind: 'reviewer',
    label: 'Codex CLI Reviewer (Read-Only)',
    label_zh: 'Codex CLI 审核器（只读隔离）',
    default_model: 'gpt-6.3-astra',
    default_efforts: CODEX_EFFORTS_PERSISTENT,
    models: CODEX_MODELS,
  },
  {
    adapter_id: 'claude-cli',
    family: 'claude',
    role_kind: 'worker',
    label: 'Claude Code CLI',
    label_zh: 'Claude Code CLI',
    default_model: 'claude-sonnet-5-5',
    default_efforts: CLAUDE_EFFORTS,
    models: CLAUDE_MODELS,
  },
  {
    adapter_id: 'claude-cli-reviewer',
    family: 'claude',
    role_kind: 'reviewer',
    label: 'Claude Code Reviewer',
    label_zh: 'Claude Code 审核器',
    default_model: 'claude-sonnet-5-5',
    default_efforts: CLAUDE_EFFORTS,
    models: CLAUDE_MODELS,
  },
  {
    adapter_id: 'agy-cli',
    family: 'agy',
    role_kind: 'worker',
    label: 'Antigravity (AGY) CLI',
    label_zh: 'Antigravity (AGY) CLI',
    default_model: 'gemini-4-neon-medium',
    default_efforts: AGY_EFFORTS,
    models: AGY_GEMINI_MODELS,
  },
  {
    adapter_id: 'agy-reviewer',
    family: 'agy',
    role_kind: 'reviewer',
    label: 'Antigravity (AGY) Reviewer',
    label_zh: 'Antigravity (AGY) 审核器',
    default_model: 'gemini-4-neon-medium',
    default_efforts: AGY_EFFORTS,
    models: AGY_GEMINI_MODELS,
  },
  {
    adapter_id: 'grok-cli',
    family: 'grok',
    role_kind: 'worker',
    label: 'Grok Build (Grok) CLI',
    label_zh: 'Grok Build (Grok) CLI',
    default_model: 'grok-4.7',
    default_efforts: GROK_EFFORTS,
    models: GROK_MODELS,
  },
  {
    adapter_id: 'grok-cli-reviewer',
    family: 'grok',
    role_kind: 'reviewer',
    label: 'Grok CLI Reviewer (Read-Only)',
    label_zh: 'Grok CLI 审核器（只读隔离）',
    default_model: 'grok-4.7',
    default_efforts: GROK_EFFORTS,
    models: GROK_MODELS,
  },
  {
    adapter_id: 'opencode-cli',
    family: 'opencode',
    role_kind: 'worker',
    label: 'OpenCode CLI',
    label_zh: 'OpenCode CLI',
    default_model: 'anthropic/claude-sonnet-4-6',
    default_efforts: OPENCODE_EFFORTS,
    models: OPENCODE_MODELS,
  },
  {
    adapter_id: 'opencode-cli-reviewer',
    family: 'opencode',
    role_kind: 'reviewer',
    label: 'OpenCode CLI Reviewer (Read-Only)',
    label_zh: 'OpenCode CLI 审核器（只读隔离）',
    default_model: 'anthropic/claude-sonnet-4-6',
    default_efforts: OPENCODE_EFFORTS,
    models: OPENCODE_MODELS,
  },
  {
    adapter_id: 'host-self',
    family: 'host',
    role_kind: 'both',
    label: 'Active Host Default',
    label_zh: '跟随当前宿主默认',
    default_model: null,
    default_efforts: ['low', 'medium', 'high'],
    models: [],
  },
];

function mergeCatalogEntryWithDiscovery(
  base: AdapterCatalogEntry,
  disc: DiscoveredCliFamilyCatalog,
): AdapterCatalogEntry {
  if (!disc || disc.models.length === 0) return base;
  const baseById = new Map(base.models.map((m) => [m.id, m]));
  const mergedModels: AdapterModelOption[] = disc.models.map((dm) => {
    const existing = baseById.get(dm.id);
    return {
      id: dm.id,
      label: existing?.label ?? dm.label,
      label_zh: existing?.label_zh ?? dm.label_zh,
      supported_efforts:
        dm.supported_efforts && dm.supported_efforts.length > 0
          ? dm.supported_efforts
          : (existing?.supported_efforts ?? disc.default_efforts),
      default_effort: dm.default_effort ?? existing?.default_effort ?? null,
    };
  });
  return {
    ...base,
    default_model: disc.default_model ?? base.default_model,
    default_efforts: disc.default_efforts.length > 0 ? disc.default_efforts : base.default_efforts,
    models: mergedModels,
    discovery: {
      source: disc.source,
      observed_version: disc.observed_version,
      discovered_at: disc.discovered_at,
      model_count: mergedModels.length,
    },
  };
}

/** Merge built-in adapter model catalog with zero-token live-discovered CLI models persisted under `controlRoot`. */
export function readEffectiveAdapterModelCatalog(
  controlRoot: string | null | undefined,
): AdapterCatalogEntry[] {
  const cache = readDiscoveredCliCatalogCache(controlRoot);
  const discoveredFamilies = cache.families;
  if (!discoveredFamilies || Object.keys(discoveredFamilies).length === 0) {
    return [...ADAPTER_MODEL_CATALOG];
  }
  const knownFamilies = new Set(ADAPTER_MODEL_CATALOG.map((e) => e.family));
  const merged: AdapterCatalogEntry[] = [];
  let hostSelfEntry: AdapterCatalogEntry | null = null;
  for (const entry of ADAPTER_MODEL_CATALOG) {
    if (entry.adapter_id === 'host-self') {
      hostSelfEntry = entry;
      continue;
    }
    const disc = discoveredFamilies[entry.family];
    merged.push(disc && disc.models.length > 0 ? mergeCatalogEntryWithDiscovery(entry, disc) : entry);
  }
  // Surface any newly discovered future third-party CLI family (e.g. dsh, zcode) automatically for external review seats!
  for (const [fam, disc] of Object.entries(discoveredFamilies)) {
    if (knownFamilies.has(fam) || !disc || disc.models.length === 0) continue;
    const slug = fam.replace(/[^a-z0-9._-]/gi, '').toLowerCase();
    if (!slug) continue;
    const adapterId = slug.endsWith('-reviewer') ? slug : `${slug}-reviewer`;
    const title = slug.replace(/-cli$/, '').toUpperCase();
    merged.push({
      adapter_id: adapterId,
      family: fam,
      role_kind: 'reviewer',
      label: `${title} CLI Reviewer (Discovered)`,
      label_zh: `${title} CLI 审核器（自动探测）`,
      default_model: disc.default_model ?? disc.models[0]?.id ?? null,
      default_efforts: disc.default_efforts.length > 0 ? disc.default_efforts : ['low', 'medium', 'high'],
      models: disc.models.map((dm) => ({
        id: dm.id,
        label: dm.label,
        label_zh: dm.label_zh,
        supported_efforts: dm.supported_efforts ?? disc.default_efforts,
        default_effort: dm.default_effort ?? null,
      })),
      discovery: {
        source: disc.source,
        observed_version: disc.observed_version,
        discovered_at: disc.discovered_at,
        model_count: disc.models.length,
      },
    });
  }
  if (hostSelfEntry) merged.push(hostSelfEntry);
  return merged;
}

export interface HostSeatPreset {
  host_id: PrimaryHostId;
  label: string;
  label_zh: string;
  description: string;
  description_zh: string;
  role_seats: RoleSeatMatrixProjection;
  external_reviewer_pool: ExternalReviewerSeatProjection[];
}

export const HOST_SEAT_PRESETS: Record<PrimaryHostId, HostSeatPreset> = {
  codex: {
    host_id: 'codex',
    label: 'Codex CLI',
    label_zh: 'Codex CLI',
    description: 'Codex handles coordination, coding, repair, and native-Seatbelt internal review; external review defaults to off and can be enabled below.',
    description_zh: '由 Codex CLI 承担主持、实现、修复与只读内审；默认无外审，可在下方按需勾选启用跨家族外审。',
    role_seats: {
      primary_host: 'codex',
      seats: {
        coordinator: { label: 'Codex 主持席位', adapter_id: 'codex-cli', model_id: 'gpt-6.3-astra', reasoning_effort: 'high', enabled: true },
        implementation: { label: 'Codex 实现席位', adapter_id: 'codex-cli', model_id: 'gpt-6.2-sol', reasoning_effort: 'medium', enabled: true },
        repair: { label: 'Codex 常规修复席位', adapter_id: 'codex-cli', model_id: 'gpt-6.2-sol', reasoning_effort: 'medium', enabled: true },
        complex_repair: { label: 'Codex 复杂修复席位', adapter_id: 'codex-cli', model_id: 'gpt-6.3-astra', reasoning_effort: 'xhigh', enabled: true },
        internal_review: { label: 'Codex 只读独立内审', adapter_id: 'codex-cli-reviewer', model_id: 'gpt-6.2-sol', reasoning_effort: 'medium', enabled: true },
      },
    },
    external_reviewer_pool: [],
  },
  claude: {
    host_id: 'claude',
    label: 'Claude Code',
    label_zh: 'Claude Code',
    description: 'Claude Code handles coordination (Opus 5.5), coding & repair (Sonnet 5.5), complex repair (Opus 5.5), and internal review; external review defaults to off and can be added on demand below.',
    description_zh: '由 Claude Code 承担主持与复杂修复（Opus 5.5）、常规实现/修复与内审（Sonnet 5.5）；默认无外审，可在下方按需新建外审席位。',
    role_seats: {
      primary_host: 'claude',
      seats: {
        coordinator: { label: 'Claude 主持席位', adapter_id: 'claude-cli', model_id: 'claude-opus-5-5', reasoning_effort: 'high', enabled: true },
        implementation: { label: 'Claude 实现席位', adapter_id: 'claude-cli', model_id: 'claude-sonnet-5-5', reasoning_effort: 'medium', enabled: true },
        repair: { label: 'Claude 常规修复席位', adapter_id: 'claude-cli', model_id: 'claude-sonnet-5-5', reasoning_effort: 'medium', enabled: true },
        complex_repair: { label: 'Claude 复杂修复席位', adapter_id: 'claude-cli', model_id: 'claude-opus-5-5', reasoning_effort: 'xhigh', enabled: true },
        internal_review: { label: 'Claude 独立内审', adapter_id: 'claude-cli-reviewer', model_id: 'claude-sonnet-5-5', reasoning_effort: 'medium', enabled: true },
      },
    },
    external_reviewer_pool: [],
  },
  agy: {
    host_id: 'agy',
    label: 'Antigravity (AGY / Gemini)',
    label_zh: 'Antigravity (AGY / Gemini)',
    description: 'Antigravity (Gemini) handles coordination, coding, repair, and host-internal review; external review defaults to off and can be added on demand below.',
    description_zh: '由 Antigravity (Gemini) 承担主持、实现、修复与宿主内审；默认无外审，可在下方按需新建外审席位。',
    role_seats: {
      primary_host: 'agy',
      seats: {
        coordinator: { label: 'Antigravity 主持席位', adapter_id: 'agy-cli', model_id: 'gemini-4-neon-high', reasoning_effort: 'high', enabled: true },
        implementation: { label: 'Antigravity 实现席位', adapter_id: 'agy-cli', model_id: 'gemini-4-neon-medium', reasoning_effort: 'medium', enabled: true },
        repair: { label: 'Antigravity 常规修复席位', adapter_id: 'agy-cli', model_id: 'gemini-4-neon-medium', reasoning_effort: 'medium', enabled: true },
        complex_repair: { label: 'Antigravity 复杂修复席位', adapter_id: 'agy-cli', model_id: 'gemini-4-neon-high', reasoning_effort: 'high', enabled: true },
        internal_review: { label: 'Antigravity 宿主内审', adapter_id: 'agy-reviewer', model_id: 'gemini-4-neon-medium', reasoning_effort: 'medium', enabled: true },
      },
    },
    external_reviewer_pool: [],
  },
  opencode: {
    host_id: 'opencode',
    label: 'OpenCode (CLI / App)',
    label_zh: 'OpenCode（CLI / App）',
    description: 'OpenCode handles coordination, coding, repair, and tool-less isolated internal review via provider/model routing; external review defaults to off and can be added below.',
    description_zh: '由 OpenCode 承担主持、实现、修复与无工具只读内审（按 provider/model 自动联动模型列表）；默认无外审，可在下方按需新建跨家族外审席位。',
    role_seats: {
      primary_host: 'opencode',
      seats: {
        coordinator: { label: 'OpenCode 主持席位', adapter_id: 'opencode-cli', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'high', enabled: true },
        implementation: { label: 'OpenCode 实现席位', adapter_id: 'opencode-cli', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'medium', enabled: true },
        repair: { label: 'OpenCode 常规修复席位', adapter_id: 'opencode-cli', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'medium', enabled: true },
        complex_repair: { label: 'OpenCode 复杂修复席位', adapter_id: 'opencode-cli', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'high', enabled: true },
        internal_review: { label: 'OpenCode 只读独立内审', adapter_id: 'opencode-cli-reviewer', model_id: 'anthropic/claude-sonnet-4-6', reasoning_effort: 'medium', enabled: true },
      },
    },
    external_reviewer_pool: [],
  },
  grokbuild: {
    host_id: 'grokbuild',
    label: 'Grok Build (Grok CLI)',
    label_zh: 'Grok Build（Grok CLI）',
    description: 'Grok Build handles coordination, coding, repair, and sandboxed read-only internal review; external review defaults to off and can be added below.',
    description_zh: '由 Grok Build（Grok CLI）承担主持、实现、修复与沙箱只读内审；默认无外审，可在下方按需新建跨家族外审席位。',
    role_seats: {
      primary_host: 'grokbuild',
      seats: {
        coordinator: { label: 'Grok Build 主持席位', adapter_id: 'grok-cli', model_id: 'grok-4.7', reasoning_effort: 'high', enabled: true },
        implementation: { label: 'Grok Build 实现席位', adapter_id: 'grok-cli', model_id: 'grok-4.7', reasoning_effort: 'medium', enabled: true },
        repair: { label: 'Grok Build 常规修复席位', adapter_id: 'grok-cli', model_id: 'grok-4.7', reasoning_effort: 'medium', enabled: true },
        complex_repair: { label: 'Grok Build 复杂修复席位', adapter_id: 'grok-cli', model_id: 'grok-4.7', reasoning_effort: 'xhigh', enabled: true },
        internal_review: { label: 'Grok Build 只读独立内审', adapter_id: 'grok-cli-reviewer', model_id: 'grok-4.7', reasoning_effort: 'medium', enabled: true },
      },
    },
    external_reviewer_pool: [],
  },
};

const VALID_PRIMARY_HOSTS = new Set<PrimaryHostId>(['codex', 'claude', 'agy', 'opencode', 'grokbuild']);
const ROLE_SEAT_KEYS = ['coordinator', 'implementation', 'repair', 'complex_repair', 'internal_review'] as const;

export const PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER: Record<PrimaryHostId, string> = {
  codex: 'codex-cli-reviewer',
  claude: 'claude-cli-reviewer',
  agy: 'agy-reviewer',
  opencode: 'opencode-cli-reviewer',
  grokbuild: 'grok-cli-reviewer',
};

const KNOWN_WORKER_ADAPTER_IDS = new Set([
  'codex-cli',
  'codex',
  'claude-cli',
  'agy-cli',
  'agy',
  'opencode-cli',
  'grok-cli',
  'grokbuild-cli',
]);

const KNOWN_REVIEWER_ADAPTER_IDS = new Set([
  'codex-cli-reviewer',
  'claude-cli-reviewer',
  'agy-reviewer',
  'agy-cli-reviewer',
  'opencode-cli-reviewer',
  'grok-cli-reviewer',
  'grokbuild-cli-reviewer',
  'host-self',
]);

function assertSeatAdapterMatchesRole(adapterId: string, expectedKind: 'worker' | 'reviewer', fieldLabel: string): void {
  const lower = adapterId.trim().toLowerCase();
  if (expectedKind === 'worker') {
    if (KNOWN_REVIEWER_ADAPTER_IDS.has(lower) || lower.endsWith('-reviewer')) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `${fieldLabel}.adapter_id "${adapterId}" is a reviewer adapter and cannot be assigned to a worker role.`,
      );
    }
  } else {
    if (KNOWN_WORKER_ADAPTER_IDS.has(lower)) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `${fieldLabel}.adapter_id "${adapterId}" is a worker adapter and cannot be assigned to a review role.`,
      );
    }
  }
}

function validateRoleSeatEntry(
  raw: unknown,
  defaultAdapterId: string,
  expectedKind: 'worker' | 'reviewer',
  fieldLabel: string,
): RoleSeatProjection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', `${fieldLabel} must be an object.`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.label !== 'string' || !rec.label.trim() || rec.label.trim().length > 120) {
    throw new ProtocolError('INVALID_ARGUMENT', `${fieldLabel}.label must be a non-empty string (<= 120 chars).`);
  }
  if (rec.enabled !== undefined && typeof rec.enabled !== 'boolean') {
    throw new ProtocolError('INVALID_ARGUMENT', `${fieldLabel}.enabled must be a boolean when provided.`);
  }
  const adapterId =
    rec.adapter_id === null || rec.adapter_id === undefined || rec.adapter_id === ''
      ? defaultAdapterId
      : typeof rec.adapter_id === 'string' && ADAPTER_SLUG_RE.test(rec.adapter_id.trim())
        ? rec.adapter_id.trim()
        : null;
  if (!adapterId) {
    throw new ProtocolError('INVALID_ARGUMENT', `${fieldLabel}.adapter_id must be a valid adapter identifier.`);
  }
  assertSeatAdapterMatchesRole(adapterId, expectedKind, fieldLabel);
  return {
    label: rec.label.trim(),
    adapter_id: adapterId,
    model_id: sanitizeOptionalModelId(rec.model_id),
    reasoning_effort: sanitizeReasoningEffort(rec.reasoning_effort),
    enabled: true,
  };
}

export function validateRoleSeatMatrix(raw: unknown): RoleSeatMatrixProjection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'role_seats must be an object.');
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.primary_host !== 'string' || !VALID_PRIMARY_HOSTS.has(rec.primary_host as PrimaryHostId)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'role_seats.primary_host must be "codex", "claude", "agy", "opencode", or "grokbuild".');
  }
  const primaryHost = rec.primary_host as PrimaryHostId;
  if (!rec.seats || typeof rec.seats !== 'object' || Array.isArray(rec.seats)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'role_seats.seats must be an object.');
  }
  const rawSeats = rec.seats as Record<string, unknown>;
  const presetSeats = HOST_SEAT_PRESETS[primaryHost].role_seats.seats;
  const hostInternalAdapter = PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[primaryHost];
  const validatedSeats = {} as RoleSeatMatrixProjection['seats'];
  for (const key of ROLE_SEAT_KEYS) {
    const entry = rawSeats[key] ?? presetSeats[key];
    const defaultAdapterId = key === 'internal_review' ? hostInternalAdapter : presetSeats[key].adapter_id;
    const expectedKind = key === 'internal_review' ? 'reviewer' : 'worker';
    validatedSeats[key] = validateRoleSeatEntry(entry, defaultAdapterId, expectedKind, `role_seats.seats.${key}`);
  }
  return {
    primary_host: primaryHost,
    seats: validatedSeats,
  };
}

export const RECOMMENDED_REVIEW_TAGS: ReviewPoolTagDefinition[] = [
  {
    tag_id: 'preset-review-security',
    name: '安全与权限',
    priority: 10,
    description: '涉及身份认证、权限判断、数据隔离、敏感信息保护或安全边界。',
  },
  {
    tag_id: 'preset-review-execution',
    name: '执行与恢复',
    priority: 20,
    description: '涉及任务调度、并发、重试、状态流转、进程启停、中断恢复或资源记账。',
  },
  {
    tag_id: 'preset-review-architecture',
    name: '架构与集成',
    priority: 30,
    description: '涉及模块边界、公共接口、协议兼容、数据迁移、跨模块协作或安装发布。',
  },
  {
    tag_id: 'preset-review-logic',
    name: '复杂逻辑',
    priority: 40,
    description: '涉及算法、复杂计算、多条件分支、性能取舍以及难以直观判断的边界情况。',
  },
  {
    tag_id: 'preset-review-general',
    name: '常规质量',
    priority: 50,
    description: '常规功能实现、测试覆盖、文档一致性和基础代码规范核查。',
  },
];

export const DEFAULT_REVIEW_POOL_POLICY: ReviewPoolPolicyProjection = {
  strategy: 'priority',
  tags: structuredClone(RECOMMENDED_REVIEW_TAGS),
};

export function validateReviewPoolPolicy(raw: unknown): ReviewPoolPolicyProjection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'review_pool_policy must be an object.');
  }
  const rec = raw as Record<string, unknown>;
  const strategy = rec.strategy === 'round_robin' ? 'round_robin' : rec.strategy === 'priority' ? 'priority' : null;
  if (!strategy) {
    throw new ProtocolError('INVALID_ARGUMENT', 'review_pool_policy.strategy must be "priority" or "round_robin".');
  }
  if (!Array.isArray(rec.tags) || rec.tags.length > 30) {
    throw new ProtocolError('INVALID_ARGUMENT', 'review_pool_policy.tags must be an array of at most 30 tags.');
  }
  const seen = new Set<string>();
  const tags: ReviewPoolTagDefinition[] = [];
  for (let i = 0; i < rec.tags.length; i += 1) {
    const t = rec.tags[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw new ProtocolError('INVALID_ARGUMENT', `review_pool_policy.tags[${i}] must be an object.`);
    }
    const tRec = t as Record<string, unknown>;
    const tagId = typeof tRec.tag_id === 'string' && ADAPTER_SLUG_RE.test(tRec.tag_id.trim()) ? tRec.tag_id.trim() : null;
    if (!tagId) {
      throw new ProtocolError('INVALID_ARGUMENT', `review_pool_policy.tags[${i}].tag_id is invalid.`);
    }
    if (seen.has(tagId)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Duplicate review tag_id "${tagId}".`);
    }
    seen.add(tagId);
    const name = typeof tRec.name === 'string' ? tRec.name.trim() : '';
    if (!name || name.length > 80) {
      throw new ProtocolError('INVALID_ARGUMENT', `review_pool_policy.tags[${i}].name must be 1..80 chars.`);
    }
    const priority = tRec.priority === undefined ? (i + 1) * 10 : Number(tRec.priority);
    if (!Number.isInteger(priority) || priority < 1 || priority > 999) {
      throw new ProtocolError('INVALID_ARGUMENT', `review_pool_policy.tags[${i}].priority must be 1..999.`);
    }
    const description = typeof tRec.description === 'string' ? tRec.description.trim().slice(0, 500) : '';
    tags.push({ tag_id: tagId, name, priority, description });
  }
  tags.sort((a, b) => a.priority - b.priority || a.tag_id.localeCompare(b.tag_id));
  return { strategy, tags };
}

const DEFAULT_INTERNAL_REVIEW_SEAT: InternalReviewSeatProjection = {
  label: 'Internal Self-Review',
  adapter_id: 'codex-cli-reviewer',
  model_id: null,
  reasoning_effort: 'medium',
  enabled: true,
};

// External reviewer pool starts empty: users explicitly create the CLI + model + reasoning seats they want.
const DEFAULT_EXTERNAL_REVIEWER_POOL: ExternalReviewerSeatProjection[] = [];

const ADAPTER_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_SEAT_STATUS = new Set(['available', 'activated', 'disabled', 'parked', 'unverified']);

function sanitizeOptionalModelId(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ProtocolError('INVALID_ARGUMENT', 'model_id must be a string or null.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 120 || /[\r\n\0]/.test(trimmed)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'model_id must be <= 120 chars without control characters.');
  }
  return trimmed;
}

function sanitizeReasoningEffort(raw: unknown): ReasoningEffort | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (!isValidReasoningEffort(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', `reasoning_effort must be one of ${VALID_REASONING_EFFORTS.join(', ')}, or null.`);
  }
  return raw;
}

export function validateInternalReviewSeat(
  raw: unknown,
  defaultAdapterId = 'codex-cli-reviewer',
): InternalReviewSeatProjection {
  return validateRoleSeatEntry(raw, defaultAdapterId, 'reviewer', 'internal_review_seat');
}

export function validateExternalReviewerPool(raw: unknown): ExternalReviewerSeatProjection[] {
  if (!Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'external_reviewer_pool must be an array.');
  }
  if (raw.length > 20) {
    throw new ProtocolError('INVALID_ARGUMENT', 'external_reviewer_pool supports at most 20 seats.');
  }
  const seenIds = new Set<string>();
  const out: ExternalReviewerSeatProjection[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}] must be an object.`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.adapter_id !== 'string' || !ADAPTER_SLUG_RE.test(rec.adapter_id.trim())) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].adapter_id is invalid.`);
    }
    const adapterId = rec.adapter_id.trim();
    assertSeatAdapterMatchesRole(adapterId, 'reviewer', `external_reviewer_pool[${i}]`);
    const rawSeatId = typeof rec.seat_id === 'string' && rec.seat_id.trim() ? rec.seat_id.trim() : adapterId;
    if (!ADAPTER_SLUG_RE.test(rawSeatId)) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].seat_id is invalid.`);
    }
    if (seenIds.has(rawSeatId)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Duplicate external reviewer seat_id "${rawSeatId}".`);
    }
    seenIds.add(rawSeatId);
    if (typeof rec.label !== 'string' || !rec.label.trim() || rec.label.trim().length > 120) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].label must be a non-empty string (<= 120 chars).`);
    }
    if (typeof rec.enabled !== 'boolean') {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].enabled must be a boolean.`);
    }
    const priority = rec.priority === undefined ? (i + 1) * 10 : Number(rec.priority);
    if (!Number.isInteger(priority) || priority < 1 || priority > 999) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].priority must be an integer between 1 and 999.`);
    }
    const rawStatus = typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : rec.enabled ? 'available' : 'disabled';
    if (!VALID_SEAT_STATUS.has(rawStatus)) {
      throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].status "${rawStatus}" is unsupported.`);
    }
    let purposes: string[] = ['card_review'];
    if (rec.purposes !== undefined) {
      if (!Array.isArray(rec.purposes) || rec.purposes.length > 10) {
        throw new ProtocolError('INVALID_ARGUMENT', `external_reviewer_pool[${i}].purposes must be an array of at most 10 items.`);
      }
      const cleanPurposes = rec.purposes
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter((p) => p.length > 0 && p.length <= 64);
      purposes = [...new Set(cleanPurposes)];
    }
    const tags = Array.isArray(rec.tags)
      ? [...new Set(rec.tags.filter((t): t is string => typeof t === 'string' && ADAPTER_SLUG_RE.test(t.trim())).map((t) => t.trim()))]
      : undefined;
    const observedVersion =
      typeof rec.observed_version === 'string' && rec.observed_version.trim()
        ? rec.observed_version.trim().slice(0, 80)
        : null;
    out.push({
      seat_id: rawSeatId,
      adapter_id: adapterId,
      label: rec.label.trim(),
      model_id: sanitizeOptionalModelId(rec.model_id),
      reasoning_effort: sanitizeReasoningEffort(rec.reasoning_effort),
      priority,
      enabled: rec.enabled,
      status: rawStatus,
      purposes,
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(observedVersion ? { observed_version: observedVersion } : {}),
    });
  }
  return out.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || (a.seat_id ?? a.adapter_id).localeCompare(b.seat_id ?? b.adapter_id));
}

export const MACHINE_ONLY_SETTING_KEYS: ReadonlySet<string> = new Set([
  'total_active_operations',
  'login_startup',
  'design_content_languages',
]);

export const PROJECT_OVERRIDABLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  'writing_attempts_per_project',
  'review_default',
]);

export type CanonicalReviewDefault = 'required' | 'when_configured' | 'disabled';

/** Normalize PF1 canonical review_default values while tolerating legacy aliases (strict/standard/off). */
export function normalizeReviewDefaultValue(value: unknown): CanonicalReviewDefault | null {
  if (value === 'required' || value === 'strict') return 'required';
  if (value === 'when_configured' || value === 'standard') return 'when_configured';
  if (value === 'disabled' || value === 'off') return 'disabled';
  return null;
}

const DEFAULT_MACHINE_SETTINGS: Record<string, unknown> = {
  total_active_operations: 4,
  login_startup: 'disabled',
  writing_attempts_per_project: 1,
  review_default: 'when_configured',
  design_content_languages: 'en',
};

const VALID_SETTING_KEYS = new Set([
  ...MACHINE_ONLY_SETTING_KEYS,
  ...PROJECT_OVERRIDABLE_SETTING_KEYS,
]);

function sanitizeStoredSettingsMap(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!allowedKeys.has(k)) continue;
    if (k === 'review_default') {
      const norm = normalizeReviewDefaultValue(v);
      if (norm !== null) out[k] = norm;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function prefsFilePath(controlRoot: string): string {
  return join(controlRoot, 'runtime-settings.json');
}

function readPrefsFile(controlRoot: string): PersistedRuntimePreferences {
  const path = prefsFilePath(controlRoot);
  if (!existsSync(path)) {
    return {
      ui_locale: null,
      machine_defaults: { ...DEFAULT_MACHINE_SETTINGS },
      explicit_machine_defaults: [],
      project_overrides: {},
      cleared_project_overrides: {},
    };
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersistedRuntimePreferences>;
    const rawMachine = raw.machine_defaults && typeof raw.machine_defaults === 'object' ? raw.machine_defaults : {};
    const sanitizedMachine = sanitizeStoredSettingsMap(rawMachine, VALID_SETTING_KEYS);
    const explicitMachine = Array.isArray(raw.explicit_machine_defaults)
      ? raw.explicit_machine_defaults.filter((k): k is string => typeof k === 'string' && VALID_SETTING_KEYS.has(k))
      : Object.keys(sanitizedMachine).filter((k) => sanitizedMachine[k] !== DEFAULT_MACHINE_SETTINGS[k]);
    const cleared: Record<string, string[]> = {};
    if (raw.cleared_project_overrides && typeof raw.cleared_project_overrides === 'object') {
      for (const [pid, keys] of Object.entries(raw.cleared_project_overrides)) {
        if (Array.isArray(keys)) {
          cleared[pid] = [...new Set(keys.filter((k): k is string => typeof k === 'string' && PROJECT_OVERRIDABLE_SETTING_KEYS.has(k)))];
        }
      }
    }
    const sanitizedProjectOverrides: Record<string, Record<string, unknown>> = {};
    if (raw.project_overrides && typeof raw.project_overrides === 'object') {
      for (const [pid, map] of Object.entries(raw.project_overrides)) {
        if (map && typeof map === 'object') {
          sanitizedProjectOverrides[pid] = sanitizeStoredSettingsMap(map as Record<string, unknown>, PROJECT_OVERRIDABLE_SETTING_KEYS);
        }
      }
    }
    return {
      ui_locale: raw.ui_locale === 'en' || raw.ui_locale === 'zh-CN' ? raw.ui_locale : null,
      machine_defaults: {
        ...DEFAULT_MACHINE_SETTINGS,
        ...sanitizedMachine,
      },
      explicit_machine_defaults: [...new Set(explicitMachine)],
      project_overrides: sanitizedProjectOverrides,
      cleared_project_overrides: cleared,
      ...(raw.internal_review_seat ? { internal_review_seat: raw.internal_review_seat } : {}),
      ...(Array.isArray(raw.external_reviewer_pool) ? { external_reviewer_pool: raw.external_reviewer_pool } : {}),
      ...(raw.role_seats ? { role_seats: raw.role_seats } : {}),
      ...(raw.review_pool_policy ? { review_pool_policy: raw.review_pool_policy } : {}),
      ...(raw.project_internal_review_overrides && typeof raw.project_internal_review_overrides === 'object'
        ? { project_internal_review_overrides: raw.project_internal_review_overrides }
        : {}),
      ...(raw.project_external_reviewer_overrides && typeof raw.project_external_reviewer_overrides === 'object'
        ? { project_external_reviewer_overrides: raw.project_external_reviewer_overrides }
        : {}),
      ...(raw.project_role_seat_overrides && typeof raw.project_role_seat_overrides === 'object'
        ? { project_role_seat_overrides: raw.project_role_seat_overrides }
        : {}),
      ...(raw.project_review_pool_policy_overrides && typeof raw.project_review_pool_policy_overrides === 'object'
        ? { project_review_pool_policy_overrides: raw.project_review_pool_policy_overrides }
        : {}),
      ...(Array.isArray(raw.project_display_order)
        ? { project_display_order: [...new Set(raw.project_display_order.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))] }
        : {}),
      ...(raw.project_display_names && typeof raw.project_display_names === 'object'
        ? { project_display_names: raw.project_display_names }
        : {}),
      ...(Array.isArray(raw.removed_project_ids)
        ? { removed_project_ids: [...new Set(raw.removed_project_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))] }
        : {}),
      ...(raw.project_config_proposals && typeof raw.project_config_proposals === 'object'
        ? { project_config_proposals: raw.project_config_proposals }
        : {}),
    };
  } catch {
    return {
      ui_locale: null,
      machine_defaults: { ...DEFAULT_MACHINE_SETTINGS },
      explicit_machine_defaults: [],
      project_overrides: {},
      cleared_project_overrides: {},
    };
  }
}

function writePrefsFile(controlRoot: string, prefs: PersistedRuntimePreferences): void {
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  const path = prefsFilePath(controlRoot);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(tmp, JSON.stringify(prefs, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** Also inspect formal `settings_revisions` / `project_settings_revisions` in SQLite when populated
 * so protocol settings commands and Web UI runtime settings stay 100% consistent — while STRICTLY
 * honoring explicit machine updates and per-project cleared/inherited tombstones! */
function overlayFormalSettingsFromDb(
  controlRoot: string,
  projectDb: Database.Database | null,
  baseDefaults: Record<string, unknown>,
  baseOverrides: Record<string, unknown>,
  explicitMachineDefaults: ReadonlySet<string>,
  clearedProjectOverrides: ReadonlySet<string>,
): { machine_defaults: Record<string, unknown>; project_overrides: Record<string, unknown> } {
  const machineDefaults = { ...baseDefaults };
  const projectOverrides = { ...baseOverrides };

  const ctrlDbPath = join(controlRoot, 'control.sqlite');
  if (existsSync(ctrlDbPath)) {
    try {
      const cDb = openCompatSqlite(ctrlDbPath, { readonly: true, busyTimeoutMs: 1000 });
      try {
        const hasTbl = Boolean(cDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings_revisions'").get());
        if (hasTbl) {
          const row = cDb.prepare('SELECT body FROM settings_revisions ORDER BY revision DESC LIMIT 1').get() as { body: string } | undefined;
          if (row) {
            const parsed = JSON.parse(row.body) as { values?: { review_default?: string; concurrency?: { writing_attempts_per_project?: number; total_active_operations?: number } } };
            if (parsed.values?.review_default && !explicitMachineDefaults.has('review_default')) {
              const normRev = normalizeReviewDefaultValue(parsed.values.review_default);
              if (normRev) machineDefaults.review_default = normRev;
            }
            if (parsed.values?.concurrency?.writing_attempts_per_project && !explicitMachineDefaults.has('writing_attempts_per_project')) {
              machineDefaults.writing_attempts_per_project = parsed.values.concurrency.writing_attempts_per_project;
            }
            if (parsed.values?.concurrency?.total_active_operations && !explicitMachineDefaults.has('total_active_operations')) {
              machineDefaults.total_active_operations = parsed.values.concurrency.total_active_operations;
            }
          }
        }
      } finally {
        cDb.close();
      }
    } catch { /* ignore */ }
  }

  if (projectDb) {
    try {
      const hasProjTbl = Boolean(projectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_settings_revisions'").get());
      if (hasProjTbl) {
        const row = projectDb.prepare('SELECT body FROM project_settings_revisions ORDER BY revision DESC LIMIT 1').get() as { body: string } | undefined;
        if (row) {
          const parsed = JSON.parse(row.body) as {
            mode?: string;
            overrides?: {
              review_default?: string;
              writing_attempts_per_project?: number;
              total_active_operations?: number;
              concurrency?: { writing_attempts_per_project?: number; total_active_operations?: number };
            };
          };
          if (parsed.mode !== 'inherit') {
            const revVal = parsed.overrides?.review_default;
            if (revVal !== undefined && !Object.hasOwn(baseOverrides, 'review_default') && !clearedProjectOverrides.has('review_default')) {
              const normRev = normalizeReviewDefaultValue(revVal);
              if (normRev) projectOverrides.review_default = normRev;
            }
            const writeVal = parsed.overrides?.writing_attempts_per_project ?? parsed.overrides?.concurrency?.writing_attempts_per_project;
            if (writeVal !== undefined && !Object.hasOwn(baseOverrides, 'writing_attempts_per_project') && !clearedProjectOverrides.has('writing_attempts_per_project')) {
              projectOverrides.writing_attempts_per_project = writeVal;
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  return { machine_defaults: machineDefaults, project_overrides: projectOverrides };
}

function validateAndNormalizeSettingValue(key: string, value: unknown): unknown {
  if (!VALID_SETTING_KEYS.has(key)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Unsupported runtime setting key "${key}".`);
  }
  if (key === 'writing_attempts_per_project' || key === 'total_active_operations') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 64) {
      throw new ProtocolError('INVALID_ARGUMENT', `Setting "${key}" must be an integer between 1 and 64.`);
    }
    return value;
  }
  if (key === 'review_default') {
    const normalized = normalizeReviewDefaultValue(value);
    if (!normalized) {
      throw new ProtocolError('INVALID_ARGUMENT', 'review_default must be "required", "when_configured", or "disabled".');
    }
    return normalized;
  }
  if (key === 'login_startup') {
    if (value !== 'enabled' && value !== 'disabled') {
      throw new ProtocolError('INVALID_ARGUMENT', 'login_startup must be "enabled" or "disabled".');
    }
    return value;
  }
  if (key === 'design_content_languages') {
    if (value !== 'en' && value !== 'en+zh-CN') {
      throw new ProtocolError('INVALID_ARGUMENT', 'design_content_languages must be "en" or "en+zh-CN".');
    }
    return value;
  }
  return value;
}

export function readPersistedLocale(controlRoot: string): Locale | null {
  return readPrefsFile(controlRoot).ui_locale;
}

export function writePersistedLocale(controlRoot: string, locale: Locale): Locale {
  if (locale !== 'en' && locale !== 'zh-CN') {
    throw new ProtocolError('INVALID_ARGUMENT', 'Locale must be "en" or "zh-CN".');
  }
  const prefs = readPrefsFile(controlRoot);
  prefs.ui_locale = locale;
  writePrefsFile(controlRoot, prefs);
  return locale;
}

/** Read machine-wide runtime defaults and default seat/reviewer configuration without requiring a project. */
export function readRuntimeMachineSettings(controlRoot: string): ProjectSettingsProjection {
  const prefs = readPrefsFile(controlRoot);
  const explicitMachine = new Set(prefs.explicit_machine_defaults ?? []);
  const merged = overlayFormalSettingsFromDb(
    controlRoot,
    null,
    prefs.machine_defaults,
    {},
    explicitMachine,
    new Set(),
  );
  const baseRoleSeats = prefs.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats;
  const resolvedRoleSeats: RoleSeatMatrixProjection = {
    ...structuredClone(baseRoleSeats),
    origin: 'inherited',
  };
  for (const k of ROLE_SEAT_KEYS) {
    if (resolvedRoleSeats.seats[k]) resolvedRoleSeats.seats[k].enabled = true;
  }
  const baseInternal = prefs.internal_review_seat ?? resolvedRoleSeats.seats.internal_review ?? DEFAULT_INTERNAL_REVIEW_SEAT;
  const hostBoundInternalAdapter = PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[resolvedRoleSeats.primary_host];
  const resolvedInternal: InternalReviewSeatProjection = {
    ...structuredClone(baseInternal),
    enabled: true,
    origin: 'inherited',
  };
  resolvedRoleSeats.seats.internal_review = {
    label: resolvedInternal.label,
    adapter_id: resolvedInternal.adapter_id ?? hostBoundInternalAdapter,
    model_id: resolvedInternal.model_id,
    reasoning_effort: resolvedInternal.reasoning_effort ?? null,
    enabled: true,
  };
  const baseExternal = Array.isArray(prefs.external_reviewer_pool)
    ? prefs.external_reviewer_pool
    : DEFAULT_EXTERNAL_REVIEWER_POOL;
  const resolvedExternal = structuredClone(baseExternal).sort(
    (a, b) => (a.priority ?? 100) - (b.priority ?? 100) || (a.seat_id ?? a.adapter_id).localeCompare(b.seat_id ?? b.adapter_id),
  );
  const basePolicy = prefs.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY;
  const resolvedPoolPolicy: ReviewPoolPolicyProjection = {
    ...structuredClone(basePolicy),
    origin: 'inherited',
  };
  return {
    machine_defaults: merged.machine_defaults,
    project_overrides: {},
    role_seats: resolvedRoleSeats,
    internal_review_seat: resolvedInternal,
    external_reviewer_pool: resolvedExternal,
    external_reviewer_pool_origin: 'inherited',
    review_pool_policy: resolvedPoolPolicy,
  };
}

function isActiveExternalReviewerSeat(seat: ExternalReviewerSeatProjection): boolean {
  return seat.enabled === true && (seat.status === 'available' || seat.status === 'activated');
}

function isCardReviewEligibleExternalSeat(seat: ExternalReviewerSeatProjection): boolean {
  return (
    isActiveExternalReviewerSeat(seat) &&
    (!Array.isArray(seat.purposes) || seat.purposes.length === 0 || seat.purposes.includes('card_review'))
  );
}

export function readRuntimeProjectSettings(
  controlRoot: string,
  projectId: string,
  projectDb: Database.Database | null = null,
): ProjectSettingsProjection {
  const prefs = readPrefsFile(controlRoot);
  const rawOverrides = prefs.project_overrides[projectId] ?? {};
  const explicitMachine = new Set(prefs.explicit_machine_defaults ?? []);
  const clearedProject = new Set(prefs.cleared_project_overrides?.[projectId] ?? []);
  const merged = overlayFormalSettingsFromDb(
    controlRoot,
    projectDb,
    prefs.machine_defaults,
    rawOverrides,
    explicitMachine,
    clearedProject,
  );
  const projRoleOverride = prefs.project_role_seat_overrides?.[projectId];
  const baseRoleSeats = prefs.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats;
  const resolvedRoleSeats: RoleSeatMatrixProjection = {
    ...structuredClone(projRoleOverride ?? baseRoleSeats),
    origin: projRoleOverride ? 'project_override' : 'inherited',
  };
  for (const k of ROLE_SEAT_KEYS) {
    if (resolvedRoleSeats.seats[k]) resolvedRoleSeats.seats[k].enabled = true;
  }

  const projInternalOverride = prefs.project_internal_review_overrides?.[projectId];
  const baseInternal = prefs.internal_review_seat ?? resolvedRoleSeats.seats.internal_review ?? DEFAULT_INTERNAL_REVIEW_SEAT;
  const effectiveInternal = projInternalOverride ?? (projRoleOverride ? projRoleOverride.seats.internal_review : baseInternal);
  const hostBoundInternalAdapter = PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[resolvedRoleSeats.primary_host];
  const resolvedInternal: InternalReviewSeatProjection = {
    ...structuredClone(effectiveInternal),
    enabled: true,
    origin: projInternalOverride || projRoleOverride ? 'project_override' : 'inherited',
  };
  resolvedRoleSeats.seats.internal_review = {
    label: resolvedInternal.label,
    adapter_id: resolvedInternal.adapter_id ?? hostBoundInternalAdapter,
    model_id: resolvedInternal.model_id,
    reasoning_effort: resolvedInternal.reasoning_effort ?? null,
    enabled: true,
  };

  const baseExternal = Array.isArray(prefs.external_reviewer_pool)
    ? prefs.external_reviewer_pool
    : DEFAULT_EXTERNAL_REVIEWER_POOL;
  const globalBySeatId = new Map(baseExternal.map((s) => [s.seat_id ?? s.adapter_id, s]));
  const basePolicy = prefs.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY;
  const validGlobalTagIds = new Set((basePolicy.tags ?? []).map((t) => t.tag_id));

  const projExternalOverride = prefs.project_external_reviewer_overrides?.[projectId];
  const filteredProjectExternal = projExternalOverride
    ? projExternalOverride
        .filter((s) => {
          const g = globalBySeatId.get(s.seat_id ?? s.adapter_id);
          // R1-05: Never splice a changed global adapter_id onto stale project model/effort settings.
          return Boolean(g && s.adapter_id === g.adapter_id);
        })
        .map((s) => {
          const g = globalBySeatId.get(s.seat_id ?? s.adapter_id)!;
          const filteredTags = Array.isArray(s.tags)
            ? s.tags.filter((t) => validGlobalTagIds.has(t))
            : [];
          const safeEffort =
            typeof s.reasoning_effort === 'string' && isValidReasoningEffort(s.reasoning_effort)
              ? s.reasoning_effort
              : s.reasoning_effort === null
                ? null
                : (g.reasoning_effort ?? null);
          const safeModel =
            typeof s.model_id === 'string' && s.model_id.trim().length > 0
              ? s.model_id.trim()
              : (g.model_id ?? null);
          return {
            ...structuredClone(s),
            adapter_id: g.adapter_id,
            model_id: safeModel,
            reasoning_effort: safeEffort,
            tags: filteredTags,
          };
        })
    : null;
  // R1-05 + P2 + P3-a: If a project override had active/card-review seats and global removal/adapter drift
  // eliminated ALL active or card-review seats (including when only explicitly disabled seats remain),
  // fall back to inheriting the global pool instead of silently stranding the project with zero external review.
  // If the project explicitly saved `[]` OR had zero active seats (all seats disabled), preserve the disabled override!
  const overrideHadActiveSeat = Boolean(
    projExternalOverride && projExternalOverride.some(isActiveExternalReviewerSeat),
  );
  const overrideHadCardSeat = Boolean(
    projExternalOverride && projExternalOverride.some(isCardReviewEligibleExternalSeat),
  );
  const retainedHasActiveSeat = Boolean(
    filteredProjectExternal && filteredProjectExternal.some(isActiveExternalReviewerSeat),
  );
  const retainedHasCardSeat = Boolean(
    filteredProjectExternal && filteredProjectExternal.some(isCardReviewEligibleExternalSeat),
  );
  const fellBackToGlobalExternal = Boolean(
    filteredProjectExternal !== null &&
      ((overrideHadActiveSeat && !retainedHasActiveSeat) ||
        (overrideHadCardSeat && !retainedHasCardSeat)),
  );
  const effectiveExternalRaw =
    filteredProjectExternal !== null && !fellBackToGlobalExternal
      ? filteredProjectExternal
      : structuredClone(baseExternal);
  const resolvedExternal = effectiveExternalRaw.sort(
    (a, b) => (a.priority ?? 100) - (b.priority ?? 100) || (a.seat_id ?? a.adapter_id).localeCompare(b.seat_id ?? b.adapter_id),
  );

  // Review tags dictionary is machine-wide ONLY; projects may override selection strategy while always inheriting global tags.
  const projPolicyOverride = prefs.project_review_pool_policy_overrides?.[projectId];
  const resolvedPoolPolicy: ReviewPoolPolicyProjection = {
    strategy: projPolicyOverride?.strategy ?? basePolicy.strategy,
    tags: structuredClone(basePolicy.tags),
    origin: projPolicyOverride ? 'project_override' : 'inherited',
  };

  return {
    machine_defaults: merged.machine_defaults,
    project_overrides: merged.project_overrides,
    role_seats: resolvedRoleSeats,
    internal_review_seat: resolvedInternal,
    external_reviewer_pool: resolvedExternal,
    external_reviewer_pool_origin: projExternalOverride && !fellBackToGlobalExternal ? 'project_override' : 'inherited',
    review_pool_policy: resolvedPoolPolicy,
  };
}

export function updateMachineReviewSeats(
  controlRoot: string,
  input: {
    role_seats?: unknown;
    internal_review_seat?: unknown;
    external_reviewer_pool?: unknown;
    review_pool_policy?: unknown;
  },
): {
  role_seats?: RoleSeatMatrixProjection;
  internal_review_seat?: InternalReviewSeatProjection;
  external_reviewer_pool?: ExternalReviewerSeatProjection[];
  review_pool_policy?: ReviewPoolPolicyProjection;
} {
  const prefs = readPrefsFile(controlRoot);
  const out: {
    role_seats?: RoleSeatMatrixProjection;
    internal_review_seat?: InternalReviewSeatProjection;
    external_reviewer_pool?: ExternalReviewerSeatProjection[];
    review_pool_policy?: ReviewPoolPolicyProjection;
  } = {};
  if (input.role_seats !== undefined) {
    const validated = validateRoleSeatMatrix(input.role_seats);
    prefs.role_seats = validated;
    prefs.internal_review_seat = structuredClone(validated.seats.internal_review);
    out.role_seats = validated;
    out.internal_review_seat = prefs.internal_review_seat;
  }
  if (input.internal_review_seat !== undefined) {
    const defaultInternalAdapter = prefs.role_seats
      ? PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[prefs.role_seats.primary_host]
      : 'codex-cli-reviewer';
    const validated = validateInternalReviewSeat(input.internal_review_seat, defaultInternalAdapter);
    prefs.internal_review_seat = validated;
    if (prefs.role_seats) {
      prefs.role_seats.seats.internal_review = {
        label: validated.label,
        adapter_id: validated.adapter_id ?? prefs.role_seats.seats.internal_review.adapter_id,
        model_id: validated.model_id,
        reasoning_effort: validated.reasoning_effort ?? null,
        enabled: validated.enabled,
      };
    }
    out.internal_review_seat = validated;
  }
  if (input.external_reviewer_pool !== undefined) {
    const validated = validateExternalReviewerPool(input.external_reviewer_pool);
    const nextGlobalBySeatId = new Map(validated.map((s) => [s.seat_id ?? s.adapter_id, s]));
    prefs.external_reviewer_pool = validated;
    // R1-05 + P2 + P3-a: Invalidate any per-project external seat override whose global seat was removed or changed CLI adapter family.
    // - If the project had active/card-review external seat(s) and global drift removed ALL active or card-review seats
    //   (even if disabled seat entries remain), delete the stale override so the project falls back to inheriting the global pool
    //   rather than silently downgrading external review from required to optional.
    // - If the project explicitly saved `[]` or had zero active seats (all disabled), preserve the disabled override so external review stays OFF!
    if (prefs.project_external_reviewer_overrides) {
      for (const [pid, projSeats] of Object.entries(prefs.project_external_reviewer_overrides)) {
        if (!Array.isArray(projSeats)) continue;
        if (projSeats.length === 0) continue;
        const hadActiveSeat = projSeats.some(isActiveExternalReviewerSeat);
        const hadCardSeat = projSeats.some(isCardReviewEligibleExternalSeat);
        const retained = projSeats.filter((ps) => {
          const key = ps.seat_id ?? ps.adapter_id;
          const g = nextGlobalBySeatId.get(key);
          return Boolean(g && ps.adapter_id === g.adapter_id);
        });
        const retainedHasActive = retained.some(isActiveExternalReviewerSeat);
        const retainedHasCard = retained.some(isCardReviewEligibleExternalSeat);
        if ((hadActiveSeat && !retainedHasActive) || (hadCardSeat && !retainedHasCard)) {
          delete prefs.project_external_reviewer_overrides[pid];
        } else {
          prefs.project_external_reviewer_overrides[pid] = retained;
        }
      }
    }
    // Keep review_default aligned to pool-derived mode so legacy required/disabled never conflicts with seat selection.
    prefs.machine_defaults.review_default = 'when_configured';
    out.external_reviewer_pool = validated;
  }
  if (input.review_pool_policy !== undefined) {
    const validated = validateReviewPoolPolicy(input.review_pool_policy);
    prefs.review_pool_policy = validated;
    out.review_pool_policy = validated;
  }
  if (
    out.role_seats === undefined &&
    out.internal_review_seat === undefined &&
    out.external_reviewer_pool === undefined &&
    out.review_pool_policy === undefined
  ) {
    throw new ProtocolError('INVALID_ARGUMENT', 'At least one of role_seats, internal_review_seat, external_reviewer_pool, or review_pool_policy is required.');
  }
  writePrefsFile(controlRoot, prefs);
  return out;
}

function applyProjectReviewSeatOverrideToPrefs(
  prefs: PersistedRuntimePreferences,
  projectId: string,
  input: {
    role_seats?: unknown;
    internal_review_seat?: unknown;
    external_reviewer_pool?: unknown;
    review_pool_policy?: unknown;
  },
): {
  role_seats?: RoleSeatMatrixProjection;
  internal_review_seat?: InternalReviewSeatProjection;
  external_reviewer_pool?: ExternalReviewerSeatProjection[];
  review_pool_policy?: ReviewPoolPolicyProjection;
} {
  const out: {
    role_seats?: RoleSeatMatrixProjection;
    internal_review_seat?: InternalReviewSeatProjection;
    external_reviewer_pool?: ExternalReviewerSeatProjection[];
    review_pool_policy?: ReviewPoolPolicyProjection;
  } = {};
  if (input.role_seats !== undefined) {
    const validated = validateRoleSeatMatrix(input.role_seats);
    prefs.project_role_seat_overrides = {
      ...(prefs.project_role_seat_overrides ?? {}),
      [projectId]: validated,
    };
    prefs.project_internal_review_overrides = {
      ...(prefs.project_internal_review_overrides ?? {}),
      [projectId]: structuredClone(validated.seats.internal_review),
    };
    out.role_seats = validated;
    out.internal_review_seat = structuredClone(validated.seats.internal_review);
  }
  if (input.internal_review_seat !== undefined) {
    const projectHost = prefs.project_role_seat_overrides?.[projectId]?.primary_host ?? prefs.role_seats?.primary_host;
    const defaultInternalAdapter = projectHost
      ? PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[projectHost]
      : 'codex-cli-reviewer';
    const validated = validateInternalReviewSeat(input.internal_review_seat, defaultInternalAdapter);
    prefs.project_internal_review_overrides = {
      ...(prefs.project_internal_review_overrides ?? {}),
      [projectId]: validated,
    };
    if (prefs.project_role_seat_overrides?.[projectId]) {
      prefs.project_role_seat_overrides[projectId]!.seats.internal_review = {
        label: validated.label,
        adapter_id: validated.adapter_id ?? prefs.project_role_seat_overrides[projectId]!.seats.internal_review.adapter_id,
        model_id: validated.model_id,
        reasoning_effort: validated.reasoning_effort ?? null,
        enabled: validated.enabled,
      };
    }
    out.internal_review_seat = validated;
  }
  const baseExternal = Array.isArray(prefs.external_reviewer_pool)
    ? prefs.external_reviewer_pool
    : DEFAULT_EXTERNAL_REVIEWER_POOL;
  const globalBySeatId = new Map(baseExternal.map((s) => [s.seat_id ?? s.adapter_id, s]));
  const basePolicy = prefs.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY;
  const validGlobalTagIds = new Set((basePolicy.tags ?? []).map((t) => t.tag_id));

  if (input.external_reviewer_pool !== undefined) {
    const validated = validateExternalReviewerPool(input.external_reviewer_pool);
    const boundPool: ExternalReviewerSeatProjection[] = [];
    for (const seat of validated) {
      const seatKey = seat.seat_id ?? seat.adapter_id;
      const globalSeat = globalBySeatId.get(seatKey);
      if (!globalSeat) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `External reviewer seat "${seatKey}" is not registered in Global Settings. Add it in Global Settings first.`,
        );
      }
      if (seat.adapter_id !== globalSeat.adapter_id) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `Project override cannot change CLI adapter of global seat "${seatKey}" from "${globalSeat.adapter_id}" to "${seat.adapter_id}".`,
        );
      }
      const filteredTags = Array.isArray(seat.tags)
        ? seat.tags.filter((t) => validGlobalTagIds.has(t))
        : [];
      boundPool.push({
        ...seat,
        adapter_id: globalSeat.adapter_id,
        tags: filteredTags,
      });
    }
    prefs.project_external_reviewer_overrides = {
      ...(prefs.project_external_reviewer_overrides ?? {}),
      [projectId]: boundPool,
    };
    if (prefs.project_overrides[projectId] && Object.hasOwn(prefs.project_overrides[projectId]!, 'review_default')) {
      delete prefs.project_overrides[projectId]!.review_default;
    }
    out.external_reviewer_pool = boundPool;
  }
  if (input.review_pool_policy !== undefined) {
    const validated = validateReviewPoolPolicy(input.review_pool_policy);
    // Review tag dictionary is global-only; project override stores selection strategy while always inheriting global tags.
    const projectPolicy: ReviewPoolPolicyProjection = {
      strategy: validated.strategy,
      tags: structuredClone(basePolicy.tags),
    };
    prefs.project_review_pool_policy_overrides = {
      ...(prefs.project_review_pool_policy_overrides ?? {}),
      [projectId]: projectPolicy,
    };
    out.review_pool_policy = projectPolicy;
  }
  if (
    out.role_seats === undefined &&
    out.internal_review_seat === undefined &&
    out.external_reviewer_pool === undefined &&
    out.review_pool_policy === undefined
  ) {
    throw new ProtocolError('INVALID_ARGUMENT', 'At least one of role_seats, internal_review_seat, external_reviewer_pool, or review_pool_policy is required.');
  }
  return out;
}

export function updateProjectReviewSeatOverride(
  controlRoot: string,
  projectId: string,
  input: {
    role_seats?: unknown;
    internal_review_seat?: unknown;
    external_reviewer_pool?: unknown;
    review_pool_policy?: unknown;
  },
): {
  role_seats?: RoleSeatMatrixProjection;
  internal_review_seat?: InternalReviewSeatProjection;
  external_reviewer_pool?: ExternalReviewerSeatProjection[];
  review_pool_policy?: ReviewPoolPolicyProjection;
} {
  const prefs = readPrefsFile(controlRoot);
  const out = applyProjectReviewSeatOverrideToPrefs(prefs, projectId, input);
  writePrefsFile(controlRoot, prefs);
  return out;
}

export function resetProjectReviewSeatOverride(
  controlRoot: string,
  projectId: string,
  target: 'role_seats' | 'internal_review_seat' | 'external_reviewer_pool' | 'all_seats',
): void {
  if (
    target !== 'role_seats' &&
    target !== 'internal_review_seat' &&
    target !== 'external_reviewer_pool' &&
    target !== 'all_seats'
  ) {
    throw new ProtocolError('INVALID_ARGUMENT', 'target must be "role_seats", "internal_review_seat", "external_reviewer_pool", or "all_seats".');
  }
  const prefs = readPrefsFile(controlRoot);
  if ((target === 'role_seats' || target === 'all_seats') && prefs.project_role_seat_overrides) {
    delete prefs.project_role_seat_overrides[projectId];
  }
  if ((target === 'internal_review_seat' || target === 'role_seats' || target === 'all_seats') && prefs.project_internal_review_overrides) {
    delete prefs.project_internal_review_overrides[projectId];
  }
  if ((target === 'external_reviewer_pool' || target === 'all_seats') && prefs.project_external_reviewer_overrides) {
    delete prefs.project_external_reviewer_overrides[projectId];
  }
  if ((target === 'external_reviewer_pool' || target === 'all_seats') && prefs.project_review_pool_policy_overrides) {
    delete prefs.project_review_pool_policy_overrides[projectId];
  }
  writePrefsFile(controlRoot, prefs);
}

export function updateMachineDefaultSetting(controlRoot: string, key: string, value: unknown): Record<string, unknown> {
  const normalized = validateAndNormalizeSettingValue(key, value);
  const prefs = readPrefsFile(controlRoot);
  prefs.machine_defaults[key] = normalized;
  prefs.explicit_machine_defaults = [...new Set([...(prefs.explicit_machine_defaults ?? []), key])];
  writePrefsFile(controlRoot, prefs);
  return { ...prefs.machine_defaults };
}

function applyProjectOverrideSettingToPrefs(
  prefs: PersistedRuntimePreferences,
  projectId: string,
  key: string,
  value: unknown,
): Record<string, unknown> {
  if (MACHINE_ONLY_SETTING_KEYS.has(key)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Setting "${key}" is machine-wide only and cannot be overridden per project.`);
  }
  const normalized = validateAndNormalizeSettingValue(key, value);
  const current = { ...(prefs.project_overrides[projectId] ?? {}) };
  current[key] = normalized;
  prefs.project_overrides[projectId] = current;
  const clearedMap = { ...(prefs.cleared_project_overrides ?? {}) };
  if (Array.isArray(clearedMap[projectId])) {
    clearedMap[projectId] = clearedMap[projectId]!.filter((k) => k !== key);
    if (clearedMap[projectId]!.length === 0) delete clearedMap[projectId];
  }
  prefs.cleared_project_overrides = clearedMap;
  return current;
}

export function updateProjectOverrideSetting(
  controlRoot: string,
  projectId: string,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const prefs = readPrefsFile(controlRoot);
  const current = applyProjectOverrideSettingToPrefs(prefs, projectId, key, value);
  writePrefsFile(controlRoot, prefs);
  return current;
}

export function resetProjectOverrideSetting(controlRoot: string, projectId: string, key: string): Record<string, unknown> {
  if (MACHINE_ONLY_SETTING_KEYS.has(key)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Setting "${key}" is machine-wide only and cannot be overridden per project.`);
  }
  if (!PROJECT_OVERRIDABLE_SETTING_KEYS.has(key)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Unsupported runtime setting key "${key}".`);
  }
  const prefs = readPrefsFile(controlRoot);
  const current = { ...(prefs.project_overrides[projectId] ?? {}) };
  delete current[key];
  prefs.project_overrides[projectId] = current;
  const clearedMap = { ...(prefs.cleared_project_overrides ?? {}) };
  clearedMap[projectId] = [...new Set([...(clearedMap[projectId] ?? []), key])];
  prefs.cleared_project_overrides = clearedMap;
  writePrefsFile(controlRoot, prefs);
  return current;
}

/** Read effective live concurrency limits directly for the scheduler/dispatch loop! */
export function readEffectiveConcurrency(
  controlRoot: string,
  projectId: string,
  projectDb: Database.Database | null = null,
): EffectiveConcurrencyConfig {
  const proj = readRuntimeProjectSettings(controlRoot, projectId, projectDb);
  const perProj =
    (proj.project_overrides.writing_attempts_per_project as number | undefined) ??
    (proj.machine_defaults.writing_attempts_per_project as number | undefined) ??
    1;
  const totalActive =
    (proj.machine_defaults.total_active_operations as number | undefined) ??
    4;
  return {
    writing_attempts_per_project: Math.max(1, Math.floor(perProj)),
    total_active_operations: Math.max(1, Math.floor(totalActive)),
  };
}

/** Validate a user-supplied workspace directory before registering it via the Web UI.
 * Rejects relative paths, non-directories, filesystem roots, home directory itself, system roots,
 * and Milestone Flow's own control/install directories. */
export function validateSafeWorkspacePathForRegistration(rawPath: string, controlRoot: string): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Workspace directory path is required.');
  }
  if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Workspace path contains invalid control characters.');
  }
  const expanded =
    trimmed === '~'
      ? homedir()
      : trimmed.startsWith('~/')
        ? join(homedir(), trimmed.slice(2))
        : trimmed;
  if (!isAbsolute(expanded)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Workspace path must be an absolute directory path.');
  }
  let canonical: string;
  try {
    canonical = realpathSync(expanded);
  } catch {
    throw new ProtocolError('INVALID_ARGUMENT', `Workspace directory does not exist: "${expanded}".`);
  }
  let st;
  try {
    st = statSync(canonical);
  } catch {
    throw new ProtocolError('INVALID_ARGUMENT', `Workspace directory is unreadable: "${canonical}".`);
  }
  if (!st.isDirectory()) {
    throw new ProtocolError('INVALID_ARGUMENT', `Workspace path is not a directory: "${canonical}".`);
  }

  let canonicalHome = homedir();
  try { canonicalHome = realpathSync(canonicalHome); } catch { /* keep raw */ }
  const forbiddenExact = new Set<string>([
    '/',
    canonicalHome,
    '/Users',
    '/home',
    '/System',
    '/Library',
    '/Applications',
    '/Volumes',
    '/private',
    '/private/etc',
    '/private/var',
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/var',
  ]);
  if (forbiddenExact.has(canonical)) {
    throw new ProtocolError('FORBIDDEN', `Refusing to register protected root or home directory "${canonical}". Select a specific project folder.`);
  }
  const forbiddenPrefixes = ['/System/', '/Library/', '/private/etc/', '/etc/', '/usr/', '/bin/', '/sbin/'];
  for (const pref of forbiddenPrefixes) {
    if (canonical.startsWith(pref)) {
      throw new ProtocolError('FORBIDDEN', `Refusing to register system directory "${canonical}".`);
    }
  }
  let canonicalControl = resolve(controlRoot);
  try { canonicalControl = realpathSync(controlRoot); } catch { /* keep resolved */ }
  if (canonical === canonicalControl || canonical.startsWith(canonicalControl + '/') || canonicalControl.startsWith(canonical + '/')) {
    throw new ProtocolError('FORBIDDEN', 'Workspace directory cannot overlap with Milestone Flow control data root.');
  }
  const mfHomeDir = join(canonicalHome, '.milestone-flow');
  if (canonical === mfHomeDir || canonical.startsWith(mfHomeDir + '/')) {
    throw new ProtocolError('FORBIDDEN', 'Workspace directory cannot be inside ~/.milestone-flow.');
  }
  return canonical;
}

export function readProjectDisplayOrder(controlRoot: string): string[] {
  return [...(readPrefsFile(controlRoot).project_display_order ?? [])];
}

export function writeProjectDisplayOrder(controlRoot: string, projectIds: readonly string[]): string[] {
  if (!Array.isArray(projectIds)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'project_ids must be an array of project IDs.');
  }
  const clean = [...new Set(projectIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))];
  const prefs = readPrefsFile(controlRoot);
  prefs.project_display_order = clean;
  writePrefsFile(controlRoot, prefs);
  return clean;
}

export function readProjectDisplayNames(controlRoot: string): Record<string, string> {
  return { ...(readPrefsFile(controlRoot).project_display_names ?? {}) };
}

export function setProjectDisplayName(controlRoot: string, projectId: string, displayName: string | null): void {
  const prefs = readPrefsFile(controlRoot);
  const names = { ...(prefs.project_display_names ?? {}) };
  const trimmed = typeof displayName === 'string' ? displayName.trim().slice(0, 120) : '';
  if (trimmed) names[projectId] = trimmed;
  else delete names[projectId];
  prefs.project_display_names = names;
  writePrefsFile(controlRoot, prefs);
}

export function readRemovedProjectIds(controlRoot: string): string[] {
  return [...(readPrefsFile(controlRoot).removed_project_ids ?? [])];
}

/** Remove a project from the console list and background scheduling WITHOUT deleting any local files or control.sqlite audit history. */
export function markProjectRemovedFromConsole(controlRoot: string, projectId: string): void {
  const prefs = readPrefsFile(controlRoot);
  prefs.removed_project_ids = [...new Set([...(prefs.removed_project_ids ?? []), projectId])];
  if (Array.isArray(prefs.project_display_order)) {
    prefs.project_display_order = prefs.project_display_order.filter((id) => id !== projectId);
  }
  writePrefsFile(controlRoot, prefs);
}

/** Re-admit a previously removed or freshly registered project into the active console list. */
export function restoreProjectToConsole(controlRoot: string, projectId: string, displayName?: string | null): void {
  const prefs = readPrefsFile(controlRoot);
  if (Array.isArray(prefs.removed_project_ids)) {
    prefs.removed_project_ids = prefs.removed_project_ids.filter((id) => id !== projectId);
  }
  const order = [...(prefs.project_display_order ?? [])];
  if (!order.includes(projectId)) order.push(projectId);
  prefs.project_display_order = order;
  if (displayName !== undefined) {
    const names = { ...(prefs.project_display_names ?? {}) };
    const trimmed = typeof displayName === 'string' ? displayName.trim().slice(0, 120) : '';
    if (trimmed) names[projectId] = trimmed;
    else delete names[projectId];
    prefs.project_display_names = names;
  }
  writePrefsFile(controlRoot, prefs);
}

/** Returns true when a project already has explicit per-project overrides (params, role seats, internal seat, or external pool). */
export function hasProjectCustomSettings(
  controlRoot: string,
  projectId: string,
  projectDb: Database.Database | null = null,
): boolean {
  const cfg = readRuntimeProjectSettings(controlRoot, projectId, projectDb);
  if (Object.keys(cfg.project_overrides).length > 0) return true;
  if (cfg.role_seats?.origin === 'project_override') return true;
  if (cfg.internal_review_seat.origin === 'project_override') return true;
  if (cfg.external_reviewer_pool_origin === 'project_override') return true;
  if (cfg.review_pool_policy?.origin === 'project_override') return true;
  return false;
}

export function readProjectConfigProposal(controlRoot: string, projectId: string): ProjectConfigProposal | null {
  const prop = readPrefsFile(controlRoot).project_config_proposals?.[projectId];
  return prop ? structuredClone(prop) : null;
}

/** Allow a host chat session to propose initial project-level default overrides ONLY when the project
 * has not yet been customized manually. NEVER mutates live settings until a human explicitly adopts it! */
export function proposeProjectDefaultConfig(
  controlRoot: string,
  projectId: string,
  input: {
    source_host?: unknown;
    rationale?: unknown;
    proposed_overrides?: unknown;
  },
  projectDb: Database.Database | null = null,
): ProjectConfigProposal {
  if (hasProjectCustomSettings(controlRoot, projectId, projectDb)) {
    throw new ProtocolError(
      'CONFLICT',
      'Project already has custom settings configured; host chat cannot overwrite existing project overrides.',
      'PROJECT_ALREADY_CONFIGURED',
    );
  }
  const sourceHost = typeof input.source_host === 'string' && input.source_host.trim()
    ? input.source_host.trim().slice(0, 64)
    : 'host-chat';
  const rationale = typeof input.rationale === 'string' && input.rationale.trim()
    ? input.rationale.trim().slice(0, 1000)
    : '';
  if (!rationale) {
    throw new ProtocolError('INVALID_ARGUMENT', 'rationale is required when proposing initial project defaults.');
  }
  if (!input.proposed_overrides || typeof input.proposed_overrides !== 'object' || Array.isArray(input.proposed_overrides)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'proposed_overrides object is required.');
  }
  const rawOv = input.proposed_overrides as Record<string, unknown>;
  for (const k of Object.keys(rawOv)) {
    if (
      MACHINE_ONLY_SETTING_KEYS.has(k) ||
      k === 'ui_locale' ||
      k === 'global_external_reviewer_pool' ||
      k === 'review_tags'
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', `Host project config proposal cannot include machine-wide field "${k}".`);
    }
  }

  const prefs = readPrefsFile(controlRoot);
  const baseExternal = Array.isArray(prefs.external_reviewer_pool)
    ? prefs.external_reviewer_pool
    : DEFAULT_EXTERNAL_REVIEWER_POOL;
  const globalBySeatId = new Map(baseExternal.map((s) => [s.seat_id ?? s.adapter_id, s]));
  const basePolicy = prefs.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY;
  const validGlobalTagIds = new Set((basePolicy.tags ?? []).map((t) => t.tag_id));

  const validated: ProjectConfigProposalOverrides = {};
  if (rawOv.writing_attempts_per_project !== undefined) {
    validated.writing_attempts_per_project = validateAndNormalizeSettingValue(
      'writing_attempts_per_project',
      rawOv.writing_attempts_per_project,
    ) as number;
  }
  if (rawOv.review_default !== undefined) {
    validated.review_default = validateAndNormalizeSettingValue(
      'review_default',
      rawOv.review_default,
    ) as CanonicalReviewDefault;
  }
  if (rawOv.role_seats !== undefined) {
    validated.role_seats = validateRoleSeatMatrix(rawOv.role_seats);
  }
  if (rawOv.external_reviewer_pool !== undefined) {
    const parsedPool = validateExternalReviewerPool(rawOv.external_reviewer_pool);
    const boundPool: ExternalReviewerSeatProjection[] = [];
    for (const seat of parsedPool) {
      const seatKey = seat.seat_id ?? seat.adapter_id;
      const globalSeat = globalBySeatId.get(seatKey);
      if (!globalSeat) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `Proposed external reviewer seat "${seatKey}" is not registered in Global Settings.`,
        );
      }
      if (seat.adapter_id !== globalSeat.adapter_id) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `Proposed seat "${seatKey}" adapter "${seat.adapter_id}" does not match global adapter "${globalSeat.adapter_id}".`,
        );
      }
      const filteredTags = Array.isArray(seat.tags) ? seat.tags.filter((t) => validGlobalTagIds.has(t)) : [];
      boundPool.push({
        ...seat,
        adapter_id: globalSeat.adapter_id,
        tags: filteredTags,
      });
    }
    validated.external_reviewer_pool = boundPool;
  }
  if (rawOv.review_pool_policy !== undefined) {
    if (!rawOv.review_pool_policy || typeof rawOv.review_pool_policy !== 'object' || Array.isArray(rawOv.review_pool_policy)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'review_pool_policy must be an object with strategy.');
    }
    const rawStrat = (rawOv.review_pool_policy as Record<string, unknown>).strategy;
    if (rawStrat !== 'priority' && rawStrat !== 'round_robin') {
      throw new ProtocolError('INVALID_ARGUMENT', 'review_pool_policy.strategy must be "priority" or "round_robin".');
    }
    validated.review_pool_policy = { strategy: rawStrat };
  }
  if (Object.keys(validated).length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'At least one valid project-overridable field is required in proposed_overrides.');
  }

  const proposal: ProjectConfigProposal = {
    proposal_id: `cfgprop-${randomUUID()}`,
    project_id: projectId,
    source_host: sourceHost,
    rationale,
    proposed_at: new Date().toISOString(),
    status: 'pending',
    resolved_at: null,
    proposed_overrides: validated,
  };
  prefs.project_config_proposals = {
    ...(prefs.project_config_proposals ?? {}),
    [projectId]: proposal,
  };
  writePrefsFile(controlRoot, prefs);
  return structuredClone(proposal);
}

function hasProjectCustomSettingsInPrefs(prefs: PersistedRuntimePreferences, projectId: string): boolean {
  const projOv = prefs.project_overrides?.[projectId];
  if (projOv && Object.keys(projOv).length > 0) return true;
  if (prefs.project_role_seat_overrides?.[projectId]) return true;
  if (prefs.project_internal_review_overrides?.[projectId]) return true;
  if (prefs.project_external_reviewer_overrides?.[projectId]) return true;
  if (prefs.project_review_pool_policy_overrides?.[projectId]) return true;
  return false;
}

/** Human-only adoption or dismissal of a host-proposed initial project config.
 * R1-03: Validates & applies ALL proposed overrides and the proposal status transition on a single
 * cloned prefs snapshot before performing one atomic `writePrefsFile` — zero partial mutations on failure! */
export function decideProjectConfigProposal(
  controlRoot: string,
  projectId: string,
  proposalId: string,
  decision: 'adopt' | 'dismiss',
  projectDb: Database.Database | null = null,
): { proposal: ProjectConfigProposal; applied: boolean } {
  if (decision !== 'adopt' && decision !== 'dismiss') {
    throw new ProtocolError('INVALID_ARGUMENT', 'decision must be "adopt" or "dismiss".');
  }
  const prefs = readPrefsFile(controlRoot);
  const existing = prefs.project_config_proposals?.[projectId];
  if (!existing || existing.proposal_id !== proposalId) {
    throw new ProtocolError('INVALID_ARGUMENT', `Config proposal "${proposalId}" was not found for project "${projectId}".`);
  }
  if (existing.status !== 'pending') {
    throw new ProtocolError('CONFLICT', `Config proposal "${proposalId}" is already ${existing.status}.`);
  }

  const nextPrefs = structuredClone(prefs);
  if (decision === 'adopt') {
    if (hasProjectCustomSettingsInPrefs(nextPrefs, projectId) || (projectDb && hasProjectCustomSettings(controlRoot, projectId, projectDb))) {
      throw new ProtocolError(
        'CONFLICT',
        'Project already has custom settings configured while this proposal was pending; dismiss the proposal or reset overrides first.',
        'PROJECT_ALREADY_CONFIGURED',
      );
    }
    const ov = existing.proposed_overrides;
    if (ov.writing_attempts_per_project !== undefined) {
      applyProjectOverrideSettingToPrefs(nextPrefs, projectId, 'writing_attempts_per_project', ov.writing_attempts_per_project);
    }
    if (ov.review_default !== undefined) {
      applyProjectOverrideSettingToPrefs(nextPrefs, projectId, 'review_default', ov.review_default);
    }
    if (
      ov.role_seats !== undefined ||
      ov.external_reviewer_pool !== undefined ||
      ov.review_pool_policy !== undefined
    ) {
      const latestBasePolicy = nextPrefs.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY;
      applyProjectReviewSeatOverrideToPrefs(nextPrefs, projectId, {
        ...(ov.role_seats !== undefined ? { role_seats: ov.role_seats } : {}),
        ...(ov.external_reviewer_pool !== undefined ? { external_reviewer_pool: ov.external_reviewer_pool } : {}),
        ...(ov.review_pool_policy !== undefined
          ? { review_pool_policy: { strategy: ov.review_pool_policy.strategy, tags: latestBasePolicy.tags } }
          : {}),
      });
    }
  }

  const updated: ProjectConfigProposal = {
    ...existing,
    status: decision === 'adopt' ? 'adopted' : 'dismissed',
    resolved_at: new Date().toISOString(),
  };
  nextPrefs.project_config_proposals = {
    ...(nextPrefs.project_config_proposals ?? {}),
    [projectId]: updated,
  };
  writePrefsFile(controlRoot, nextPrefs);
  return { proposal: structuredClone(updated), applied: decision === 'adopt' };
}
