import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntervalScheduler } from '../src/scheduler.js';

test('IntervalScheduler starts once, ignores invalid tasks, and awaits active callbacks', async () => {
  const scheduler = new IntervalScheduler();
  scheduler.add({ everyMs: 0, run: () => assert.fail('invalid task ran') });
  let calls = 0;
  let release;
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const blocker = new Promise(resolve => { release = resolve; });
  scheduler.add({
    everyMs: 5,
    run: async () => {
      calls++;
      began();
      await blocker;
    },
  });
  scheduler.start();
  scheduler.start();
  await started;
  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(calls, 1);
  await scheduler.stop();
});
