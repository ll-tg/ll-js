import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramClient } from '../src/telegram.js';

test('TelegramClient uploads nested album files with stable attach references and source basenames', async () => {
  const root = await mkdtemp(join(tmpdir(), 'll-js-telegram-'));
  try {
    await writeFile(join(root, 'cover.jpg'), 'cover');
    let request;
    const telegram = new TelegramClient('token', {
      fileRoot: root,
      fetchImpl: async (_url, options) => {
        request = options;
        return { ok: true, json: async () => ({ ok: true, result: true }) };
      },
    });

    await telegram.call('sendMediaGroup', {
      chat_id: 7,
      media: [
        { type: 'photo', media: 'cover.jpg' },
        { type: 'photo', media: 'https://example.com/remote.jpg' },
      ],
    });

    assert.equal(request.headers, undefined);
    const fields = Object.fromEntries(request.body.entries());
    assert.match(fields.media, /attach:\/\/file0/);
    const attachment = [...request.body.entries()].find(([name]) => name === 'file0')?.[1];
    assert.equal(attachment.name, 'cover.jpg');
    assert.equal(await attachment.text(), 'cover');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('TelegramClient rejects local upload traversal before dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'll-js-telegram-'));
  let requests = 0;
  try {
    const outside = join(root, '..', 'll-js-telegram-outside.jpg');
    await writeFile(outside, 'outside');
    const telegram = new TelegramClient('token', {
      fileRoot: root,
      fetchImpl: async () => {
        requests++;
        return { ok: true, json: async () => ({ ok: true, result: true }) };
      },
    });
    await assert.rejects(
      telegram.call('sendPhoto', { chat_id: 7, photo: '../ll-js-telegram-outside.jpg' }),
      /escapes configured fileRoot/,
    );
    assert.equal(requests, 0);
    await rm(outside, { force: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('TelegramClient transport helpers encode JSON, URL forms, GET query, and multipart uploads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'll-js-telegram-'));
  try {
    await writeFile(join(root, 'upload.jpg'), 'image');
    const requests = [];
    const telegram = new TelegramClient('secret-token', {
      fileRoot: root, rateIntervalMs: 0,
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return { ok: true, json: async () => ({ ok: true, result: 'done' }) };
      },
    });
    await telegram.call('sendMessage', { chat_id: 12, text: 'hello' });
    assert.equal(requests[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].options.body), { chat_id: 12, text: 'hello' });
    await telegram.callForm('send_message', { chat_id: 12, text: 'a b', entities: [{ type: 'bold' }] });
    assert.equal(requests[1].options.headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8');
    const form = new URLSearchParams(requests[1].options.body);
    assert.equal(form.get('text'), 'a b');
    assert.equal(form.get('entities'), '[{"type":"bold"}]');
    await telegram.callForm('sendPhoto', { chat_id: 12, photo: 'upload.jpg' });
    assert.equal(requests[2].options.method, 'POST');
    assert.ok(requests[2].options.body instanceof FormData);
    assert.match(requests[2].options.body.get('photo'), /attach:\/\/file0/);
    await telegram.callGet('getUpdates', { offset: 3, allowed_updates: ['message', 'callback_query'], options: { x: true } });
    const get = requests[3];
    assert.equal(get.options.method, 'GET');
    const url = new URL(get.url);
    assert.equal(url.searchParams.get('offset'), '3');
    assert.equal(url.searchParams.get('allowed_updates'), '["message","callback_query"]');
    assert.equal(url.searchParams.get('options'), '{"x":true}');
    assert.equal(get.options.body, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('callChecked requires and applies the installed schema before dispatch', async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return { ok: true, json: async () => ({ ok: true, result: true }) }; };
  const missing = new TelegramClient('token', { fetchImpl });
  await assert.rejects(missing.callChecked('sendMessage', { chat_id: 1, text: 'x' }), /schema catalog is required/);
  const schema = { validate: (method, params) => method === 'sendMessage' && params.text === 'x' ? { ok: true } : { ok: false, error: 'schema refused parameters' } };
  const checked = new TelegramClient('token', { fetchImpl, schema });
  await assert.rejects(checked.callChecked('sendMessage', { chat_id: 1, text: 'bad' }), /schema refused parameters/);
  assert.equal(requests, 0);
  assert.equal(await checked.callChecked('sendMessage', { chat_id: 1, text: 'x' }), true);
  assert.equal(requests, 1);
});

test('GET rejects local uploads before dispatch and Telegram errors retain metadata without exposing token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'll-js-telegram-'));
  try {
    await writeFile(join(root, 'photo.jpg'), 'image');
    let requests = 0;
    const telegram = new TelegramClient('private-token', { fileRoot: root, rateIntervalMs: 0, fetchImpl: async () => {
      requests++;
      return { ok: false, status: 429, json: async () => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 8 } }) };
    } });
    await assert.rejects(telegram.callGet('sendPhoto', { chat_id: 1, photo: 'photo.jpg' }), /not supported with GET/);
    assert.equal(requests, 0);
    await assert.rejects(telegram.call('sendMessage', { chat_id: 1, text: 'x' }), error => {
      assert.equal(error.message, 'Too Many Requests');
      assert.equal(error.retryAfter, 8);
      assert.equal(error.errorCode, 429);
      assert.deepEqual(error.parameters, { retry_after: 8 });
      assert.ok(!error.message.includes('private-token'));
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('paced requests preserve serial start spacing and webhook polling mode guards', async () => {
  const starts = [];
  const telegram = new TelegramClient('token', { rateIntervalMs: 15, fetchImpl: async (_url, options) => {
    starts.push(Date.now());
    return { ok: true, json: async () => ({ ok: true, result: options.method }) };
  } });
  await Promise.all([telegram.callForm('sendMessage', { chat_id: 1, text: 'a' }), telegram.callGet('getMe'), telegram.call('getMe')]);
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 10);
  assert.ok(starts[2] - starts[1] >= 10);
  await telegram.call('setWebhook', { url: 'https://example.com/hook' });
  await assert.rejects(telegram.callGet('getUpdates'), /webhook is active/);
  await telegram.callForm('deleteWebhook');
  await telegram.callGet('getUpdates');
});
