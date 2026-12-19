import type { Credential } from './auth.ts';
import type { HttpApp, HttpRequest } from './http-compat.ts';
import {
  createMultiProjectHub,
  type ManagedProjectHandle,
  type MultiProjectHub,
  type MultiProjectHubOptions,
  type PairingTicket,
  type ProjectSettingsProjection,
} from './multi-project-hub.ts';
import { mountMultiProjectCoreRoutes } from './multi-project-routes-core.ts';
import { mountMultiProjectOpsRoutes } from './multi-project-routes-ops.ts';

export {
  createMultiProjectHub,
  type ManagedProjectHandle,
  type MultiProjectHub,
  type MultiProjectHubOptions,
  type PairingTicket,
  type ProjectSettingsProjection,
};

export function mountMultiProjectRoutes(
  app: HttpApp,
  hub: MultiProjectHub,
  getCredential: (request: HttpRequest) => Credential | undefined,
  isControlTokenActive?: (token: string) => boolean | Promise<boolean>,
): void {
  mountMultiProjectCoreRoutes(app, hub, getCredential, isControlTokenActive);
  mountMultiProjectOpsRoutes(app, hub, getCredential);
}
