import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BotRuntime } from '../src/runtime.js';
import { IntervalScheduler } from '../src/scheduler.js';

test('IntervalScheduler starts once, ignores invalid tasks, and coalesces abort/stop while awaiting work', async () => {
  const scheduler = new IntervalScheduler();
  scheduler.add({ everyMs: 0, run: () => assert.fail('invalid task ran') });
  let calls = 0;
  let release;
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const blocker = new Promise(resolve => { release = resolve; });
  const parent = new AbortController();
  scheduler.add({
    everyMs: 5,
    run: async () => {
      calls++;
      began();
      await blocker;
    },
  });
  scheduler.start(parent.signal);
  scheduler.start();
  await started;
  let stopped = false;
  parent.abort();
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(calls, 1);
  await scheduler.stop();
});

test('BotRuntime starts scheduled tasks and awaits their cancellation during stop', async () => {
  const runtime = new BotRuntime({
    mode: 'webhook',
    port: 0,
    webhookSecret: 'secret',
    telegram: { call: async () => true },
  });
  let began;
  const started = new Promise(resolve => { began = resolve; });
  let callbackFinished = false;
  let taskSignal;
  runtime.schedule({
    everyMs: 5,
    run: async signal => {
      taskSignal = signal;
      began();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      callbackFinished = true;
    },
  });
  try {
    await runtime.start();
    await Promise.race([
      started,
      new Promise((_, reject) => setTimeout(() => reject(new Error('scheduled task timed out')), 1000)),
    ]);
    assert.throws(() => runtime.schedule({ everyMs: 1, run: () => {} }), /before runtime start/);
    await runtime.stop();
    assert.equal(taskSignal.aborted, true);
    assert.equal(callbackFinished, true);
  } finally {
    await runtime.stop();
  }
});
