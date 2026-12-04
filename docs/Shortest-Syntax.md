# Lazygram shortest routes in JavaScript

The parser supports non-block route syntax directly in a native JavaScript-extension source file. The shared reference is the `Shortest-Syntax.md` guide.

## Entrypoints and startup

Any `.js` or `.mjs` source file can be selected directly (the default is `main.js`). A raw DSL file needs no exports; an ES module bot instead exports `register(runtime, telegram)`. The CLI detects the form, configures Telegram, registers handlers, and starts the runtime; entrypoint code need not call `run()` or `start()`.

```sh
TELEGRAM_BOT_TOKEN=... node src/launcher/ll-js.js bot.js
TELEGRAM_BOT_TOKEN=... node src/launcher/ll-js.js my-bot.mjs --mode polling
```

For normal library use, create and start your own runtime explicitly as described in [`API.md`](API.md).

## Routes, replies, and match semantics

The shortest JavaScript spelling is `bot.route(pattern, ...values)`. A slash route maps to an exact command payload; unlike `command()`, which retains command-handler behavior for compatibility, `route('/start', ...)` does not match `/start extra`. `text` catches ordinary non-command message text, an ordinary string pattern matches exact text, and Telegram event names can be registered directly. Text routes do not match callback-query data or slash commands.

```js
bot.route('/start', 'Welcome');
bot.route('/help', 'Help', 'HTML', 'mute');
bot.route('text', 'You wrote: {text}');
bot.route('ping', 'pong');
bot.route('/location', 16.8409, 96.1735); // latitude, then longitude
bot.route('/photo', 'A photo', './assets/photo.jpg'); // caption first, media second
bot.route('/send', 'Choose', ['Yes:yes', 'No:no']);
```

Quoted reply routes accept `HTML`, `MARKDOWN`, `MARKDOWNV2`, `mute`/`silent`/`quiet`, `unmute`/`notify`, and `pin` in any order. Option objects are also accepted. Pinning sends the message before pinning its returned message ID; mute also suppresses the pin notification. `/send` supports a one-row keyboard shorthand: each `Label:callback` string becomes a button. Quote labels or callback values containing spaces or commas.

The canonical built-in method-free routes include `/send`, `/photo`, `/document`, `/location`, `/edit`, `/poll`, `/album`, `/reply`, `/forward`, `/copy`, `/updates`, `/webhook`, `/off`, `/ban`, and `/count`. Photo, document, audio, video, animation, and voice routes take either just media or `(caption, media)`; media-first/caption-second is rejected. `/edit` accepts updated text plus a chat ID and message ID (the larger positive numeric ID is inferred as the chat ID), or an inline message ID by itself. `/reply`, `/forward`, and `/copy` use the triggering message context. The album helper accepts 2–10 typed media entries, for example `['photo:https://example.com/a.jpg', 'video:BAACAg...']`; photos and videos can mix, while audio and document albums must each contain a single media type.

Every generated Telegram API method can be addressed by its canonical method-free route when the Telegram schema is available. The launcher fetches that schema at startup. Positional values use a route-specific profile where one exists; otherwise required parameters are assigned first and remaining parameters follow schema order. `chat_id` is supplied from the current message context where appropriate. Bare strings, numbers, booleans, arrays, and objects are values; use object-valued API parameters as positional JSON. In raw shortest-syntax arrays, bare entries may be separated by commas or whitespace; quote entries containing spaces or commas. Pipes inside quoted values are literal text, while an unquoted top-level `|` starts an ordered media sequence. An object whose keys are declared Telegram parameter names can be used as an options object. Do not wrap an API route in a redundant `action(method, params)` call; use `action()` for generic callbacks and routes without a canonical short action.

```js
bot.route('/poll', 'Tea?', ['Yes', 'No']);
bot.route('/album', ['photo:https://example.com/a.jpg', 'video:BAACAg...']);
bot.route('/edit', 'Updated', 'inline-message-id');
bot.route('/reply', 'A reply to the triggering message');
bot.route('/forward');
bot.route('/copy');
```

Event response forms use native calls tailored to Telegram's event APIs:

```js
bot.route('callback_query', 'Received', 'alert');
bot.route('inline_query', []); // 0–50 results are accepted
bot.route('callback_query:approve', 'Approved', 'alert'); // exact data filter
bot.route('inline_query:find', []); // exact query filter
bot.route('callback_query:approve', ctx => ctx.api.answerCallbackQuery({
  callback_query_id: ctx.value.id,
  text: 'Approved',
}));
```

All canonical update event names are supported by `onEvent(name, handler)` and `route(name, handler)`: `message`, `edited_message`, `channel_post`, `edited_channel_post`, `business_message`, `edited_business_message`, `callback_query`, `inline_query`, `chosen_inline_result`, `shipping_query`, `pre_checkout_query`, `my_chat_member`, `chat_member`, `chat_join_request`, `poll`, `poll_answer`, `message_reaction`, `message_reaction_count`, `chat_boost`, `removed_chat_boost`, `business_connection`, `purchased_paid_media`, `deleted_business_messages`, `guest_message`, `widget_query`, `shared_widget_query`, `managed_bot`, `subscription`, and `stopped_message_generation`. Event payload filters use `event:payload`; the suffix is compared with extracted scalar `data`, `query`, `id`, `user_id`, `chat_id`, or `invoice_payload`. Matching is exact—there is no regular-expression, glob, or compound-predicate DSL. JavaScript `text(pattern, handler)` separately supports regex and predicate matchers.

## Placeholders, media, sequences, and files

Route values (including nested arrays/objects and callback-query response text) can use update-context placeholders such as `{text}`, `{chat_id}`, `{callback_query_id}`, `{inline_query_id}`, `{shipping_query_id}`, `{pre_checkout_query_id}`, `{event_id}`, `{update_id}`, `{user_id}`, `{message_id}`, `{data}`, `{query}`, `{invoice_payload}`, and event-specific IDs such as `{poll_id}`. A missing field is an error; interpolation is one pass and is limited to extracted scalar fields. For arbitrary/nested Telegram update access, use `ctx.update` or `ctx.value` in JavaScript.

Use `mediaGroup([...])` for album construction and `sequence(ctx.api, action(...), ...)` for standalone ordered API calls that stop at the first error. Route declarations also support the compact equivalent of a canonical `|` sequence: `runtime.route('/welcome', 'Welcome', action('sendPhoto', { photo: 'https://example.com/a.jpg' }))` sends the first string, then executes later action objects or functions in order. The host-language `sequence()` API remains available; `keyboard()`, `pollOptions()`, `modifiers()`, `action()`, `send()`, `positional()`, and parameter helpers are exported by the package. `ctx.reply()`, `ctx.forward()`, and `ctx.copy()` are available in event/route callbacks when the triggering update has the required message context.

Local media values are multipart uploads when they resolve to files under the configured `fileRoot` (default: current working directory). Configure `fileRoot` and `maxUploadBytes` in the runtime config or `TelegramClient`; the default cap is 16 MiB. Absolute paths outside the root, traversal, symlink escapes, non-regular files, and oversized uploads are rejected. URLs and Telegram file IDs pass through unchanged. Keep the upload root narrow and do not place secrets in it.

## Port boundaries and remaining differences

Implemented shortest syntax includes exact commands/text routes; canonical schema-derived API routes with ordered positional arguments; compact keyboard and modifier forms; callback/inline responses; event filters; multiline quoted strings and escapes; nested JSON/arrays; placeholders; typed albums; and ordered `|` sequences. `@language` blocks are intentionally absent; JavaScript handlers belong in module entrypoints exporting `register(runtime, telegram)`. The JS schema validator checks known methods, parameter names, required fields, and a bounded set of primitive/array types; this is not exhaustive Telegram semantic or cross-field validation. Required fields must be own properties because inherited JavaScript properties are not serialized in API JSON. Application packages use ordinary Node package manifests and ESM imports; arbitrary dependency auto-install is intentionally unsupported. Lua policy hooks and daemon deployment options remain separate concerns. Generated API method routes depend on the fetched Telegram schema; without it, only the built-in shortcut aliases are available. This is a verified subset, not full platform parity. See [API and lifecycle](API.md), [security and deployment](SECURITY.md), and `examples/shortest-syntax.js`.
