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
