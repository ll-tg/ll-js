# lazygram

Lazygram is a JavaScript Telegram bot framework and runtime. This repository is the `ll-tg/ll-js` JavaScript port; bot programs and framework code use ordinary `.js` files and Node.js (20+). It retains the repository name and Git remote, with `ll-js` as the CLI executable.

## Install and run

```sh
npm install github:ll-tg/ll-js#main
export TELEGRAM_BOT_TOKEN="your-token"
ll-js bot.js
# or use the npm launcher scripts
npm start
npm run bot
npm run cli -- bot.js --mode polling
```

The official CLI accepts any `.js` or `.mjs` source path (default: `main.js`). It auto-detects canonical raw lazygram DSL or an ES module exporting `register(runtime, telegram)`; module entrypoints receive `globalThis.lazygram` before import, while the launcher registers handlers and owns runtime startup. For raw DSL, write for example:

```lz
/start "Welcome"
text "You wrote: {text}"
callback_query:approve "Approved" alert
/photo "A photo" ./assets/photo.jpg
```

Save the source with the native `.js` or `.mjs` extension and run it directly, with no imports, `.lz` file, or companion file:

```sh
export TELEGRAM_BOT_TOKEN="your-token"
ll-js main.js
# or: ll-js bot.js
# or: ll-js my-bot.mjs
```

The CLI derives the method-free API route catalog and positional parameter schema from the same Telegram API schema it loads for runtime validation. Raw shortest-syntax sources do not support `@language` blocks; use an ES module exporting `register(runtime, telegram)` for JavaScript handlers. For ordinary module-based library use:

```js
import { BotRuntime, TelegramClient, fetchSchema, send, action } from 'lazygram';

const telegram = new TelegramClient(process.env.TELEGRAM_BOT_TOKEN, {
  schema: await fetchSchema(),
});
const bot = new BotRuntime({ telegram });
bot.route('/start', send('Welcome'));
bot.route('text', async ctx => ctx.reply(`Echo: ${ctx.text}`));
bot.route('callback_query:approve', action('answerCallbackQuery', {
  callback_query_id: '{event_id}', text: 'Approved',
}));
await bot.start();
```

`send(text, options)` describes a concise chat reply; `action(method, params)` describes a generic Telegram API call. Canonical method-free routes accept positional values, for example `bot.route('/location', 16.8409, 96.1735)` (latitude then longitude) and `bot.route('/send', 'Choose', ['Yes:yes'])` (compact inline keyboard). For photo/document routes, the canonical caption order is caption first, then media; parse-mode, mute/notify, and pin modifiers are order-independent. An equivalent API-method wrapper on its canonical route is rejected. Route declarations accept exact command patterns (`/start`), exact text (`ping`), non-command `text` catch-all, all canonical Telegram event names, and `event:payload` filters. Direct event responses include `bot.route('callback_query', 'Received', 'alert')` and `bot.route('inline_query', [])`. Handler callbacks receive a context with `update`, `event`, `value`, `message`, `chat`, `from`, `text`, `api`, `reply()`, `send()`, `forward()`, and `copy()`.

## Routes and Telegram actions

```js
bot.route('/start', 'Welcome');              // shortest command reply
bot.route('/help', send('Help', { parse_mode: 'HTML' }));
bot.route('/send', 'Choose', ['Yes:yes']);      // compact inline keyboard
bot.route('/location', 16.8409, 96.1735);      // latitude, then longitude
bot.route('/photo', 'Photo', 'https://example.com/photo.jpg'); // caption, then media
bot.route('text', ctx => ctx.reply(`You wrote: ${ctx.text}`));
bot.route('ping', 'pong');                   // exact text
bot.route('callback_query:approve', ctx => ctx.api.answerCallbackQuery({
  callback_query_id: ctx.value.id,
  text: 'Approved',
}));
```

The same behavior is available through the explicit APIs: `command()`/`onCommand()`/`on_command()`, `text()`/`onText()`/`on_text()`, `onEvent()`/`event()`/`on_event()`, `callback_query()`, and `inline_query()`. Patterns can also be regular expressions or predicates using `text(pattern, handler)`. Route placeholders include `{text}`, `{chat_id}`, `{message_id}`, `{user_id}`, `{data}`, `{query}`, and `{event_id}`; unavailable fields raise an error rather than silently expanding to empty text.

Telegram requests can use either `telegram.call('sendMessage', params)` or direct method shorthand such as `telegram.send_message(params)` / `telegram.sendMessage(params)`. Method names are canonicalized to Telegram's camelCase form. The remote Telegram Bot API schema is fetched on demand and can validate API method and parameter names. Use `ctx.reply(text, options)` for a reply to the current chat, and `ctx.forward()` / `ctx.copy()` to act on the triggering message in that chat. Use `bot.reload(register)` to replace registered update handlers/routes; if registration throws, the previous registrations are restored and a running runtime is restarted.

## Runtime and configuration

The runtime supports webhook and long-polling ingress, fixed nine-worker processing, a bounded queue, optional durable spool replay and dead-letter output, retry backoff, durable polling offsets, graceful stop/reload, webhook-secret validation, a 1 MiB webhook request-body limit measured in bytes, TLS server construction, and `/healthz`, `/readyz`, and `/metrics` endpoints. Startup waits for the listener to bind before reporting readiness. Configuration is available through the JavaScript config API and `configs/config.toml.example`; environment variables include `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`.

When `spoolPath` is configured, admission is journaled before acceptance. Updates with an integer `update_id` already present in that durable queue history are treated as accepted duplicates and are not enqueued again, including after delivery and compaction. The retained ID history grows with distinct updates. Failed work without a durable ACK is replayable after restart; a crash after an external side effect but before its ACK can repeat that side effect, so this is not exactly-once delivery. Without a spool path, queue and deduplication state are memory-only.

A durable spool permits only one active worker owner at a time. An owner lease is held for the running queue worker lifecycle; a live competing process/instance is rejected, and a lease left by a dead process can be reclaimed. The lease uses PID liveness, so PID reuse can make a stale lease appear live; unreadable/incomplete leases fail closed and require operator cleanup after confirming no queue owner is running. This is single-host filesystem coordination, not distributed locking for arbitrary network filesystems.

Keep credentials in environment variables or a secret manager. Treat webhook ingress, spool, and dead-letter paths as operational infrastructure; the exported `MemoryStore` is a minimal storage interface, not a durable application database. Put a public listener behind a TLS reverse proxy or use the TLS helper; run one active polling/webhook consumer per token.

## JavaScript-only scope

This port implements framework and bot code in JavaScript. JavaScript handlers and `BotRuntime` hooks can host application-owned policy functions. It does not include the Go/Rust daemon build and maintenance commands.

Register native JavaScript route middleware with `bot.use((ctx, next) => next())` (or `bot.middleware(...)`); omit `next()` to suppress a matching route. An optional process-local limiter is configured as `new BotRuntime({ rateLimit: { limit: 20, windowMs: 60_000 } })`. See API.md for middleware ordering, key selection, and limitations.

## Validate

```sh
npm test
npm run check
```

The test suite uses Node's built-in test runner; no third-party runtime dependencies are required. See API.md and SECURITY.md for API and deployment details. shortest-syntax-bot.js is raw, import-free DSL stored with the required `.js` extension and launched by `ll-js`; shortest-syntax.js shows the regular JavaScript module API.

To run the exact raw DSL example in shortest-syntax-bot.js, invoke it directly with `ll-js examples/shortest-syntax-bot.js` (set `TELEGRAM_BOT_TOKEN` first). The CLI reads the provided source path and detects DSL from its contents, so `.js` is accepted as a filename extension; it is not a JavaScript module and needs no import, wrapper, or `.lz` companion. This command starts a real bot runtime and contacts Telegram, so do not use it as a parser-only check.
