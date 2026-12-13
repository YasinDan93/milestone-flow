/** Pure domain progress metrics, closeout responsibility scoring, locators, and bounded paging helpers.
 * Strictly pure TypeScript — zero Node I/O, storage, server, or adapter imports (enforced by PF1-P01-C01-A04). */

export interface CardProgressInput {
  card_id: string;
  package_id: string;
  title: string;
  lifecycle: 'pending' | 'ready' | 'running' | 'blocked' | 'completed';
  formally_accepted: boolean;
  deliverable_summary?: string | null;
}

export interface CardProgressView {
  card_id: string;
  package_id: string;
  title: string;
  lifecycle: CardProgressInput['lifecycle'];
  formally_accepted: boolean;
  percent: 0 | 100;
  deliverable_summary: string | null;
}

export interface PackageProgressInput {
  package_id: string;
  milestone_id: string;
  title: string;
  cards: readonly CardProgressInput[];
}

export interface PackageProgressView {
  package_id: string;
  milestone_id: string;
  title: string;
  accepted_cards: number;
  total_cards: number;
  empty: boolean;
  fraction: number;
  percent: number | null;
  cards: CardProgressView[];
}

export type MilestoneKind = 'primary' | 'inserted_revision' | 'historical_import';

export interface MilestoneProgressInput {
  milestone_id: string;
  project_id: string;
  title: string;
  milestone_kind?: MilestoneKind;
  formally_accepted: boolean;
  packages: readonly PackageProgressInput[];
}

export interface MilestoneProgressView {
  milestone_id: string;
  project_id: string;
  title: string;
  milestone_kind: MilestoneKind;
  formally_accepted: boolean;
  empty: boolean;
  raw_fraction: number;
  /** Exact technical work completion (100% when all cards accepted; capped at 99.9% ONLY when N < D; null when empty). */
  percent: number | null;
  /** Strictly separated human acceptance status (`accepted` ONLY after genuine Owner acceptance!). */
  acceptance_status: 'accepted' | 'awaiting_acceptance' | 'in_progress' | 'empty';
  awaiting_human_acceptance: boolean;
  packages: PackageProgressView[];
}

export interface ProjectProgressInput {
  project_id: string;
  title: string;
  milestones: readonly MilestoneProgressInput[];
}

export interface ProjectProgressView {
  project_id: string;
  title: string;
  accepted_milestones: number;
  total_milestones: number;
  /** Exact rational percentage of accepted primary roadmap milestones; strictly `null` when primary roadmap is empty! */
  percent: number | null;
  label: string;
  milestones: MilestoneProgressView[];
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Exact rational half-up tenths per frozen spec (03-workflow-and-recovery.md §10):
 * For N/D: tenths = floor((2000 * N + D) / (2 * D)), capped at 999 (99.9%) strictly when N < D!
 * When N === D > 0, returns 100. When D === 0, returns null. */
export function rationalPercentTenths(num: bigint, den: bigint): number | null {
  if (den <= 0n) return null;
  if (num <= 0n) return 0;
  if (num >= den) return 100;
  const tenths = (2000n * num + den) / (2n * den);
  const capped = tenths > 999n ? 999n : tenths;
  return Number(capped) / 10;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/** Card progress is strictly binary: 100% ONLY when formally accepted, otherwise 0%. */
export function computeCardProgress(input: CardProgressInput): CardProgressView {
  return {
    card_id: input.card_id,
    package_id: input.package_id,
    title: input.title,
    lifecycle: input.lifecycle,
    formally_accepted: input.formally_accepted,
    percent: input.formally_accepted ? 100 : 0,
    deliverable_summary: input.deliverable_summary ?? null,
  };
}

/** Package progress equals accepted direct cards / total direct cards (empty package has empty=true, percent=null). */
export function computePackageProgress(input: PackageProgressInput): PackageProgressView {
  const cards = input.cards.map(computeCardProgress);
  const total = cards.length;
  const accepted = cards.filter((c) => c.formally_accepted).length;
  const empty = total === 0;
  const fraction = empty ? 0 : accepted / total;
  const percent = empty ? null : rationalPercentTenths(BigInt(accepted), BigInt(total));
  return {
    package_id: input.package_id,
    milestone_id: input.milestone_id,
    title: input.title,
    accepted_cards: accepted,
    total_cards: total,
    empty,
    fraction,
    percent,
    cards,
  };
}

/** Milestone progress is the equal-weight exact rational average of direct package fractions
 * (an empty package contributes 0/1 to the average; a milestone with 0 packages is empty with percent=null).
 * Work completion (`percent`: 100% when all cards accepted; capped at 99.9% ONLY when N < D) is strictly
 * separated from formal human acceptance (`acceptance_status: 'awaiting_acceptance'` until Owner accepts!). */
export function computeMilestoneProgress(input: MilestoneProgressInput): MilestoneProgressView {
  const packages = input.packages.map(computePackageProgress);
  const kind: MilestoneKind = input.milestone_kind ?? 'primary';
  if (packages.length === 0) {
    return {
      milestone_id: input.milestone_id,
      project_id: input.project_id,
      title: input.title,
      milestone_kind: kind,
      formally_accepted: input.formally_accepted,
      empty: true,
      raw_fraction: 0,
      percent: null,
      acceptance_status: input.formally_accepted ? 'accepted' : 'empty',
      awaiting_human_acceptance: false,
      packages,
    };
  }

  let sumNum = 0n;
  let sumDen = 1n;
  for (const p of packages) {
    const pNum = BigInt(p.empty ? 0 : p.accepted_cards);
    const pDen = BigInt(p.empty ? 1 : p.total_cards);
    const nextNum = sumNum * pDen + pNum * sumDen;
    const nextDen = sumDen * pDen;
    const g = gcdBigInt(nextNum, nextDen);
    sumNum = nextNum / g;
    sumDen = nextDen / g;
  }
  const avgNum = sumNum;
  const avgDen = sumDen * BigInt(packages.length);
  const g = gcdBigInt(avgNum, avgDen);
  const normNum = avgNum / g;
  const normDen = avgDen / g;

  const rawFraction = Number(normNum) / Number(normDen);
  const percent = rationalPercentTenths(normNum, normDen)!;
  const workComplete = normNum >= normDen;
  const awaitingHuman = workComplete && !input.formally_accepted;
  const acceptanceStatus: MilestoneProgressView['acceptance_status'] = input.formally_accepted
    ? 'accepted'
    : workComplete
      ? 'awaiting_acceptance'
      : 'in_progress';

  return {
    milestone_id: input.milestone_id,
    project_id: input.project_id,
    title: input.title,
    milestone_kind: kind,
    formally_accepted: input.formally_accepted,
    empty: false,
    raw_fraction: rawFraction,
    percent,
    acceptance_status: acceptanceStatus,
    awaiting_human_acceptance: awaitingHuman,
    packages,
  };
}

/** Project progress counts ONLY formally accepted primary roadmap milestones / defined primary stages
 * (excluding inserted revisions and historical imports!).
 * Empty primary roadmap shows no percentage (`percent: null`, `label: '0/0'`). */
export function computeProjectProgress(input: ProjectProgressInput): ProjectProgressView {
  const milestones = input.milestones.map(computeMilestoneProgress);
  const primary = milestones.filter((m) => m.milestone_kind === 'primary');
  const total = primary.length;
  const accepted = primary.filter((m) => m.formally_accepted).length;
  const percent = total === 0 ? null : rationalPercentTenths(BigInt(accepted), BigInt(total));
  return {
    project_id: input.project_id,
    title: input.title,
    accepted_milestones: accepted,
    total_milestones: total,
    percent,
    label: percent === null ? '0/0' : `${accepted}/${total} (${percent}%)`,
    milestones,
  };
}

export interface FaultScoreItem {
  fault_key: string;
  adjudication_status: 'pending' | 'execution_fault' | 'design_fault' | 'environment_fault';
  deducts_execution_score: boolean;
  deduction_points?: number;
}

export type BusinessReviewOutcome = 'passed' | 'failed' | 'unknown' | 'insufficient_evidence';

export interface ResponsibilityScoreInput {
  technical_checks_passed: boolean | null;
  business_review_passed: boolean | null;
  /** Optional explicit business review status supporting D13 `insufficient_evidence`. */
  business_review_status?: BusinessReviewOutcome;
  human_acceptance_status: 'accepted' | 'changes_requested' | 'pending';
  base_execution_score: number | null;
  design_score: number | null;
  historical_failed_runs: number;
  faults: readonly FaultScoreItem[];
}

export interface ResponsibilityScoreSummary {
  technical_outcome: 'passed' | 'failed' | 'unknown';
  business_outcome: BusinessReviewOutcome;
  human_acceptance_outcome: 'accepted' | 'changes_requested' | 'pending';
  overall_accepted: boolean;
  execution_score: number | null;
  design_score: number | null;
  execution_deductions: number;
  design_fault_count: number;
  environment_fault_count: number;
  execution_fault_count: number;
  historical_failed_runs: number;
}

/** Closeout responsibility scoring:
 * - Separates technical, business, and human acceptance outcomes (no averaging away failures!).
 * - Design faults and environment faults deduct ZERO execution points.
 * - Missing base scores stay strictly `null` (never fabricated 0). */
export function computeResponsibilityScores(input: ResponsibilityScoreInput): ResponsibilityScoreSummary {
  let executionDeductions = 0;
  let designFaultCount = 0;
  let envFaultCount = 0;
  let execFaultCount = 0;

  for (const fault of input.faults) {
    if (fault.adjudication_status === 'design_fault') {
      designFaultCount += 1;
      continue;
    }
    if (fault.adjudication_status === 'environment_fault') {
      envFaultCount += 1;
      continue;
    }
    if (fault.adjudication_status === 'execution_fault') {
      execFaultCount += 1;
      if (fault.deducts_execution_score) {
        executionDeductions += Math.max(0, fault.deduction_points ?? 5);
      }
    }
  }

  const executionScore =
    input.base_execution_score === null
      ? null
      : Math.max(0, roundTenth(input.base_execution_score - executionDeductions));

  const technicalOutcome: 'passed' | 'failed' | 'unknown' =
    input.technical_checks_passed === null ? 'unknown' : input.technical_checks_passed ? 'passed' : 'failed';
  const businessOutcome: BusinessReviewOutcome =
    input.business_review_status !== undefined
      ? input.business_review_status
      : input.business_review_passed === null
        ? 'unknown'
        : input.business_review_passed
          ? 'passed'
          : 'failed';

  const overallAccepted =
    technicalOutcome === 'passed' &&
    businessOutcome === 'passed' &&
    input.human_acceptance_status === 'accepted';

  return {
    technical_outcome: technicalOutcome,
    business_outcome: businessOutcome,
    human_acceptance_outcome: input.human_acceptance_status,
    overall_accepted: overallAccepted,
    execution_score: executionScore,
    design_score: input.design_score,
    execution_deductions: executionDeductions,
    design_fault_count: designFaultCount,
    environment_fault_count: envFaultCount,
    execution_fault_count: execFaultCount,
    historical_failed_runs: Math.max(0, input.historical_failed_runs),
  };
}

export interface ItemLocator {
  project_id: string;
  milestone_id?: string | null;
  package_id?: string | null;
  card_id?: string | null;
}

export function formatItemLocator(loc: ItemLocator): string {
  const parts = [`proj:${loc.project_id}`];
  if (loc.milestone_id) parts.push(`ms:${loc.milestone_id}`);
  if (loc.package_id) parts.push(`pkg:${loc.package_id}`);
  if (loc.card_id) parts.push(`card:${loc.card_id}`);
  return parts.join('/');
}

export function parseItemLocator(raw: string): ItemLocator | null {
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0 || !parts[0]?.startsWith('proj:')) return null;
  const out: ItemLocator = { project_id: parts[0].slice(5) };
  if (!out.project_id) return null;
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (seg.startsWith('ms:')) out.milestone_id = seg.slice(3);
    else if (seg.startsWith('pkg:')) out.package_id = seg.slice(4);
    else if (seg.startsWith('card:')) out.card_id = seg.slice(5);
    else return null;
  }
  return out;
}

export interface BoundedPage<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  next_cursor: string | null;
  has_more: boolean;
}

export function paginateBounded<T>(
  allItems: readonly T[],
  options: { cursor?: string | null; limit?: number; max_limit?: number },
): BoundedPage<T> {
  const maxLimit = Math.max(1, options.max_limit ?? 100);
  const rawLimit = options.limit ?? 50;
  const limit = Math.max(1, Math.min(maxLimit, Math.floor(rawLimit)));
  let offset = 0;
  if (options.cursor) {
    const parsed = Number(options.cursor);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      offset = parsed;
    }
  }
  const items = allItems.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  const hasMore = nextOffset < allItems.length;
  return {
    items,
    total: allItems.length,
    limit,
    offset,
    next_cursor: hasMore ? String(nextOffset) : null,
    has_more: hasMore,
  };
}

/** UTF-8 safe byte-bounded text slicing:
 * - Rejects misaligned byte offsets that land in the middle of a multi-byte UTF-8 sequence.
 * - NEVER exceeds `max_bytes` (even when `max_bytes` is smaller than the next codepoint — returns an empty bounded slice).
 * - NEVER emits replacement characters by splitting multi-byte Chinese/Unicode sequences! */
export function sliceUtf8Bounded(
  bytes: Uint8Array,
  options: { offset?: number; max_bytes?: number; hard_cap_bytes?: number },
): { text: string; byte_offset: number; byte_length: number; total_bytes: number; truncated: boolean; next_offset: number | null; misaligned?: boolean } {
  const hardCap = Math.max(64, options.hard_cap_bytes ?? 65536);
  const maxBytes = Math.max(1, Math.min(hardCap, Math.floor(options.max_bytes ?? 16384)));
  const total = bytes.byteLength;
  const start = Math.max(0, Math.min(total, Math.floor(options.offset ?? 0)));

  // Reject misaligned start landing on a UTF-8 continuation byte (0b10xxxxxx).
  if (start < total && (bytes[start]! & 0xc0) === 0x80) {
    throw new RangeError(`UTF-8 offset ${start} lands inside a multi-byte character.`);
  }

  let end = Math.min(total, start + maxBytes);
  // Back up end if it lands inside a multi-byte UTF-8 character (continuation byte or incomplete leading sequence).
  if (end < total && (bytes[end]! & 0xc0) === 0x80) {
    while (end > start && (bytes[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    // `end` now points at the leading byte of the incomplete sequence; exclude it so we stay <= maxBytes!
  }

  const slice = bytes.subarray(start, end);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = slice.byteLength === 0 ? '' : decoder.decode(slice);
  const truncated = end < total;
  return {
    text,
    byte_offset: start,
    byte_length: slice.byteLength,
    total_bytes: total,
    truncated,
    next_offset: truncated ? end : null,
  };
}
