import test from 'node:test';
import assert from 'node:assert/strict';
import { PolicyManager } from '../src/policy.js';
import { BotRuntime } from '../src/runtime.js';

const update = () => ({ update_id: 7, message: { text: 'hello', from: { id: 12 }, chat: { id: 34 } } });

test('policy stages run in deterministic order and receive transformed update', async () => {
  const order = [];
  const manager = new PolicyManager({
    transform(value) { order.push('transform'); value.message.text = 'normalized'; },
    before_update(value) { order.push('before_update'); assert.equal(value.message.text, 'normalized'); return { allow: true }; },
    authorize(input) { order.push('authorize'); assert.equal(input.capability, 'telegram.receive'); assert.equal(input.update.message.text, 'normalized'); return true; },
    rate(input) { order.push('rate'); assert.equal(input.update.message.text, 'normalized'); return { bucket: 'tenant-a', cost: 2 }; },
  }, { rateLimit: { limit: 3, windowMs: 1000 }, clock: () => 100 });

  const original = update();
  const decision = await manager.decide(original);
  assert.equal(decision.allow, true);
  assert.equal(decision.update.message.text, 'normalized');
  assert.equal(original.message.text, 'hello');
  assert.deepEqual(order, ['transform', 'before_update', 'authorize', 'rate']);
  const second = await manager.decide(update());
  assert.equal(second.allow, false);
  assert.equal(second.stage, 'rate');
  assert.match(second.reason, /bucket exhausted/);
});

test('policy rate bucket cost resets deterministically at its window boundary', async () => {
  let now = 100;
  const manager = new PolicyManager({ rate: () => ({ bucket: 'shared', cost: 2, limit: 3, windowMs: 50 }) }, { clock: () => now });
  assert.equal((await manager.decide(update())).allow, true);
  assert.equal((await manager.decide(update())).allow, false);
  now = 150;
  assert.equal((await manager.decide(update())).allow, true);
});

test('legacy handler rate limits do not silently become per-update admission limits', async () => {
  const manager = new PolicyManager({ before_update: () => true }, {
    rateLimit: { limit: 1, windowMs: 1000 },
    clock: () => 100,
  });
  assert.equal((await manager.decide(update())).allow, true);
  assert.equal((await manager.decide(update())).allow, true);
});

test('policy denial and callback errors fail closed without invoking downstream handlers', async () => {
  const called = [];
  const runtime = new BotRuntime({
    policy: {
      transform(value) { called.push('transform'); return value; },
      before_update() { called.push('before_update'); return { allow: false, reason: 'maintenance' }; },
      authorize() { called.push('authorize'); return true; },
      rate() { called.push('rate'); return true; },
    },
  });
  runtime.onUpdate(() => called.push('handler'));
  await runtime.handleUpdate(update());
  assert.deepEqual(called, ['transform', 'before_update']);
  assert.equal(runtime.metrics.get('lljs_policy_rejected_total'), 1);

  const broken = new BotRuntime({ policy: { authorize() { throw new Error('backend unavailable'); } } });
  let reached = false;
  broken.onUpdate(() => { reached = true; });
  await broken.handleUpdate(update());
  assert.equal(reached, false);
  assert.equal(broken.metrics.get('lljs_policy_errors_total'), 1);
});

test('transform cannot alter update identity and malformed policy output fails closed', async () => {
  const idChanger = new PolicyManager({ transform(value) { value.update_id++; return value; } });
  const changed = await idChanger.decide(update());
  assert.equal(changed.allow, false);
  assert.equal(changed.stage, 'transform');

  const malformed = new PolicyManager({ rate: () => ({ bucket: '', cost: 0 }) });
  const decision = await malformed.decide(update());
  assert.equal(decision.allow, false);
  assert.equal(decision.stage, 'rate');
  assert.match(decision.error.message, /cost must be a positive integer/);
});

test('webhook policy rejects before queue admission and reports rate denial distinctly', async () => {
  const runtime = new BotRuntime({
    mode: 'webhook', port: 0, webhookSecret: 'secret',
    policy: { before_update: () => false },
  });
  let resolveHandled;
  const handled = new Promise(resolve => { resolveHandled = resolve; });
  runtime.onUpdate(value => resolveHandled(value));
  await runtime.start();
  try {
    const response = await fetch(`http://${runtime.config.host}:${runtime.server.address().port}${runtime.config.webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'secret' },
      body: JSON.stringify(update()),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).stage, 'before_update');
    assert.equal(runtime.queue.depth, 0);

    runtime.policy = new PolicyManager({ rate: () => ({ allow: false }) });
    const limited = await fetch(`http://${runtime.config.host}:${runtime.server.address().port}${runtime.config.webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'secret' },
      body: JSON.stringify({ ...update(), update_id: 8 }),
    });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).stage, 'rate');
    assert.equal(runtime.queue.depth, 0);

    runtime.policy = new PolicyManager({ transform(value) { value.message.text = 'normalized'; } });
    const transformed = await fetch(`http://${runtime.config.host}:${runtime.server.address().port}${runtime.config.webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'secret' },
      body: JSON.stringify({ ...update(), update_id: 9 }),
    });
    assert.equal(transformed.status, 202);
    const admitted = await Promise.race([
      handled,
      new Promise((_, reject) => setTimeout(() => reject(new Error('transformed update was not processed')), 3000)),
    ]);
    assert.equal(admitted.message.text, 'normalized');
  } finally {
    await runtime.stop();
  }
});

test('polling policy denial persists the next durable offset without queue admission', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'll-js-policy-polling-'));
  const offsetPath = join(root, 'offset');
  const spoolPath = join(root, 'updates.spool');
  let calls = 0;
  let resolveNext;
  const nextPoll = new Promise(resolve => { resolveNext = resolve; });
  const runtime = new BotRuntime({
    mode: 'polling', port: 0, pollingOffsetPath: offsetPath, spoolPath,
    policy: { authorize: () => false },
    telegram: {
      async call(method) {
        if (method === 'deleteWebhook') return true;
        calls++;
        if (calls === 1) return [update()];
        if (calls === 2) resolveNext();
        await new Promise(resolve => setTimeout(resolve, 5));
        return [];
      },
    },
  });
  let timeout;
  try {
    await runtime.start();
    await Promise.race([
      nextPoll,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('poller did not advance after policy denial')), 3000); }),
    ]);
    assert.equal(runtime.offset, 8);
    assert.equal(await readFile(offsetPath, 'utf8'), '8');
    assert.equal(runtime.queue.depth, 0);
    assert.equal(runtime.metrics.get('lljs_policy_rejected_total'), 1);
  } finally {
    clearTimeout(timeout);
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  }
});
