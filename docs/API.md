# JavaScript API and lifecycle

## Launcher and library entrypoints

The CLI accepts any `.js` or `.mjs` source path (default `main.js`). It detects canonical raw lazygram DSL or imports an ES module exporting `register(runtime, telegram)`; module entrypoints receive `lazygram` as a global before import. The launcher owns runtime startup, so entrypoints do not need to call `start()` or `run()`.

```lz
/start "Welcome"
text "You wrote: {text}"
callback_query:approve "Approved" alert
/photo "A photo" ./assets/photo.jpg
```

Run it as `ll-js main.js`, `ll-js bot.js`, or `ll-js my-bot.mjs`. Raw shortest syntax has no `@language` blocks; JavaScript handlers belong in an ES module exporting `register(runtime, telegram)`. The package can also be imported as a normal Node.js ES module:

```js
import { BotRuntime, TelegramClient, fetchSchema, send, action, keyboard, mediaGroup, sequence } from 'lazygram';
```

The launcher and framework are JavaScript; bot source files use `.js` or `.mjs`. No API schema database is checked in. `fetchSchema()` downloads the same schema when invoked by application code. `ApiSchema` validates known method and parameter names through `TelegramClient.call()`.

### Application dependencies

Library users may use packages from the JavaScript/Node ecosystem through normal Node ESM imports. Declare packages your application actually uses in its own `package.json`, install them using the package manager chosen for that application, and import them normally. For example, an application that elects to use Zod would declare `zod` as its own dependency and could validate input in a handler like this:

```js
import { z } from 'zod';

const requestSchema = z.object({ name: z.string().min(1) });
bot.route('text', ctx => {
  const request = requestSchema.parse({ name: ctx.text });
  return ctx.reply(`Hello, ${request.name}`);
});
```

Lazygram does not auto-install packages, inspect `requires` declarations, or add application packages to this framework's manifest. The example is illustrative and does not add Zod as a framework dependency.

## Short route syntax in JavaScript

A slash-command route can infer a Telegram API action from its canonical method-free route name. Arguments are positional; the shortest route form does not include an API method name or `name=value` assignment:

```js
bot.route('/start', 'Welcome');
bot.route('/send', 'Choose', ['Yes:yes']);
bot.route('/send', 'Hello', 'mute', 'HTML', 'pin');
bot.route('/location', 16.8409, 96.1735); // latitude, longitude
bot.route('/photo', 'Photo', 'https://example.com/p.jpg'); // caption, media
bot.route('/document', 'Manual', './assets/manual.pdf'); // caption, media
bot.route('/poll', 'Tea?', ['Yes', 'No']);
bot.route('/forward');
bot.route('text', ctx => ctx.reply(`Echo: ${ctx.text}`));
bot.route('ping', 'pong');
bot.route('callback_query:approve', ctx => ctx.api.answerCallbackQuery({
  callback_query_id: ctx.value.id, text: 'Approved',
}));
```

Core method-free names include `/send`, `/photo`, `/document`, `/location`, `/edit`, `/poll`, `/album`, `/reply`, `/forward`, `/copy`, `/updates`, `/webhook`, `/off`, `/ban`, and `/count`. For the other methods in an attached API schema, a unique method-free name is generated from the method name; route collisions use the full kebab-case name. This supports a single canonical short alias rather than equivalent aliases for the same method. A redundant `action('sendMessage', ...)` wrapper on `/send` (or the equivalent wrapper on another canonical short route) is rejected. The explicit `action(method, params)` form remains available on generic command, text, or event routes.

`/send` accepts optional Telegram option objects and compact modifier words. `['Yes:yes', 'No:no']` creates a one-row inline keyboard; the text before `:` is the label and the text after is callback data. `HTML`, `MARKDOWN`, and `MARKDOWNV2` select parse mode; `mute`/`silent`/`quiet` suppress notifications, `unmute`/`notify` restore them, and `pin` pins the sent message. Distinct modifiers can appear in any order. Pinning sends first and pins the returned message; muted pin notifications follow the send's `disable_notification` setting.

Photo and document forms accept one media value or exactly `(caption, media)`; the media-first/caption-second spelling is not accepted as another form. `/location` uses latitude then longitude. `/edit` takes updated text and two IDs, and applies the conventional numeric chat/message ID heuristic. `/reply`, `/forward`, and `/copy` derive the relevant IDs from the triggering message. A JavaScript options object is available where a Bot API call needs additional named options.

`send(text, options)` builds a reply action; `action(method, params)` builds a generic Telegram call action. Route callbacks can `await` any number of API calls in order; JavaScript supplies normal control flow and error semantics for those actions. Exact string and regular-expression text patterns, text predicates, slash commands, named events, and event payload filters are supported. `route('/name', ...)` matches the exact command payload, while lower-level `command()` aliases retain their compatibility behavior. The `text` catch-all excludes slash commands. An event payload filter compares the suffix after `:` to extracted `data`, `query`, `id`, `user_id`, `chat_id`, or `invoice_payload` scalars.

For concise event responses, `route('callback_query', 'Received', 'alert')` answers a callback query and `route('inline_query', [])` sends an empty result list. `onEvent(name, handler)` accepts every canonical Telegram update event; see [Shortest syntax](Shortest-Syntax.md) for the complete list.

The context includes `update`, `event`, `value`, `message`, `chat`, `from`, `text`, `runtime`, `api`, and `reply()`/`send()` aliases. `ctx.reply(text, options)` maps to `sendMessage` with the current chat ID. Per-update helpers include `sendPhoto(photo, caption, options)`, `sendDocument(document, caption, options)`, `sendLocation(latitude, longitude, options)`, `sendPoll(question, options, extra)`, `editMessageText(text, chatId, messageId, options)`, `forward()`, and `copy()`. For `editMessageText`, the two numeric IDs may be reversed when the smaller is the message ID; prefer explicit `chatId`-then-`messageId` to avoid inference. `keyboard()`, `mediaGroup([...])` (2–10 items), and `sequence(ctx.api, action(...), ...)` are convenience helpers. `modifiers()`, `pollOptions()`, `messageParams()`, `editTextParams()`, and `positional()` are exported standalone helpers. The method-named `positional()` helper is not the shortest route form; its photo/document arguments use the same caption-first order. `BotRuntime` also preserves `onUpdate(handler)`, `on(event, handler)`, and aliases `command`/`onCommand`/`on_command`, `text`/`onText`/`on_text`, and `onEvent`/`event`/`on_event`; convenience routes include `callback_query()` and `inline_query()`.

`bot.use((ctx, next, runtime) => ...)` (also `bot.middleware(...)`) registers native JavaScript route middleware. Middleware wraps each matching event, command, or text route in registration order; call and await `next()` to continue, or omit it to deny that route. Middleware can implement route authorization using `ctx.from`, `ctx.chat`, and `ctx.update`. `bot.feature(name)` returns fail-closed middleware that continues only when `new BotRuntime({ features: { [name]: true } })` enables that feature; denied dispatches increment `lljs_feature_gated_total`. An optional in-memory fixed-window limiter can be enabled with `new BotRuntime({ rateLimit: { limit: 20, windowMs: 60_000 } })`. It is applied to route dispatches, keyed by `ctx.from.id`, then `ctx.chat.id`, with `global` as fallback; provide `key(ctx)` to override. Rejected dispatches increment `lljs_rate_limited_total`. This limiter is process-local and resets on restart; it is not a distributed or durable quota system.

`bot.on('beforeUpdate', handler)` transforms updates before `onUpdate()` handlers and route matching. Return a replacement object to transform the update, `undefined` to leave it unchanged, or `null` to explicitly reject it. Other non-object return values fail with a `TypeError`. This hook runs before update handlers; route middleware runs later around matched route callbacks.

Placeholder expansion is provided for `{text}`, `{chat_id}`, `{message_id}`, `{user_id}`, `{data}`, `{query}`, `{event_id}`, `{update_id}`, and available query/poll identifiers in declarative route values, including arbitrary nested update paths such as `{update.message.chat.id}`, `{update.message.entities.0.type}`, and `{update.callback_query.from.username}`. Expansion recursively traverses nested arrays and objects, is one-pass, and missing paths fail loudly. Rich Telegram update inspection remains available through `ctx.update` and `ctx.value`.

## TelegramClient

The explicit `telegram.call(method, params)` API remains available and sends JSON POST requests. `callForm(method, params)` sends URL-encoded POST data when there are no local files, and multipart form data when local file uploads are needed. `callGet(method, params)` sends parameters as a URL query; arrays and objects are JSON-serialized, scalar values are stringified, and local file uploads are rejected. Unknown method properties form callable API shorthand and are canonicalized before any installed schema validation:

```js
await telegram.send_message({ chat_id: 1, text: 'hello' });
await telegram.sendMessage({ chat_id: 1, text: 'hello' });
await telegram.answer_callback_query({ callback_query_id: id });
await telegram.callForm('sendMessage', { chat_id: 1, text: 'hello' });
await telegram.callGet('getMe');
```

`call()` preserves its compatibility behavior: local deterministic validation and optional schema validation when a catalog is installed. `callChecked(method, params)` requires an installed schema catalog and runs its `validate()` check before dispatch; it rejects without making a request if the catalog is absent or validation fails. All helpers preserve aliases, per-client request pacing, and getUpdates/webhook mode guards. Telegram failures reject with `errorCode`, `parameters`, and `retryAfter` metadata when supplied by Telegram. Failed calls are not automatically retried; callers decide whether/how to act on `retryAfter`.

Irregular API naming or parameters may require the canonical Telegram method and parameter names.

`TelegramClient` accepts `fileRoot` and `maxUploadBytes` options; the CLI passes these values from runtime configuration. A local path in a media parameter (`photo`, `document`, `video`, `audio`, `animation`, `voice`, `video_note`, `thumbnail`, or album `media`) is uploaded using multipart form data. Local files must resolve under `fileRoot`, be regular files, and fit the configured size cap (16 MiB by default); traversal and symlink escapes are rejected. URLs and Telegram file IDs are passed through as ordinary values. Set `fileRoot` deliberately for production; it defaults to the current working directory.

Telegram API request starts are serialized per client with a default interval of `1000 / 30` ms, matching the canonical client’s fixed request pacing. Set `rateIntervalMs` in the constructor to tune it; `0` disables the delay. This is not an automatic retry policy: failed calls reject immediately, and a returned Telegram `parameters.retry_after` is exposed as `error.retryAfter` for the caller to handle. It is per-client pacing, not a shared global or distributed rate limiter.

At the Telegram object boundary, a keyboard button with `type: 'KeyboardButtonRequestUser'` and `request_user: {...}` is normalized to the current `KeyboardButtonRequestUsers` / `request_users` spelling. This recursive compatibility alias does not rewrite ordinary text values or unrelated objects.

## Runtime guarantees

`BotRuntime` provides webhook/polling ingress, configurable worker concurrency (`workers`, default 9), bounded queue capacity, optional spool replay and dead-letter handling, bounded retry backoff, durable polling offsets, fail-closed webhook secret validation using constant-time digest comparison, and duplicate-update suppression. Without a spool, duplicate history is in memory; a durable spool persists all seen IDs across ACK, compaction, and restart (with history growing as new distinct IDs arrive). Webhook bodies are capped by `maxWebhookBytes` (4 MiB by default); in-memory webhook duplicate records expire after `webhookDedupWindowMs` (10 minutes by default) and are capped by `webhookDedupMaxEntries` (100,000 by default). `maxDeadLetterBytes` can cap the dead-letter journal; `0` means unlimited, and a full/unwritable dead-letter queue leaves the failed update pending for retry. Polling mode rejects webhook ingress, and `/readyz` remains unavailable until the queue is running and the poller has completed a successful `getUpdates` call. The runtime provides health/readiness/Prometheus endpoints and graceful `stop()`. Polling calls `deleteWebhook(drop_pending_updates=false)` once before its first `getUpdates` request. Startup resolves after the listener is bound; this is distinct from polling readiness. `reload(register?)` stops and restarts a running instance. When a registration callback is provided, prior update handlers, routes, and hooks are replaced; if registration fails, the previous registrations are restored and the running instance is restarted. `createTlsServer()` provides a Node HTTPS/mTLS server helper. `assertStore()` requires async `get(key)`, `set(key, value)`, `delete(key)`, and `close()` methods; `MemoryStore` implements that contract without persistent storage. `BotRuntime.schedule({ everyMs, run })` registers process-local tasks before `start()`; the runtime starts the scheduler with itself and awaits active callbacks during `stop()`. Task callbacks receive an `AbortSignal`, first run after one interval, do not overlap with themselves, and callback errors are isolated. The exported `IntervalScheduler` remains available for standalone use. These tasks are process-local and do not provide persisted configuration or cross-process scheduling.

## Port scope

The JS port uses JavaScript programs and handlers. Application-specific policies can be expressed as ordinary JS callbacks. Go/Rust daemons, generated protocol bindings, and their build commands are outside this repository's JavaScript-only scope.

## Durable queue on-disk format

Framework-created durable queue spool and dead-letter records use binary LLQ1 frames: four-byte magic, a 32-bit big-endian UTF-8 payload length, payload bytes, and a 32-bit big-endian CRC-32. The payload is JSON-serialized queue data (so Telegram update payloads remain raw JSON text within the binary frame); the payload limit is 8 MiB. Restore validates each frame and truncates a torn, malformed, oversized, or checksum-invalid tail to the last valid boundary. ACK records are durable journal frames and retain their replay semantics. Writer locks use binary LLL1 leases in the `.writer-lock` file; owner metadata uses a binary `lease.bin` inside the `.owner-lease` directory.

Existing JSONL spools are not auto-migrated. Restore fails with an explicit compatibility instruction and leaves the old file untouched; back up and migrate valid records to LLQ1 frames before reopening with this release.

## CLI, policy, and coordination

The launcher accepts `--config`, `--mode`, and `--port`. Raw route DSL does not support `@language` blocks; use an ES module exporting `register(runtime, telegram)` for JavaScript handlers. The exported `PolicyManager` and `BotRuntime` stages are `transform`, `before_update`, `authorize`, and `rate`; admission failures are fail-closed.

`InMemoryCoordinationBackend`, `coordinationBackend`, and `coordinationLease` provide the public coordination contract. `Metrics`, `durableOffset`, `saveOffset`, `loadConfig`, and `loadConfigFile` are also public operational APIs. The metrics endpoint and names should be exposed only on the trusted management interface.

The runtime fetches the Telegram schema for shortest-syntax startup, so network access and upstream schema availability are startup prerequisites.
