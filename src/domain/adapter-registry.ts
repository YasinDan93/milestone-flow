import { canonicalStringify, isPlainRecord } from '../protocol/canonical-json.ts';
import { invalid, ProtocolError } from '../protocol/errors.ts';
import type { HostAdapter } from './ports.ts';

export interface AdapterDescriptor {
  id: string;
  kind: 'host' | 'reviewer' | 'platform';
  protocol_major: 1;
  version: string;
  capabilities: string[];
}

export class AdapterRegistry {
  readonly #descriptors = new Map<string, AdapterDescriptor>();

  register(input: AdapterDescriptor): void {
    if (!isPlainRecord(input)) invalid('Adapter metadata must be a plain object.');
    const major = Object.getOwnPropertyDescriptor(input, 'protocol_major');
    if (!major || !('value' in major)) invalid('An adapter protocol major value is required.');
    if (major.value !== 1) {
      throw new ProtocolError('INCOMPATIBLE_VERSION', 'Unsupported adapter protocol major.');
    }
    canonicalStringify(input);
    const keys = Object.keys(input);
    if (keys.length !== 5 || !['id', 'kind', 'protocol_major', 'version', 'capabilities'].every((key) => keys.includes(key))) {
      invalid('Adapter metadata has missing or unknown fields.');
    }
    if (typeof input.id !== 'string' || input.id.trim() === ''
      || typeof input.version !== 'string' || input.version.trim() === '') invalid('Adapter identity and version are required.');
    if (!['host', 'reviewer', 'platform'].includes(input.kind)) invalid('Unsupported adapter kind.');
    if (!Array.isArray(input.capabilities) || input.capabilities.some((value) => typeof value !== 'string' || value.trim() === '')
      || new Set(input.capabilities).size !== input.capabilities.length) invalid('Capabilities must be unique nonempty names.');
    if (this.#descriptors.has(input.id)) throw new ProtocolError('CONFLICT', 'Adapter identity is already registered.');
    this.#descriptors.set(input.id, structuredClone(input));
  }

  require(id: string, capability: string): AdapterDescriptor {
    if (typeof capability !== 'string' || capability.trim() === '') invalid('An explicit capability is required.');
    const descriptor = this.#descriptors.get(id);
    if (!descriptor || !descriptor.capabilities.includes(capability)) {
      throw new ProtocolError('UNSUPPORTED_CAPABILITY', 'The adapter does not expose the required capability.');
    }
    return structuredClone(descriptor);
  }

  list(): AdapterDescriptor[] {
    return Array.from(this.#descriptors.values(), (descriptor) => structuredClone(descriptor));
  }
}

// Inspect data properties without evaluating a plugin accessor during registration.
function dataMember<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined {
  for (let owner: object | null = object; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
    const member = Object.getOwnPropertyDescriptor(owner, key);
    if (member) return member.value;
  }
  return undefined;
}

export function registerAdapter(registry: AdapterRegistry, adapter: HostAdapter): AdapterRegistry {
  if (!adapter || typeof adapter !== 'object') invalid('A host adapter is required.');
  const descriptor = dataMember(adapter, 'descriptor');
  if (!isPlainRecord(descriptor) || dataMember(descriptor, 'kind') !== 'host') invalid('A host descriptor is required.');
  for (const name of ['submit', 'query', 'collect', 'cancel', 'continueExecutionSession'] as const) {
    if (typeof dataMember(adapter, name) !== 'function') invalid('Missing host operation: ' + name);
  }
  registry.register(descriptor);
  return registry;
}
