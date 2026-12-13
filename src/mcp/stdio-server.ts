// Zero-network local stdio JSON-RPC 2.0 MCP server mounting Milestone Flow's 6 core business tools.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero background listeners.

import type Database from "better-sqlite3";
import { inspectWorkspaceModeConsistencyReadOnly } from "../application/workspace-occupancy.ts";
import {
  defaultMilestoneFlowHome,
  trustedStorageRoot,
  withMilestoneFlowStorage,
} from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  normalizeForbiddenRoots,
  resolveVerifiedWorkingDirectory,
} from "../host/shared/trusted-paths.ts";
import {
  evaluateFormalProjectAuthorizationOnDb,
  inspectWorkspaceRuntimeReadOnly,
  resolveControlStoreLocation,
  resolveProjectSqlitePath,
  withFormalServiceWriteFence,
  withManualWriteFence,
} from "../host/shared/workspace-runtime.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { openCompatSqlite } from "../storage/sqlite-compat.ts";
import {
  bindMcpWorkspace,
  loadMilestoneFlowMcpConfig,
  type MilestoneFlowMcpConfig,
  type MilestoneFlowMcpWorkspaceBinding,
} from "./config.ts";
import {
  CORE_MCP_TOOL_DEFINITIONS,
  createCoreMcpToolExecutor,
} from "./core-tools.ts";

export const MCP_SERVER_NAME = "milestone-flow-mcp";
export const MCP_SERVER_VERSION = "0.1.0";
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const SUPPORTED_VERSION_SET = new Set<string>(SUPPORTED_MCP_PROTOCOL_VERSIONS);
const SERVER_INSTRUCTIONS =
  "Follow mf_status -> mf_claim_card -> mf_submit_candidate -> mf_request_review -> mf_get_presentation, and call mf_recover after interruptions. Plan approval and final acceptance are Owner-only actions outside MCP.";

export type MilestoneFlowMcpServerState = "ready" | "config_invalid" | "workspace_not_bound";

export interface MilestoneFlowMcpServerOptions {
  readonly configPath: string;
  readonly workspace?: string;
  readonly forbiddenRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownerInstanceId?: string;
}

export interface MilestoneFlowMcpServer {
  readonly state: MilestoneFlowMcpServerState;
  readonly boundWorkspace: string | null;
  handleLine(line: string): Promise<string | null>;
}

type JsonRpcId = string | number;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidRequestId(v: unknown): v is JsonRpcId {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
}

function jsonRpcResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: JsonRpcId | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolErrorPayload(code: string, reasonCode: string, error: string): unknown {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ code, reason_code: reasonCode, error }, null, 2),
      },
    ],
  };
}

function negotiateProtocolVersion(params: unknown): string {
  if (isPlainObject(params) && typeof params.protocolVersion === "string") {
    if (SUPPORTED_VERSION_SET.has(params.protocolVersion)) {
      return params.protocolVersion;
    }
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

function assertActiveGrantUnderLock(
  projectDb: Database.Database,
  expectedPrincipal: string,
  expectedProjectId: string,
  expectedManualStoreId?: string,
): void {
  const hasMeta = Boolean(
    projectDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_meta'")
      .get(),
  );
  const metaRow = hasMeta
    ? (projectDb
        .prepare("SELECT project_id FROM project_meta WHERE singleton=1 LIMIT 1")
        .get() as { readonly project_id?: unknown } | undefined)
    : undefined;
  if (!metaRow || metaRow.project_id !== expectedProjectId) {
    throw new ProtocolError(
      "FORBIDDEN",
      "Configured projectId does not match workspace project_meta identity.",
      "PROJECT_ID_MISMATCH",
    );
  }

  if (expectedManualStoreId !== undefined) {
    // Manual mode strictly requires an explicit active `host_workspace_grants` row and matching `project_mode`.
    const hasGrantTable = Boolean(
      projectDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_workspace_grants'")
        .get(),
    );
    if (!hasGrantTable) {
      throw new ProtocolError(
        "APPROVAL_REQUIRED",
        "Workspace has no initialized/authorized Milestone Flow project store.",
        "NO_AUTHORIZED_PROJECT",
      );
    }
    const grantRow = projectDb
      .prepare("SELECT principal, status FROM host_workspace_grants WHERE singleton=1 LIMIT 1")
      .get() as { readonly principal?: unknown; readonly status?: unknown } | undefined;
    if (!grantRow || typeof grantRow.principal !== "string" || typeof grantRow.status !== "string") {
      throw new ProtocolError(
        "APPROVAL_REQUIRED",
        "Workspace has no initialized/authorized Milestone Flow project store.",
        "NO_AUTHORIZED_PROJECT",
      );
    }
    if (grantRow.status === "revoked") {
      throw new ProtocolError(
        "FORBIDDEN",
        "Workspace host authorization grant has been revoked.",
        "GRANT_REVOKED",
      );
    }
    if (grantRow.principal !== expectedPrincipal) {
      throw new ProtocolError(
        "FORBIDDEN",
        "Configured MCP principal does not match workspace authorization.",
        "PRINCIPAL_MISMATCH",
      );
    }
    if (grantRow.status !== "active") {
      throw new ProtocolError(
        "FORBIDDEN",
        "Workspace host authorization grant is not active.",
        "GRANT_REVOKED",
      );
    }

    const hasMode = Boolean(
      projectDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_mode'")
        .get(),
    );
    const modeRow = hasMode
      ? (projectDb
          .prepare("SELECT mode, manual_store_id FROM project_mode WHERE singleton=1 LIMIT 1")
          .get() as { readonly mode?: unknown; readonly manual_store_id?: unknown } | undefined)
      : undefined;
    if (!modeRow || modeRow.mode !== "manual" || modeRow.manual_store_id !== expectedManualStoreId) {
      throw new ProtocolError(
        "PROJECT_UNAVAILABLE",
        "Workspace project_mode record is inconsistent with active manual occupancy.",
        "MODE_MISMATCH",
      );
    }
    return;
  }

  // Formal mode preserves legacy authorization compatibility (`host_workspace_grants` authoritative when present;
  // otherwise latest run `approved_by_actor_ref`), re-evaluated inside the write fence.
  const formalAuth = evaluateFormalProjectAuthorizationOnDb(
    projectDb,
    expectedProjectId,
    expectedPrincipal,
  );
  if (formalAuth === "ok") {
    return;
  }
  if (formalAuth === "revoked") {
    throw new ProtocolError(
      "FORBIDDEN",
      "Workspace host authorization grant has been revoked.",
      "GRANT_REVOKED",
    );
  }
  if (formalAuth === "principal_mismatch") {
    throw new ProtocolError(
      "FORBIDDEN",
      "Configured MCP principal does not match workspace authorization.",
      "PRINCIPAL_MISMATCH",
    );
  }
  throw new ProtocolError(
    "APPROVAL_REQUIRED",
    "Workspace has no initialized/authorized Milestone Flow project store.",
    "NO_AUTHORIZED_PROJECT",
  );
}

export function createMilestoneFlowStdioMcpServer(
  options: MilestoneFlowMcpServerOptions,
): MilestoneFlowMcpServer {
  const effectiveEnv = options.env !== undefined ? options.env : process.env;
  const effectiveForbidden =
    options.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(options.forbiddenRoots)
      : defaultForbiddenRoots(effectiveEnv);
  let targetWorkspace: string;
  if (options.workspace !== undefined) {
    targetWorkspace = options.workspace;
  } else {
    try {
      targetWorkspace = resolveVerifiedWorkingDirectory();
    } catch {
      targetWorkspace = "";
    }
  }

  let state: MilestoneFlowMcpServerState = "config_invalid";
  let loadedConfig: MilestoneFlowMcpConfig | null = null;
  let binding: MilestoneFlowMcpWorkspaceBinding | null = null;

  const cfgRes = loadMilestoneFlowMcpConfig(options.configPath, effectiveForbidden, effectiveEnv);
  if (cfgRes.ok) {
    loadedConfig = cfgRes.config;
    const matched = bindMcpWorkspace(cfgRes.config, targetWorkspace);
    if (matched !== null) {
      binding = matched;
      state = "ready";
    } else {
      state = "workspace_not_bound";
    }
  }

  const rawStorageRoot =
    loadedConfig?.storageRoot !== undefined
      ? loadedConfig.storageRoot
      : defaultMilestoneFlowHome(effectiveEnv);
  const canonicalStorageRoot = canonicalizeExistingOrParent(rawStorageRoot);
  if (state === "ready" && canonicalStorageRoot === null) {
    state = "config_invalid";
  }
  const storageRoot = canonicalStorageRoot ?? "";

  async function executeToolCall(toolName: string, rawArgs: unknown): Promise<unknown> {
    if (state !== "ready" || binding === null) {
      return toolErrorPayload(
        "PROJECT_UNAVAILABLE",
        state.toUpperCase(),
        `MCP server is not ready (${state}).`,
      );
    }

    return await withMilestoneFlowStorage(
      { root: storageRoot, forbiddenRoots: effectiveForbidden },
      async () => {
        // Step 2 (BEFORE inspectWorkspaceRuntimeReadOnly): Pre-routing occupancy & 3-side mode consistency check.
        // Ensures Step 1/2 incomplete manual init returns PROJECT_UNAVAILABLE / INIT_INCOMPLETE instead of blank/NO_AUTHORIZED_PROJECT.
        const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
          workspaceRealPath: binding!.realPath,
          mfHome: storageRoot,
          env: effectiveEnv,
          forbiddenRoots: effectiveForbidden,
        });
        if (modeCheck.status === "init_incomplete") {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "INIT_INCOMPLETE",
            "Manual-mode initialization did not complete; resume or reconcile before using MCP tools.",
          );
        }
        if (modeCheck.status === "mode_mismatch") {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "MODE_MISMATCH",
            `Workspace occupancy and project/control mode records are inconsistent (${modeCheck.reason}).`,
          );
        }
        if (modeCheck.status === "occupancy_unverifiable") {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "OCCUPANCY_UNVERIFIABLE",
            `Unable to verify workspace occupancy state (${modeCheck.reason}).`,
          );
        }
        const manualMode = modeCheck.status === "manual_active" ? modeCheck : null;

        // Step 3: Existing workspace authorization & grant verification (returns FORBIDDEN / GRANT_REVOKED for all 6 tools).
        // Manual projects MUST present an explicit active `host_workspace_grants` row (never fall back to approved_by_actor_ref).
        const inspected = inspectWorkspaceRuntimeReadOnly(
          binding!.realPath,
          binding!.authenticatedPrincipal,
          manualMode !== null ? { requireExplicitGrant: true } : undefined,
        );
        if (inspected.authorization === "blank") {
          return toolErrorPayload(
            "APPROVAL_REQUIRED",
            "NO_AUTHORIZED_PROJECT",
            "Workspace has no initialized/authorized Milestone Flow project store.",
          );
        }
        if (inspected.authorization === "revoked") {
          return toolErrorPayload(
            "FORBIDDEN",
            "GRANT_REVOKED",
            "Workspace host authorization grant has been revoked.",
          );
        }
        if (inspected.authorization === "principal_mismatch") {
          return toolErrorPayload(
            "FORBIDDEN",
            "PRINCIPAL_MISMATCH",
            "Configured MCP principal does not match workspace authorization.",
          );
        }
        if (inspected.authorization !== "ok" || inspected.projectId === null) {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "WORKSPACE_UNAVAILABLE",
            "Workspace project store is unavailable.",
          );
        }
        if (binding!.projectId !== undefined && binding!.projectId !== inspected.projectId) {
          return toolErrorPayload(
            "FORBIDDEN",
            "PROJECT_ID_MISMATCH",
            "Configured projectId does not match workspace project_meta identity.",
          );
        }

        const projectDbPath = resolveProjectSqlitePath(binding!.realPath);
        if (projectDbPath === null) {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "PROJECT_STORE_MISSING",
            "Workspace project store could not be resolved.",
          );
        }

        const rawControlStore =
          manualMode !== null
            ? {
                controlRoot: manualMode.manualControlRoot,
                controlDbPath: manualMode.manualControlDbPath,
              }
            : resolveControlStoreLocation(
                storageRoot,
                effectiveEnv,
                loadedConfig?.controlRoot,
              );
        const controlStore =
          rawControlStore !== null &&
          trustedStorageRoot(
            { root: rawControlStore.controlRoot, forbiddenRoots: effectiveForbidden },
            binding!.realPath,
          ) !== null
            ? rawControlStore
            : null;
        const readOnlyTool = toolName === "mf_status";
        if (!readOnlyTool && controlStore === null) {
          return toolErrorPayload(
            "PROJECT_UNAVAILABLE",
            "CONTROL_DB_REQUIRED",
            "Control database (control.sqlite) could not be resolved; mutating MCP tools require paired control-plane storage.",
          );
        }

        const runInsideStores = async (
          effectiveOwnerId: string,
          serviceRunning: boolean,
          runFencedWrite?: <T>(fn: () => Promise<T> | T) => Promise<T>,
        ): Promise<unknown> => {
          let projectDb: Database.Database | null = null;
          let controlDb: Database.Database | null = null;
          try {
            projectDb = openCompatSqlite(projectDbPath, { readonly: readOnlyTool });
            if (controlStore !== null) {
              controlDb = openCompatSqlite(controlStore.controlDbPath, { readonly: readOnlyTool });
            }

            const expectedManualStoreId = manualMode !== null ? manualMode.manualStoreId : undefined;
            const verifyGrantInLock = (): void => {
              assertActiveGrantUnderLock(
                projectDb!,
                binding!.authenticatedPrincipal,
                inspected.projectId!,
                expectedManualStoreId,
              );
            };

            // For single-fence mutating tools, we are ALREADY inside the write fence (manual write.sqlite
            // or formal service-state.sqlite): re-verify grant & mode inside the lock before any mutation!
            if (!readOnlyTool && runFencedWrite === undefined) {
              try {
                verifyGrantInLock();
              } catch (err) {
                if (err instanceof ProtocolError) {
                  return toolErrorPayload(err.code, err.reason_code ?? err.code, err.message);
                }
                throw err;
              }
            }

            // For staged-commit tools (mf_recover), re-verify grant & mode inside EVERY fenced DB commit!
            const grantCheckedFencedWrite =
              runFencedWrite !== undefined
                ? async <T>(fn: () => Promise<T> | T): Promise<T> =>
                    await runFencedWrite(async () => {
                      verifyGrantInLock();
                      return await fn();
                    })
                : undefined;

            const effectiveControlRoot = controlStore !== null ? controlStore.controlRoot : storageRoot;
            const executor = createCoreMcpToolExecutor({
              project_id: inspected.projectId!,
              formal_root: binding!.realPath,
              project_db: projectDb,
              control_db: controlDb,
              control_root: effectiveControlRoot,
              require_control_db: true,
              service_running: serviceRunning,
              ...(manualMode !== null
                ? { project_mode: "manual" as const, grant_status: "active" as const }
                : {}),
              owner_instance_id: effectiveOwnerId,
              ...(binding!.isolationMode !== undefined
                ? { isolation_mode: binding!.isolationMode }
                : {}),
              ...(grantCheckedFencedWrite !== undefined ? { runFencedWrite: grantCheckedFencedWrite } : {}),
            });

            const out = await executor.callTool(toolName, rawArgs);
            return {
              isError: out.isError,
              content: [{ type: "text", text: JSON.stringify(out.result, null, 2) }],
            };
          } finally {
            if (controlDb !== null) {
              try {
                controlDb.close();
              } catch {
                // Ignore close errors.
              }
            }
            if (projectDb !== null) {
              try {
                projectDb.close();
              } catch {
                // Ignore close errors.
              }
            }
          }
        };

        if (readOnlyTool) {
          return await runInsideStores(
            options.ownerInstanceId ?? (manualMode !== null ? "milestone-flow-manual-mcp" : "milestone-flow-mcp"),
            false,
          );
        }

        // Manual-mode write path: uses <MF_HOME>/manual/<namespace>/write.sqlite fence, NEVER requires service-state.sqlite!
        if (manualMode !== null) {
          const manualOwnerId = options.ownerInstanceId ?? `manual:${manualMode.manualStoreId}`;
          if (toolName === "mf_recover") {
            const perCommitFence = async <T>(fn: () => Promise<T> | T): Promise<T> => {
              const res = await withManualWriteFence(
                manualMode.manualControlRoot,
                binding!.realPath,
                async () => await fn(),
              );
              if (!res.ok) {
                throw new ProtocolError(res.code, res.reason, res.reason_code);
              }
              return res.value;
            };
            return await runInsideStores(manualOwnerId, false, perCommitFence);
          }

          const fenced = await withManualWriteFence(
            manualMode.manualControlRoot,
            binding!.realPath,
            async () => await runInsideStores(manualOwnerId, false),
          );
          if (!fenced.ok) {
            return toolErrorPayload(fenced.code, fenced.reason_code, fenced.reason);
          }
          return fenced.value;
        }

        if (toolName === "mf_recover") {
          // Verify formal service is running & obtain instance_id via a short pre-flight fence,
          // then release it BEFORE `mf_recover` runs so `consumeTerminationObligations` never holds
          // `service-state.sqlite` across `handle.cancel()` / process-tree waits; every DB commit
          // inside `mf_recover` re-acquires & re-verifies `withFormalServiceWriteFence`!
          const preFlight = await withFormalServiceWriteFence(
            controlStore!.controlRoot,
            binding!.realPath,
            async ({ serviceInstanceId }) => serviceInstanceId,
          );
          if (!preFlight.ok) {
            return toolErrorPayload(preFlight.code, preFlight.reason_code, preFlight.reason);
          }
          const expectedServiceInstanceId = preFlight.value;
          const perCommitFence = async <T>(fn: () => Promise<T> | T): Promise<T> => {
            const res = await withFormalServiceWriteFence(
              controlStore!.controlRoot,
              binding!.realPath,
              async () => await fn(),
              { expectedServiceInstanceId },
            );
            if (!res.ok) {
              throw new ProtocolError(res.code, res.reason, res.reason_code);
            }
            return res.value;
          };
          return await runInsideStores(
            options.ownerInstanceId ?? preFlight.value,
            true,
            perCommitFence,
          );
        }

        const fenced = await withFormalServiceWriteFence(
          controlStore!.controlRoot,
          binding!.realPath,
          async ({ serviceInstanceId }) =>
            await runInsideStores(options.ownerInstanceId ?? serviceInstanceId, true),
        );
        if (!fenced.ok) {
          return toolErrorPayload(fenced.code, fenced.reason_code, fenced.reason);
        }
        return fenced.value;
      },
    );
  }

  return {
    state,
    boundWorkspace: binding !== null ? binding.realPath : null,

    async handleLine(line: string): Promise<string | null> {
      if (typeof line !== "string" || line.trim().length === 0) {
        return null;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return jsonRpcError(null, -32700, "parse_error");
      }

      if (!isPlainObject(parsed)) {
        return jsonRpcError(null, -32600, "invalid_request");
      }

      const hasId = Object.prototype.hasOwnProperty.call(parsed, "id");
      const validId = hasId && isValidRequestId(parsed.id) ? parsed.id : null;

      if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
        return jsonRpcError(validId, -32600, "invalid_request");
      }

      if (!hasId) {
        return null;
      }
      if (validId === null) {
        return jsonRpcError(null, -32600, "invalid_request");
      }

      const method = parsed.method;
      const params = parsed.params;

      if (method === "initialize") {
        return jsonRpcResult(validId, {
          protocolVersion: negotiateProtocolVersion(params),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        });
      }

      if (method === "ping") {
        return jsonRpcResult(validId, {});
      }

      if (method === "tools/list") {
        return jsonRpcResult(validId, {
          tools: CORE_MCP_TOOL_DEFINITIONS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
      }

      if (method === "tools/call") {
        if (!isPlainObject(params) || typeof params.name !== "string") {
          return jsonRpcError(validId, -32602, "invalid_params: expected { name, arguments? }");
        }
        if (
          params.arguments !== undefined &&
          !isPlainObject(params.arguments)
        ) {
          return jsonRpcError(validId, -32602, "invalid_params: arguments must be an object");
        }
        const toolResult = await executeToolCall(params.name, params.arguments ?? {});
        return jsonRpcResult(validId, toolResult);
      }

      return jsonRpcError(validId, -32601, `method_not_found: ${method}`);
    },
  };
}
