// Lease backends must provide atomic compare-and-set semantics across every
// process that shares the coordination key. This implementation is intentionally
// process-local; production multi-node deployments must inject a shared backend.
export class InMemoryCoordinationBackend {
  #leases = new Map();
  #fences = new Map();
  #now;

  constructor({ now = () => Date.now() } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.#now = now;
  }

  async acquireLease({ key, owner, ttlMs }) {
    validateLeaseRequest(key, owner, ttlMs);
    const current = this.#leases.get(key);
    const now = this.#now();
    if (current && current.expiresAt > now) return null;
    const fencingToken = (this.#fences.get(key) || 0) + 1;
    this.#fences.set(key, fencingToken);
    const lease = { key, owner, fencingToken, expiresAt: now + ttlMs };
    this.#leases.set(key, lease);
    return { ...lease };
  }

  async renewLease({ key, owner, fencingToken, ttlMs }) {
    validateLeaseRequest(key, owner, ttlMs);
    if (!Number.isSafeInteger(fencingToken) || fencingToken < 1) throw new TypeError('fencingToken must be a positive safe integer');
    const current = this.#leases.get(key);
    const now = this.#now();
    if (!current || current.owner !== owner || current.fencingToken !== fencingToken || current.expiresAt <= now) return null;
    const renewed = { ...current, expiresAt: now + ttlMs };
    this.#leases.set(key, renewed);
    return { ...renewed };
  }

  async releaseLease({ key, owner, fencingToken }) {
    if (typeof key !== 'string' || !key || typeof owner !== 'string' || !owner || !Number.isSafeInteger(fencingToken)) {
      throw new TypeError('releaseLease requires key, owner, and fencingToken');
    }
    const current = this.#leases.get(key);
    if (!current || current.owner !== owner || current.fencingToken !== fencingToken) return false;
    this.#leases.delete(key);
    return true;
  }
}

export function assertCoordinationBackend(backend) {
  const methods = ['acquireLease', 'renewLease', 'releaseLease'];
  if (!backend || methods.some(method => typeof backend[method] !== 'function')) {
    throw new TypeError(`coordinationBackend must implement ${methods.join(', ')}`);
  }
  return backend;
}

function validateLeaseRequest(key, owner, ttlMs) {
  if (typeof key !== 'string' || !key) throw new TypeError('lease key must be a non-empty string');
  if (typeof owner !== 'string' || !owner) throw new TypeError('lease owner must be a non-empty string');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('lease ttlMs must be a positive safe integer');
}
