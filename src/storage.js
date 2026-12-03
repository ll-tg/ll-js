export class MemoryStore {
  #map = new Map();

  async get(key) {
    return this.#map.get(key);
  }

  async set(key, value) {
    this.#map.set(key, value);
  }

  async delete(key) {
    this.#map.delete(key);
  }

  async close() {
    // No resources need releasing for this process-local implementation.
  }
}

export function assertStore(store) {
  const methods = ['get', 'set', 'delete', 'close'];
  if (!store || methods.some(method => typeof store[method] !== 'function')) {
    throw new TypeError('store must implement async get(key), set(key, value), delete(key), and close()');
  }
  return store;
}
