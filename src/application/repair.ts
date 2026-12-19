import { randomUUID } from 'node:crypto';
import type { ReviewFinding } from '../domain/execution/adapters.ts';
import { isPathWithinAllowedScope, type CandidateManifest } from '../domain/execution/workspace.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import type { CheckRunResult, VerificationOutcome } from './verification.ts';

export type RepairTier = 'ordinary' | 'complex';

export interface BoundedRepairPlan {
  repair_id: string;
  parent_approval_id: string;
  parent_snapshot_id: string;
  prior_attempt_id: string;
  prior_candidate_digest: string;
  step_id: string;
  tier: RepairTier;
  reasoning_effort: 'medium' | 'high';
  in_scope: boolean;
  requires_owner_decision: boolean;
  out_of_scope_reasons: string[];
  fault_key: string;
  allowed_paths: string[];
  check_failures: { check_id: string; exit_code: number | null; stderr_excerpt: string; stdout_excerpt: string }[];
  review_findings: ReviewFinding[];
  prompt_packet: string;
  packet_digest: string;
}

const NODE_EXPERIMENTAL_WARNING_RE = /^\(node:\d+\)\s+ExperimentalWarning:.*$|^\(Use `node --trace-warnings \.\.\.`.*$/gm;
const VOLATILE_DURATION_PAREN_RE = /\(\d+(?:\.\d+)?\s*(?:ms|s)\)/g;
const VOLATILE_DURATION_FIELD_RE = /\bduration_ms\s+\d+(?:\.\d+)?/g;
const VOLATILE_TMP_PATH_RE = /(?:\/private)?\/(?:var\/folders\/[^/\s]+\/[^/\s]+\/T|tmp)\/[^\s/:)'"]+/g;
const VOLATILE_NODE_PID_RE = /\(node:\d+\)/g;
const FAILURE_LINE_RE = /✖|\bnot ok\b|\bFAIL\b|AssertionError|TypeError:|RangeError:|ReferenceError:|SyntaxError:|Error:|ERR_[A-Z0-9_]+|failing tests:/;

function normalizeVolatileDiagnosticText(raw: string): string {
  return raw
    .replace(NODE_EXPERIMENTAL_WARNING_RE, '')
    .replace(VOLATILE_DURATION_PAREN_RE, '(<dur>)')
    .replace(VOLATILE_DURATION_FIELD_RE, 'duration_ms <dur>')
    .replace(VOLATILE_TMP_PATH_RE, '<tmp>')
    .replace(VOLATILE_NODE_PID_RE, '(node:<pid>)')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTailPreservingExcerpt(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const marker = '\n...[truncated]...\n';
  const headLen = Math.min(800, Math.floor((maxLen - marker.length) / 3));
  const tailLen = Math.max(200, maxLen - marker.length - headLen);
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

function extractCheckFailureSignature(check: CheckRunResult): string {
  const normStderr = normalizeVolatileDiagnosticText(check.stderr_excerpt ?? '');
  const normStdout = normalizeVolatileDiagnosticText(check.stdout_excerpt ?? '');

  let stdoutSig = '';
  if (normStdout.length > 0) {
    const failingHeaderIdx = normStdout.lastIndexOf('✖ failing tests:');
    if (failingHeaderIdx !== -1) {
      stdoutSig = normStdout.slice(failingHeaderIdx).slice(0, 400);
    } else {
      const failureLines = normStdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && FAILURE_LINE_RE.test(l));
      stdoutSig = (failureLines.length > 0 ? failureLines.join('\n') : normStdout.slice(-400)).slice(0, 400);
    }
  }

  if (normStderr.length > 0 && stdoutSig.length === 0) {
    return normStderr.slice(0, 200);
  }
  if (normStderr.length === 0) {
    return stdoutSig;
  }
  return `${normStderr.slice(0, 200)}|stdout:${stdoutSig.slice(0, 200)}`;
}

/** Build a deterministic fault key from the failing checks/findings so repeated no-progress
 * failures on the same issue are detected cleanly by P06-C03. */
export function computeFaultKey(stepId: string, outcome: VerificationOutcome): string {
  const failingChecks = outcome.checks
    .filter((c) => !c.passed)
    .map((c) => `${c.check_id}:${c.timed_out ? 'timeout' : c.exit_code}:${extractCheckFailureSignature(c)}`)
    .sort();
  const findings = [
    ...(outcome.internal_review.verdict?.findings ?? []),
    ...(outcome.external_review.verdict?.findings ?? []),
  ]
    .filter((f) => f.severity === 'critical' || f.severity === 'important')
    .map((f) => `${f.severity}:${f.file ?? ''}:${f.title}`)
    .sort();
  return canonicalDigest({ step_id: stepId, failingChecks, findings });
}

/** Generate a bounded repair input packet directly from original check and review evidence.
 * - Ordinary repair (attempt 1 -> medium effort) escalates to complex repair (high effort) on repeat.
 * - In-scope repairs inherit the existing parent approval without asking the Owner again.
 * - Out-of-scope file needs escalate cleanly to Owner decision instead of widening permissions silently. */
export function buildRepairPlan(input: {
  parent_approval_id: string;
  parent_snapshot_id: string;
  candidate: CandidateManifest;
  verification: VerificationOutcome;
  prior_repair_count: number;
  requested_additional_paths?: readonly string[];
}): BoundedRepairPlan {
  const repairId = randomUUID();
  const tier: RepairTier = input.prior_repair_count >= 1 ? 'complex' : 'ordinary';
  const reasoningEffort: 'medium' | 'high' = tier === 'complex' ? 'high' : 'medium';

  const checkFailures = input.verification.checks
    .filter((c) => !c.passed)
    .map((c) => ({
      check_id: c.check_id,
      exit_code: c.exit_code,
      stderr_excerpt: extractTailPreservingExcerpt(c.stderr_excerpt ?? '', 2048),
      stdout_excerpt: extractTailPreservingExcerpt(c.stdout_excerpt ?? '', 3072),
    }));

  const reviewFindings: ReviewFinding[] = [
    ...(input.verification.internal_review.verdict?.findings ?? []),
    ...(input.verification.external_review.verdict?.findings ?? []),
  ];

  const outOfScopeReasons: string[] = [];
  for (const extra of input.requested_additional_paths ?? []) {
    if (!isPathWithinAllowedScope(extra, input.candidate.allowed_paths)) {
      outOfScopeReasons.push(`requested_path_outside_approved_scope:${extra}`);
    }
  }
  for (const finding of reviewFindings) {
    if (finding.file && !isPathWithinAllowedScope(finding.file, input.candidate.allowed_paths)) {
      outOfScopeReasons.push(`finding_file_outside_approved_scope:${finding.file}`);
    }
    if (finding.category === 'design' && finding.severity === 'critical') {
      outOfScopeReasons.push(`critical_design_conflict:${finding.title}`);
    }
  }

  const inScope = outOfScopeReasons.length === 0;
  const faultKey = computeFaultKey(input.candidate.step_id, input.verification);

  const lines: string[] = [
    `# Bounded ${tier.toUpperCase()} Repair Packet`,
    `Step: ${input.candidate.step_id}`,
    `Prior attempt: ${input.candidate.attempt_id}`,
    `Prior candidate digest: ${input.candidate.candidate_digest}`,
    `Allowed paths: ${input.candidate.allowed_paths.join(', ')}`,
    '',
  ];
  if (checkFailures.length > 0) {
    lines.push('## Deterministic Check Failures');
    for (const f of checkFailures) {
      lines.push(`- ${f.check_id} (exit=${f.exit_code}):`);
      if (f.stderr_excerpt) {
        lines.push(`  stderr:\n${f.stderr_excerpt}`);
      }
      if (f.stdout_excerpt) {
        lines.push(`  stdout:\n${f.stdout_excerpt}`);
      }
      if (!f.stderr_excerpt && !f.stdout_excerpt) {
        lines.push('  (no stdout/stderr output captured)');
      }
    }
    lines.push('');
  }
  if (reviewFindings.length > 0) {
    lines.push('## Independent Review Findings');
    for (const f of reviewFindings) {
      lines.push(`- [${f.severity}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}: ${f.detail}`);
    }
    lines.push('');
  }
  lines.push('Fix only the reported issues within the approved allowed paths. Do not alter unrelated files or forge approvals.');

  const promptPacket = lines.join('\n');
  const packetDigest = canonicalDigest({
    parent_approval_id: input.parent_approval_id,
    prior_attempt_id: input.candidate.attempt_id,
    prior_candidate_digest: input.candidate.candidate_digest,
    tier,
    fault_key: faultKey,
    prompt_packet: promptPacket,
  });

  return {
    repair_id: repairId,
    parent_approval_id: input.parent_approval_id,
    parent_snapshot_id: input.parent_snapshot_id,
    prior_attempt_id: input.candidate.attempt_id,
    prior_candidate_digest: input.candidate.candidate_digest,
    step_id: input.candidate.step_id,
    tier,
    reasoning_effort: reasoningEffort,
    in_scope: inScope,
    requires_owner_decision: !inScope,
    out_of_scope_reasons: outOfScopeReasons,
    fault_key: faultKey,
    allowed_paths: [...input.candidate.allowed_paths],
    check_failures: checkFailures,
    review_findings: reviewFindings,
    prompt_packet: promptPacket,
    packet_digest: packetDigest,
  };
}
