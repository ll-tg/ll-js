import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryCoordinationBackend } from '../src/coordination.js';
import { BotRuntime } from '../src/runtime.js';

const waitFor = async (predicate, message, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(message);
};

test('concurrent contenders have one lease owner; renewal blocks takeover and expiry fences stale owners', async () => {
  let now = 1000;
  const backend = new InMemoryCoordinationBackend({ now: () => now });
  const contenders = Array.from({ length: 32 }, (_, index) => backend.acquireLease({ key: 'bot', owner: `node-${index}`, ttlMs: 100 }));
  const leases = await Promise.all(contenders);
  const winners = leases.filter(Boolean);
  assert.equal(winners.length, 1);
  const first = winners[0];
  assert.equal(first.fencingToken, 1);

  now = 1050;
  const renewed = await backend.renewLease({ key: 'bot', owner: first.owner, fencingToken: first.fencingToken, ttlMs: 100 });
  assert.equal(renewed.expiresAt, 1150);
  assert.equal(await backend.acquireLease({ key: 'bot', owner: 'standby', ttlMs: 100 }), null);
  assert.equal(await backend.releaseLease({ key: 'bot', owner: 'stale-owner', fencingToken: first.fencingToken }), false);

  now = 1150;
  const takeover = await backend.acquireLease({ key: 'bot', owner: 'standby', ttlMs: 100 });
  assert.equal(takeover.fencingToken, 2);
  assert.equal(await backend.renewLease({ key: 'bot', owner: first.owner, fencingToken: first.fencingToken, ttlMs: 100 }), null);
  assert.equal(await backend.releaseLease({ key: 'bot', owner: first.owner, fencingToken: first.fencingToken }), false);
  assert.equal(await backend.releaseLease({ key: 'bot', owner: takeover.owner, fencingToken: takeover.fencingToken }), true);
});

test('polling runtimes recover from backend errors, renew ownership, and hand off after owner shutdown', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'll-js-coordination-'));
  const storage = new InMemoryCoordinationBackend();
  let acquisitionAttempts = 0;
  const backend = {
    async acquireLease(request) {
      acquisitionAttempts++;
      if (acquisitionAttempts === 1) throw new Error('temporary coordinator outage');
      return storage.acquireLease(request);
    },
    renewLease: request => storage.renewLease(request),
    releaseLease: request => storage.releaseLease(request),
  };
  const calls = { first: 0, second: 0 };
  const makeRuntime = (name, offset) => new BotRuntime({
    mode: 'polling',
    host: '127.0.0.1',
    port: 0,
    pollingTimeoutSeconds: 0,
    pollingOffsetPath: join(directory, offset),
    coordinationBackend: backend,
    coordinationLease: { key: 'same-bot', ownerId: name, ttlMs: 120, retryMs: 10 },
    telegram: {
      async call(method) {
        if (method === 'deleteWebhook') return true;
        if (method !== 'getUpdates') throw new Error(`unexpected method: ${method}`);
        calls[name]++;
        await new Promise(resolve => setTimeout(resolve, 2));
        return [];
      },
    },
  });
  const first = makeRuntime('first', 'first.offset');
  const second = makeRuntime('second', 'second.offset');
  try {
    await first.start();
    await second.start();
    await waitFor(() => calls.first + calls.second > 0, 'polling did not recover after the initial coordinator error');
    const active = calls.first > 0 ? first : second;
    const standby = active === first ? second : first;
    const activeName = active === first ? 'first' : 'second';
    const standbyName = active === first ? 'second' : 'first';
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.ok(calls[activeName] > 1, 'the active poller should renew its lease during continued polling');
    assert.equal(calls[standbyName], 0, 'the standby must not poll while another runtime owns the lease');

    await active.stop();
    await waitFor(() => calls[standbyName] > 0, 'standby did not acquire the lease after owner shutdown');
    assert.ok(acquisitionAttempts > 2, 'lease acquisition should retry after a backend error and after handoff');
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    await rm(directory, { recursive: true, force: true });
  }
});
