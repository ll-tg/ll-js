import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotRuntime } from '../src/runtime.js';

async function runUntilSecondPoll({ offsetPath, spoolPath = '' }) {
  let resolveSecondPoll;
  const secondPoll = new Promise(resolve => { resolveSecondPoll = resolve; });
  let requests = 0;
  const telegram = {
    async call(method, params) {
      if (method === 'deleteWebhook') return true;
      if (method !== 'getUpdates') throw new Error(`unexpected Telegram method: ${method}`);
      requests++;
      if (requests === 1) return [{ update_id: 41, message: { message_id: 1, chat: { id: 7 }, text: 'first' } }];
      if (requests === 2) resolveSecondPoll(params);
      await new Promise(resolve => setTimeout(resolve, 5));
      return [];
    },
  };
  const runtime = new BotRuntime({
    mode: 'polling',
    port: 0,
    pollingOffsetPath: offsetPath,
    spoolPath,
    telegram,
  });
  await runtime.start();
  let timeout;
  try {
    const observed = await Promise.race([
      secondPoll,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('poller did not request the next offset')), 3000); }),
    ]);
    return observed.offset;
  } finally {
    clearTimeout(timeout);
    await runtime.stop();
  }
}

test('polling persists offsets only after durable queue admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'll-js-polling-'));
  try {
    const memoryOffsetPath = join(root, 'memory.offset');
    await writeFile(memoryOffsetPath, '41');
    assert.equal(await runUntilSecondPoll({ offsetPath: memoryOffsetPath }), 42);
    assert.equal(await readFile(memoryOffsetPath, 'utf8'), '41', 'memory-only admission must not advance the crash-recovery checkpoint');

    const durableOffsetPath = join(root, 'durable.offset');
    const spoolPath = join(root, 'updates.spool');
    await writeFile(durableOffsetPath, '41');
    assert.equal(await runUntilSecondPoll({ offsetPath: durableOffsetPath, spoolPath }), 42);
    assert.equal(await readFile(durableOffsetPath, 'utf8'), '42', 'durable admission should persist the next offset');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
