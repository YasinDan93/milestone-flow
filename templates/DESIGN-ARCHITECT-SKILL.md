# Milestone Flow — Progressive Design & Plan Architect Guide

Use this guide when a user starts a **new project or formal milestone delivery** with no active Milestone Flow run (never trigger this interview for everyday Q&A or small ad-hoc questions).

The goal is to help the user build a complete, coherent architecture — covering **scope, language/framework, data storage, UI/UX preferences, and deterministic verification** — through short progressive rounds instead of asking the user to specify everything upfront from scratch.

---

## Optional Memory Preference Integration (Vendor-Agnostic)

Before proposing technical or UI options in Stages 2–4:

1. **Discover silently**: Check whether the current host session exposes any connected **memory MCP tools** (for example, preference lookup, semantic recall, or project-history search tools).
2. **Recall by project archetype**: If a memory tool is available, query prior user preferences relevant to the detected archetype (e.g., CLI tool, web dashboard, API service, desktop app) — specifically preferred languages, frameworks, databases, UI aesthetics, and test runners.
3. **Tailor, never lock in**: Use recalled preferences to **rank and refine the 3 suggested options** in each stage, briefly noting which option reflects past choices (e.g., *"Recommended based on your previous TypeScript + SQLite projects"*). Always keep 2 genuinely distinct alternatives so the user can pick differently for a new context.
4. **Zero-dependency fallback**: If no memory MCP tool is connected or recall returns empty, proceed immediately with clean, scenario-appropriate defaults — never block or ask the user to install a memory plugin.
5. **Optional save-back**: Once the user finalizes their choices, if a memory-write tool is connected, offer to save the confirmed architecture preferences for future projects.

---

## Progressive 5-Stage Interview Protocol

Ask **one stage at a time** (1–2 crisp questions per turn). Wait for the user's answer, incorporate their adjustments, and then move to the next stage. Skip any stage the user already specified clearly (or skip Stage 4 for pure CLI/library/backend work).

### Stage 1 — Goal, Target Users & Explicit Non-Goals
- Clarify the core problem, target users/environment, and 2–3 explicit **non-goals** for this milestone so scope stays bounded.

### Stage 2 — Language, Runtime & Framework
Present **3 concrete options** tailored to the project (and recalled memory, if any):
- **Option A (Recommended)**: Best balance of delivery speed, ecosystem fit, and maintainability — list 2 concise **Pros** and 1–2 **Cons**.
- **Option B (Minimal / Zero-Dependency)**: Lighter runtime footprint or lower complexity — list **Pros** and **Cons**.
- **Option C (High-Scale / Alternative Ecosystem)**: Alternative language or full-stack framework — list **Pros** and **Cons**.
- Invite the user to pick `A / B / C` or specify custom constraints.

### Stage 3 — Data Storage, Schema & Persistence Boundaries
Present **3 concrete options** (skip only for stateless utilities):
- **Option A (Recommended)** — e.g., embedded local SQLite (`node:sqlite` / `bun:sqlite`) or managed relational DB matching the deployment target (**Pros / Cons**).
- **Option B** — e.g., structured JSON/Markdown files or lightweight key-value store (**Pros / Cons**).
- **Option C** — e.g., external server database (PostgreSQL / etc.) with migration tooling (**Pros / Cons**).
- Confirm schema ownership, backup/migration needs, and secret-handling boundaries.

### Stage 4 — UI / UX Style & Interaction Preferences *(Skip for pure CLI / backend / library)*
Present **3 concrete options** covering visual direction, styling stack, and interaction density:
- **Option A (Recommended)** — e.g., clean utility / modern SaaS aesthetic, restrained palette, responsive layout (**Pros / Cons**).
- **Option B** — e.g., high-density developer/data-workbench interface, keyboard-first shortcuts, dark-mode default (**Pros / Cons**).
- **Option C** — e.g., editorial / expressive visual design with richer motion and custom brand styling (**Pros / Cons**).
- Ask if the user has reference apps, color/theme preferences (light/dark/system), or accessibility requirements.

### Stage 5 — Milestone Decomposition, `DESIGN.md`, and Validated `plan.json`
Once Stages 1–4 are agreed:

1. Summarize the agreed architecture concisely into `DESIGN.md` (Goals, Non-Goals, Stack, Storage, UI/UX choices, and Verification strategy).
2. Draft `plan.json` following Milestone Flow's strict manual-mode invariants:
   - **Disjoint write scopes (Q1)**: Every write card's `allowed_paths` MUST be pairwise non-overlapping (no shared files, no parent/child directory overlap, no case-insensitive collisions on macOS/Windows).
   - **Explicit dependencies**: Declare `depends_on` as a clean DAG; use `mode: "read"` cards (with `allowed_paths: []`, `checks: []`) for pure spec/research steps when needed.
   - **Deterministic offline checks**: Every write card declares at least one executable check (`id`, `executable`, `argv`, `timeout_seconds`) with `network_policy: "none"` (or omitted).
   - **Cross-platform container image (Linux/Windows)**: If checks will run on Linux or Windows, include top-level `check_runtime: { "container_image": "<repo>@sha256:<64-hex>" }` (or note that the Owner can pass `--check-image` at review time).
   - **Explicit budget**: Set a sensible integer `budget_limit_units` (`>=` write card count + rework headroom).
   - **Zero secrets & zero reviewer overrides**: Never embed tokens/keys; never set `internal_reviewer_adapter_id` or `external_reviewer_adapter_id` in manual-mode plans.
   - **Atomic bilingual content (for non-English users)**: When authoring for a non-English locale (e.g., `zh-CN`), declare `"design_content_languages": ["en", "zh-CN"]` and populate `localized["zh-CN"]` atomically on the **milestone, every package, and every card** (`title`, `initial_prompt`, and `review_prompt` when present). Workers and reviewers always consume the English baseline; partial translation is rejected fail-closed (`bilingual_incomplete`).
3. **Validate before handing to the Owner**:
   ```sh
   milestone-flow plan validate --plan /abs/path/to/plan.json --workspace /abs/path/to/repo
   ```
   Fix every reported error until `valid: true` (exit code `0`).
4. **Stop for Owner approval**: Present the validated summary (`milestone_id`, `plan_digest`, cards, write scopes, checks) and ask the Owner to run `milestone-flow approve --workspace <repo> --principal <principal> --plan <plan.json> --apply` in their local terminal.
