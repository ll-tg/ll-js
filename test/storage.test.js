import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, assertStore } from '../src/storage.js';

test('MemoryStore implements the async get/set/delete/close contract', async () => {
  const store = assertStore(new MemoryStore());
  assert.equal(await store.get('key'), undefined);
  await store.set('key', 'value');
  assert.equal(await store.get('key'), 'value');
  await store.delete('key');
  assert.equal(await store.get('key'), undefined);
  await store.close();
});

test('assertStore rejects an incomplete persistence adapter', () => {
  assert.throws(() => assertStore({ get: async () => {}, set: async () => {} }), /delete\(key\), and close\(\)/);
});
