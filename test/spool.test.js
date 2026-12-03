import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableQueue } from '../src/spool.js';

test('durable update IDs remain deduplicated after ACK, compaction, and restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lazygram-spool-'));
  const spoolPath = join(directory, 'updates.spool');
  let processed;
  const handled = new Promise(resolve => { processed = resolve; });
  const original = new DurableQueue({
    spoolPath,
    handler: async () => { processed(); },
  });

  try {
    await original.restore();
    await original.start();
    assert.equal(await original.enqueue({ update_id: 42, message: { text: 'once' } }), true);
    await handled;
    await original.stop();
    await original.compact();

    const restarted = new DurableQueue({ spoolPath, handler: async () => {} });
    await restarted.restore();
    assert.equal(restarted.depth, 0, 'the processed update should not be pending');
    assert.equal(await restarted.enqueue({ update_id: 42, message: { text: 'replayed' } }), true);
    assert.equal(restarted.depth, 0, 'a durable duplicate should be accepted without being re-enqueued');
  } finally {
    if (original.running) await original.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
