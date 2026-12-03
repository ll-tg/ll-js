import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSchema, fetchSchema, SCHEMA_URL } from '../src/schema.js';
import { parseDsl, looksLikeDsl } from '../src/dsl.js';
import { BotRuntime } from '../src/runtime.js';

const schema = new ApiSchema({
  version: 'test',
  methods: [
    { name: 'sendMessage', parameters: [{ name: 'chat_id', required: true }, { name: 'text', required: true }, { name: 'reply_markup' }, { name: 'entities' }] },
    { name: 'sendPhoto', parameters: [{ name: 'chat_id', required: true }, { name: 'photo', required: true }, { name: 'caption' }] },
    { name: 'sendLocation', parameters: [{ name: 'chat_id', required: true }, { name: 'latitude', required: true }, { name: 'longitude', required: true }] },
    { name: 'answerCallbackQuery', parameters: [{ name: 'callback_query_id', required: true }, { name: 'text' }, { name: 'show_alert' }] },
    { name: 'answerInlineQuery', parameters: [{ name: 'inline_query_id', required: true }, { name: 'results', required: true }] },
    { name: 'pinChatMessage', parameters: [{ name: 'chat_id', required: true }, { name: 'message_id', required: true }, { name: 'disable_notification' }] },
  ],
});

test('remote schema loader uses the authoritative API URL and does not persist data', async () => {
  let requested;
  const loaded = await fetchSchema(undefined, async (url, options) => {
    requested = { url, options };
    return { ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ version: 'test', methods: [{ name: 'getMe', parameters: [] }] }) };
  });
  assert.equal(requested.url, SCHEMA_URL);
  assert.equal(requested.options.signal instanceof AbortSignal, true);
  assert.equal(loaded.hasMethod('getMe'), true);
});

test('shortest DSL compiles routes, modifiers, keyboard, placeholders, and sequences', () => {
  const program = parseDsl([
    '/start "Welcome {chat_id}"',
    '/send "Choose" [Yes:yes, No:no]',
    '/location 16.8409 96.1735',
    '/welcome "Welcome" | photo:https://example.com/a.jpg "A photo"',
    'callback_query:approve "Approved" alert',
    'inline_query []',
    'text "Echo: {text}"',
  ].join('\n'), { schema });
  assert.equal(program.routes.length, 7);
  assert.equal(program.routes[1].action.kind, 'api');
  assert.deepEqual(program.routes[1].action.params, {
    chat_id: '{chat_id}',
    text: 'Choose',
    reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'yes' }, { text: 'No', callback_data: 'no' }]] },
  });
  assert.equal(program.routes[3].action.kind, 'sequence');
  assert.equal(program.routes[4].action.kind, 'callback');
  assert.equal(program.routes[5].action.kind, 'inline');
});

test('send parses quoted keyboard components and preserves JSON entities and markup', () => {
  const keyboard = parseDsl('/send "Choose" ["Needs : help":yes, Yes:"callback, value"]', { schema });
  assert.deepEqual(keyboard.routes[0].action.params.reply_markup, {
    inline_keyboard: [[
      { text: 'Needs : help', callback_data: 'yes' },
      { text: 'Yes', callback_data: 'callback, value' },
    ]],
  });
  assert.throws(() => parseDsl('/send "Choose" [Needs space:yes]', { schema }), /must be quoted/);

  const entities = parseDsl('/send "Hello" [{"type":"bold","offset":0,"length":5}]', { schema });
  assert.deepEqual(entities.routes[0].action.params.entities, [
    { type: 'bold', offset: 0, length: 5 },
  ]);
  const markup = parseDsl('/send "Choose" {"inline_keyboard":[[{"text":"Open","callback_data":"open"}]]}', { schema });
  assert.deepEqual(markup.routes[0].action.params.reply_markup, {
    inline_keyboard: [[{ text: 'Open', callback_data: 'open' }]],
  });
});

test('language blocks remain absent and are rejected', () => {
  assert.throws(() => parseDsl('@js bot { console.log("no"); }', { schema }), /language blocks are not supported/);
  assert.throws(() => parseDsl('/start js:bot', { schema }), /language-block route targets are not supported/);
});

test('runtime dispatches exact commands and text routes through the Telegram client', async () => {
  const calls = [];
  const telegram = { call: async (method, params) => { calls.push({ method, params }); return { message_id: 8, chat: { id: 42 } }; } };
  const runtime = new BotRuntime({ telegram });
  runtime.route('/start', 'Welcome');
  runtime.route('text', ctx => ctx.reply(`Echo: ${ctx.text}`));
  await runtime.handleUpdate({ update_id: 1, message: { message_id: 7, chat: { id: 42 }, text: '/start' } });
  await runtime.handleUpdate({ update_id: 2, message: { message_id: 9, chat: { id: 42 }, text: 'hello' } });
  assert.deepEqual(calls.map(call => call.params.text), ['Welcome', 'Echo: hello']);
  assert.equal(calls[0].params.reply_parameters.message_id, 7);
  assert.equal(calls[1].params.reply_parameters.message_id, 9);
});

test('DSL detection accepts native .js raw source and module source remains separate', () => {
  assert.equal(looksLikeDsl('// comment\n/start "ok"'), true);
  assert.equal(looksLikeDsl('export function register(bot) { bot.route("/start", "ok"); }'), false);
});
