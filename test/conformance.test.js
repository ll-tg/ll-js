import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiSchema, fetchSchema } from '../src/schema.js';
import { apiRouteAliases, shortRouteAction } from '../src/shortcuts.js';
import { parseDsl, looksLikeDsl, registerDsl } from '../src/dsl.js';
import { TelegramClient } from '../src/telegram.js';
import { BotRuntime } from '../src/runtime.js';
import { DurableQueue } from '../src/spool.js';
import { loadConfig, loadConfigFile } from '../src/config.js';
import { watchTlsFiles } from '../src/tls.js';

const fixtureSchema = new ApiSchema({
  version: 'conformance',
  methods: [
    { name: 'sendMessage', parameters: [{ name: 'chat_id', required: true }, { name: 'text', required: true }, { name: 'reply_markup' }, { name: 'reply_parameters' }, { name: 'parse_mode' }, { name: 'disable_notification' }] },
    { name: 'sendPhoto', parameters: [{ name: 'chat_id', required: true }, { name: 'photo', required: true }, { name: 'caption' }] },
    { name: 'sendLocation', parameters: [{ name: 'chat_id', required: true }, { name: 'latitude', required: true, types: ['Float'] }, { name: 'longitude', required: true, types: ['Float'] }] },
    { name: 'sendAudio', parameters: [{ name: 'chat_id', required: true }, { name: 'audio', required: true }, { name: 'caption' }] },
    { name: 'sendVideo', parameters: [{ name: 'chat_id', required: true }, { name: 'video', required: true }, { name: 'caption' }] },
    { name: 'sendAnimation', parameters: [{ name: 'chat_id', required: true }, { name: 'animation', required: true }, { name: 'caption' }] },
    { name: 'sendVoice', parameters: [{ name: 'chat_id', required: true }, { name: 'voice', required: true }, { name: 'caption' }] },
    { name: 'sendPoll', parameters: [{ name: 'chat_id', required: true }, { name: 'question', required: true }, { name: 'options', required: true }, { name: 'question_parse_mode' }, { name: 'disable_notification' }] },
    { name: 'sendMediaGroup', parameters: [{ name: 'chat_id', required: true }, { name: 'media', required: true }] },
    { name: 'answerCallbackQuery', parameters: [{ name: 'callback_query_id', required: true }, { name: 'text' }, { name: 'show_alert' }] },
    { name: 'pinChatMessage', parameters: [{ name: 'chat_id', required: true }, { name: 'message_id', required: true }, { name: 'disable_notification' }] },
    { name: 'sendDocument', parameters: [{ name: 'chat_id', required: true }, { name: 'document', required: true }, { name: 'caption' }] },
    { name: 'setStickerSetThumbnail', parameters: [{ name: 'name', required: true }, { name: 'user_id', required: true }, { name: 'thumbnail' }, { name: 'format', required: true }] },
  ],
});

test('authoritative schema exposes one canonical route per method', async () => {
  const schema = await fetchSchema();
  const aliases = apiRouteAliases(schema);
  assert.ok(schema.methods.size >= 190);
  assert.ok(aliases.size >= 190);
  for (const [route, method] of aliases) {
    assert.match(route, /^[a-z0-9-]+$/);
    assert.equal(schema.hasMethod(method), true, `${route} must resolve to a schema method`);
  }
  assert.equal(aliases.get('send'), 'sendMessage');
  assert.equal(aliases.get('photo'), 'sendPhoto');
  assert.equal(aliases.get('location'), 'sendLocation');
});

test('schema validation does not accept inherited values for required parameters', () => {
  const inherited = Object.create({ chat_id: 42, text: 'not serialized' });
  assert.deepEqual(fixtureSchema.validate('sendMessage', inherited), {
    ok: false,
    error: 'Missing required parameter(s) for sendMessage: chat_id, text',
  });
  assert.deepEqual(fixtureSchema.validate('sendMessage', { chat_id: 42, text: 'serialized' }), { ok: true });
});

test('raw native .js example is recognized and compiles with the runtime schema', async () => {
  const source = await readFile(new URL('../examples/shortest-syntax-bot.js', import.meta.url), 'utf8');
  assert.equal(looksLikeDsl(source), true);
  const program = parseDsl(source, { schema: await fetchSchema() });
  assert.equal(program.routes.length, 8);
  assert.equal(program.routes.filter(route => route.action.kind === 'api').length >= 4, true);
});

test('canonical parser rejects wrappers, assignments, malformed values, and excess arguments', () => {
  assert.throws(() => parseDsl('/sendMessage(text="no")', { schema: fixtureSchema }), /canonical shortest route syntax/);
  assert.throws(() => parseDsl('/send text="no"', { schema: fixtureSchema }), /canonical shortest route syntax/);
  assert.throws(() => parseDsl('/location 1', { schema: fixtureSchema }), /requires latitude then longitude/);
  assert.throws(() => parseDsl('/send "ok" [broken]', { schema: fixtureSchema }), /Label:callback/);
  assert.throws(() => parseDsl('/photo https://example.com/a.jpg "caption"', { schema: fixtureSchema }), /canonical order/);
});

test('quoted pipes remain reply text and bare array atoms accept whitespace separators', () => {
  const reply = parseDsl('/start "Use | to separate values"', { schema: fixtureSchema });
  assert.equal(reply.routes[0].action.kind, 'reply');
  assert.equal(reply.routes[0].action.text, 'Use | to separate values');

  const poll = parseDsl('/poll "Tea?" [Yes No]', { schema: fixtureSchema });
  assert.deepEqual(poll.routes[0].action.params.options, ['Yes', 'No']);
});

test('generic canonical API routes assign required positional fields before optional schema fields', () => {
  const action = shortRouteAction('sticker-set-thumbnail', ['set-name', 42, 'static', 'thumb.png'], fixtureSchema);
  assert.deepEqual(action.params, { name: 'set-name', user_id: 42, format: 'static', thumbnail: 'thumb.png' });
});

test('audio, video, animation, and voice routes use the canonical caption-first media order', () => {
  for (const [route, method, key] of [
    ['audio', 'sendAudio', 'audio'],
    ['video', 'sendVideo', 'video'],
    ['animation', 'sendAnimation', 'animation'],
    ['voice', 'sendVoice', 'voice'],
  ]) {
    const action = shortRouteAction(route, ['A caption', 'https://example.com/media'], fixtureSchema);
    assert.equal(action.method, method);
    assert.deepEqual(action.params, { chat_id: '{chat_id}', caption: 'A caption', [key]: 'https://example.com/media' });
    assert.throws(() => shortRouteAction(route, ['https://example.com/media', 'A caption'], fixtureSchema), /canonical order/);
  }
});

test('raw DSL callback replies interpolate update placeholders', async () => {
  const calls = [];
  const runtime = new BotRuntime({ telegram: { call: async (method, params) => { calls.push({ method, params }); return true; } } });
  const program = parseDsl('callback_query "Approved for {user_id} in {chat_id}: {text}"', { schema: fixtureSchema });
  registerDsl(runtime, program);
  await runtime.handleUpdate({ callback_query: { id: 'query-1', from: { id: 42 }, data: 'approve', message: { message_id: 5, text: 'Open', chat: { id: 77 } } } });
  assert.deepEqual(calls, [{ method: 'answerCallbackQuery', params: { callback_query_id: 'query-1', text: 'Approved for 42 in 77: Open' } }]);
});

test('legacy Telegram request_user object aliases are normalized before schema validation', async () => {
  const bodies = [];
  const schema = new ApiSchema({ version: 'alias', methods: [{ name: 'sendMessage', parameters: [{ name: 'chat_id', required: true }, { name: 'text', required: true }, { name: 'reply_markup' }] }] });
  const telegram = new TelegramClient('token', {
    schema,
    fetchImpl: async (_url, options) => {
      bodies.push(options.body instanceof FormData ? 'multipart' : JSON.parse(options.body));
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    },
  });
  await telegram.call('sendMessage', {
    chat_id: 1,
    text: 'alias',
    reply_markup: { keyboard: [[{ text: 'Pick', type: 'KeyboardButtonRequestUser', request_user: { request_id: 7 } }]] },
  });
  assert.equal(bodies[0].reply_markup.keyboard[0][0].type, 'KeyboardButtonRequestUsers');
  assert.deepEqual(bodies[0].reply_markup.keyboard[0][0].request_users, { request_id: 7 });
  assert.equal('request_user' in bodies[0].reply_markup.keyboard[0][0], false);
  await assert.rejects(
    telegram.call('sendMessage', {
      chat_id: 1,
      text: 'ambiguous',
      reply_markup: { keyboard: [[{ type: 'KeyboardButtonRequestUser', request_user: { request_id: 1 }, request_users: { request_id: 2 } }]] },
    }),
    /duplicate values for aliased field request_users/,
  );
});

test('runtime preserves reply, mute, and pin ordering semantics', async () => {
  const calls = [];
  const runtime = new BotRuntime({ telegram: { call: async (method, params) => { calls.push({ method, params }); return { message_id: 9, chat: { id: 42 } }; } } });
  runtime.route('/send', 'Hello', 'mute', 'HTML', 'pin');
  await runtime.handleUpdate({ message: { message_id: 3, chat: { id: 42 }, text: '/send' } });
  assert.deepEqual(calls.map(call => call.method), ['sendMessage', 'pinChatMessage']);
  assert.equal(calls[0].params.parse_mode, 'HTML');
  assert.equal(calls[0].params.disable_notification, true);
  assert.equal(calls[1].params.disable_notification, true);
});

test('short route catalog and media constraints reject invalid forms', () => {
  assert.deepEqual(shortRouteAction('location', [1, 2], fixtureSchema).params, { chat_id: '{chat_id}', latitude: 1, longitude: 2 });
  assert.throws(() => shortRouteAction('album', [["photo:a"]], fixtureSchema), /2–10/);
  assert.throws(() => shortRouteAction('forward', ['unexpected'], fixtureSchema), /takes no arguments/);
});

test('poll suffix modifiers map to question_parse_mode and disable_notification', () => {
  const route = parseDsl('/poll "Tea?" [Yes, No] MarkdownV2 quiet', { schema: fixtureSchema }).routes[0];
  assert.deepEqual(route.action, {
    kind: 'api',
    method: 'sendPoll',
    params: {
      chat_id: '{chat_id}',
      question: 'Tea?',
      options: ['Yes', 'No'],
      question_parse_mode: 'MarkdownV2',
      disable_notification: true,
    },
  });
  const notify = parseDsl('/poll "Tea?" [Yes, No] notify', { schema: fixtureSchema }).routes[0];
  assert.equal(notify.action.params.disable_notification, false);
  assert.throws(() => parseDsl('/poll "Tea?" [Yes, No] HTML Markdown', { schema: fixtureSchema }), /Duplicate \/poll modifier/);
});

test('poll preserves structured JSON option objects', () => {
  const options = [{ text: 'A' }, { text: 'B' }];
  const route = parseDsl('/poll "Q?" [{"text":"A"},{"text":"B"}]', { schema: fixtureSchema }).routes[0];
  assert.deepEqual(route.action.params.options, options);
});

test('edit shortcut keeps explicit negative and username chat IDs before message IDs', () => {
  assert.deepEqual(shortRouteAction('edit', ['updated', -100, 12345], fixtureSchema).params, {
    text: 'updated', chat_id: -100, message_id: 12345,
  });
  assert.deepEqual(shortRouteAction('edit', ['updated', 12345, -100], fixtureSchema).params, {
    text: 'updated', chat_id: -100, message_id: 12345,
  });
  assert.deepEqual(shortRouteAction('edit', ['updated', 7, '@channel'], fixtureSchema).params, {
    text: 'updated', chat_id: '@channel', message_id: 7,
  });
});

test('TelegramClient rejects getUpdates while a webhook is active', async () => {
  let requests = 0;
  const telegram = new TelegramClient('token', {
    fetchImpl: async () => {
      requests += 1;
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    },
  });
  await telegram.call('setWebhook', { url: 'https://example.com/hook' });
  await assert.rejects(telegram.call('getUpdates'), /webhook is active/);
  assert.equal(requests, 1);
  await telegram.call('deleteWebhook');
  await telegram.call('getUpdates');
  assert.equal(requests, 3);
});

test('TelegramClient rejects setWebhook after polling until deleteWebhook resets local mode', async () => {
  let requests = 0;
  const telegram = new TelegramClient('token', {
    fetchImpl: async () => { requests += 1; return { ok: true, json: async () => ({ ok: true, result: [] }) }; },
  });
  await telegram.call('getUpdates');
  await assert.rejects(telegram.call('setWebhook', { url: 'https://example.com/hook' }), /cannot be used after polling/);
  assert.equal(requests, 1);
  await telegram.call('deleteWebhook');
  await telegram.call('setWebhook', { url: 'https://example.com/hook' });
  assert.equal(requests, 3);
});

test('TelegramClient serializes requests at the configured interval', async () => {
  const starts = [];
  const telegram = new TelegramClient('token', {
    rateIntervalMs: 25,
    fetchImpl: async () => {
      starts.push(Date.now());
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    },
  });
  await Promise.all([telegram.call('getMe'), telegram.call('getMe')]);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 20, `requests were ${starts[1] - starts[0]}ms apart`);
});

test('nested update placeholders interpolate through arrays and objects', async () => {
  const calls = [];
  const runtime = new BotRuntime({ telegram: { call: async (method, params) => { calls.push({ method, params }); return true; } } });
  runtime.route('/nested', { method: 'sendMessage', params: { chat_id: '{update.message.chat.id}', text: '{update.message.entities.0.type}:{update.message.from.username}' } });
  await runtime.handleUpdate({ update_id: 1, message: { text: '/nested', chat: { id: 42 }, from: { username: 'alice' }, entities: [{ type: 'bot_command' }] } });
  assert.deepEqual(calls[0].params, { chat_id: '42', text: 'bot_command:alice' });
});

test('webhook ingress fails closed without a secret and deduplicates update IDs', async () => {
  const runtime = new BotRuntime({ mode: 'webhook', port: 0, webhookSecret: 'secret', telegram: { call: async () => true } });
  await runtime.start();
  try {
    const request = (body, secret = 'secret') => fetch(`http://${runtime.config.host}:${runtime.server.address().port}${runtime.config.webhookPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify(body) });
    const rejected = await request({ update_id: 6 }, 'not-the-secret');
    assert.equal(rejected.status, 403);
    const first = await request({ update_id: 7, message: { chat: { id: 1 }, text: 'hi' } });
    const zero = await request({ update_id: 0, message: { chat: { id: 1 }, text: 'zero' } });
    const second = await request({ update_id: 7, message: { chat: { id: 1 }, text: 'hi' } });
    assert.equal(first.status, 202);
    assert.equal(zero.status, 202);
    assert.equal((await second.json()).duplicate, true);
    const runtimeWithoutSecret = new BotRuntime({ mode: 'webhook', port: 0, telegram: { call: async () => true } });
    await runtimeWithoutSecret.start();
    try {
      const response = await fetch(`http://${runtimeWithoutSecret.config.host}:${runtimeWithoutSecret.server.address().port}${runtimeWithoutSecret.config.webhookPath}`, { method: 'POST', body: '{}' });
      assert.equal(response.status, 500);
    } finally { await runtimeWithoutSecret.stop(); }
  } finally { await runtime.stop(); }
});

test('configured worker count is honored by the bounded update queue', async () => {
  const runtime = new BotRuntime({ workers: 2, queueCapacity: 4, telegram: { call: async () => true } });
  await runtime.start();
  try {
    assert.equal(runtime.config.workers, 2);
    assert.equal(runtime.queue.workers.length, 2);
  } finally { await runtime.stop(); }
});

test('polling mode rejects webhook updates and reports readiness only after successful polling', async () => {
  const runtime = new BotRuntime({
    mode: 'polling', port: 0, webhookSecret: 'secret', pollingTimeoutSeconds: 0,
    telegram: { call: async method => { if (method === 'getUpdates') { await new Promise(resolve => setTimeout(resolve, 30)); return []; } return true; } },
  });
  await runtime.start();
  try {
    const base = `http://${runtime.config.host}:${runtime.server.address().port}`;
    const readiness = await fetch(`${base}${runtime.config.readyPath}`);
    assert.equal(readiness.status, 503);
    const webhook = await fetch(`${base}${runtime.config.webhookPath}`, { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret' }, body: JSON.stringify({ update_id: 1 }) });
    assert.equal(webhook.status, 404);
    await new Promise(resolve => setTimeout(resolve, 45));
    const readyAfterPoll = await fetch(`${base}${runtime.config.readyPath}`);
    assert.equal(readyAfterPoll.status, 200);
  } finally { await runtime.stop(); }
});

test('webhook byte limit is configurable and rejects oversized request bodies', async () => {
  const runtime = new BotRuntime({ mode: 'webhook', port: 0, webhookSecret: 'secret', maxWebhookBytes: 32, telegram: { call: async () => true } });
  await runtime.start();
  try {
    const response = await fetch(`http://${runtime.config.host}:${runtime.server.address().port}${runtime.config.webhookPath}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'secret' },
      body: JSON.stringify({ update_id: 2, text: 'this request is larger than the configured byte limit' }),
    });
    assert.equal(response.status, 413);
  } finally { await runtime.stop(); }
});

test('dead-letter size limit keeps the failed update pending instead of acknowledging it', async () => {
  const metricValues = new Map();
  const queue = new DurableQueue({
    workers: 1, deadLetterPath: `${process.env.TMPDIR || '/tmp'}/lljs-dead-letter-${Date.now()}`, maxDeadLetterBytes: 1,
    maxRetries: 0, retryBaseMs: 1, metrics: { inc: name => metricValues.set(name, (metricValues.get(name) || 0) + 1) },
    handler: async () => { throw new Error('expected failure'); },
  });
  await queue.start();
  assert.equal(await queue.enqueue({ update_id: 55 }), true);
  await new Promise(resolve => setTimeout(resolve, 40));
  await queue.stop();
  assert.equal(queue.depth + queue.inflight.size, 1);
  assert.ok(metricValues.get('lljs_dead_letter_write_errors_total') > 0);
});

test('runtime config validates worker and ingress/dedup limits and loads their TOML example', async () => {
  assert.equal(loadConfig({ workers: 2, maxWebhookBytes: 2048, webhookDedupWindowMs: 1000 }).workers, 2);
  assert.throws(() => loadConfig({ workers: 0 }), /workers must be a positive integer/);
  assert.throws(() => loadConfig({ maxWebhookBytes: 0 }), /maxWebhookBytes must be a positive integer/);
  const config = await loadConfigFile(new URL('../configs/config.toml.example', import.meta.url));
  assert.equal(config.maxDeadLetterBytes, 67108864);
  assert.equal(config.maxWebhookBytes, 4194304);
  assert.equal(config.webhookDedupWindowMs, 600000);
  const directory = await mkdtemp(join(tmpdir(), 'lljs-config-'));
  try {
    const path = join(directory, 'security.toml');
    await writeFile(path, '[security]\ntls_cert = "server.crt"\ntls_key = "server.key"\ntls_auto_reload = true\ntls_reload_seconds = 5\n');
    const security = await loadConfigFile(path);
    assert.equal(security.tlsAutoReload, true);
    assert.equal(security.tlsReloadIntervalMs, 5000);
    assert.equal(security.tlsCert, 'server.crt');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('TLS watcher reloads changed certificate material and can be stopped', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lljs-tls-watch-'));
  try {
    const cert = join(directory, 'cert.pem'), key = join(directory, 'key.pem');
    await writeFile(cert, 'cert-v1'); await writeFile(key, 'key-v1');
    const reloads = [];
    const server = { setSecureContext: value => reloads.push(value) };
    const stop = await watchTlsFiles(server, { cert, key, intervalMs: 5 });
    await writeFile(cert, 'certificate-version-two');
    await new Promise(resolve => setTimeout(resolve, 25));
    stop();
    assert.equal(reloads.length, 1);
    assert.equal(reloads[0].cert.toString(), 'certificate-version-two');
    assert.equal(reloads[0].key.toString(), 'key-v1');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
