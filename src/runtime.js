import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, open, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createTlsServer, watchTlsFiles } from './tls.js';
import { DurableQueue } from './spool.js';
import { assertCoordinationBackend } from './coordination.js';
import { Metrics } from './metrics.js';
import { loadConfig } from './config.js';
import { PolicyManager } from './policy.js';
import { IntervalScheduler } from './scheduler.js';
import { keyboard, mediaGroup, pollOptions, modifiers, sequence, editTextParams, shortRouteAction, apiRouteAliases, canonicalAlias, compactOptions } from './shortcuts.js';

const UPDATE_EVENTS = new Set([
  'message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_connection',
  'business_message', 'edited_business_message', 'deleted_business_messages', 'message_reaction',
  'message_reaction_count', 'inline_query', 'chosen_inline_result', 'callback_query', 'shipping_query',
  'pre_checkout_query', 'purchased_paid_media', 'poll', 'poll_answer', 'my_chat_member',
  'chat_member', 'chat_join_request', 'chat_boost', 'removed_chat_boost',
  'guest_message', 'widget_query', 'shared_widget_query', 'managed_bot', 'subscription', 'stopped_message_generation'
]);

function eventKey(update) {
  return Object.keys(update || {}).find(key => UPDATE_EVENTS.has(key));
}

function commandName(text) {
  const match = typeof text === 'string' && text.match(/^\/([A-Za-z0-9_-]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/);
  return match?.[1]?.toLowerCase() || null;
}

function exactCommandMatch(text, command) {
  const match = typeof text === 'string' && text.match(/^\/([A-Za-z0-9_-]+)(?:@[A-Za-z0-9_]+)?$/);
  return Boolean(match && match[1].toLowerCase() === command.toLowerCase());
}

function secretsMatch(provided, expected) {
  // Fixed-width digests avoid a length-dependent timingSafeEqual call.
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function routeScalars(update, event, value) {
  const fields = {};
  const put = (name, item) => {
    if (typeof item === 'string' || typeof item === 'number') fields[name] = String(item);
  };
  put('update_id', update.update_id);
  put('text', update.message?.text ?? update.edited_message?.text ?? update.channel_post?.text ?? update.edited_channel_post?.text ?? value?.text);
  put('data', value?.data); put('query', value?.query); put('invoice_payload', value?.invoice_payload);
  put('id', value?.id);
  if (fields.id !== undefined) { fields.event_id = fields.id; fields[`${event}_id`] = fields.id; }
  put('user_id', value?.user_id ?? value?.from?.id ?? value?.user?.id);
  put('chat_id', value?.chat_id ?? value?.chat?.id ?? value?.message?.chat?.id);
  put('message_id', value?.message_id ?? value?.message?.message_id);
  if (event === 'callback_query' || event === 'inline_query' || event === 'shipping_query' || event === 'pre_checkout_query') put(`${event}_id`, value?.id);
  return fields;
}

function eventPayloadMatches(update, event, value, pattern) {
  const filter = pattern.includes(':') ? pattern.slice(pattern.indexOf(':') + 1) : null;
  if (filter === null) return true;
  const fields = routeScalars(update, event, value);
  return [fields.data, fields.query, fields.id, fields.user_id, fields.chat_id, fields.invoice_payload].includes(filter);
}

function interpolate(text, update, value, event) {
  const fields = routeScalars(update, event, value);
  return String(text).replace(/\{([a-z_][a-z0-9_.]*)\}/gi, (_, name) => {
    const key = name.toLowerCase();
    const candidate = key.startsWith('update.')
      ? key.slice(7).split('.').reduce((current, part) => current?.[part], update)
      : fields[key];
    if (candidate === undefined || candidate === null) throw new Error(`Unavailable route placeholder: {${name}}`);
    return String(candidate);
  });
}

function interpolateValue(value, update, current, event) {
  if (typeof value === 'string') return interpolate(value, update, current, event);
  if (Array.isArray(value)) return value.map(item => interpolateValue(item, update, current, event));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateValue(item, update, current, event)]));
  return value;
}

const SEQUENCE_CHAT_METHODS = new Set([
  'sendMessage', 'sendPhoto', 'sendVideo', 'sendAudio', 'sendDocument', 'sendAnimation',
  'sendVoice', 'sendVideoNote', 'sendPaidMedia', 'editMessageText', 'editMessageCaption',
  'editMessageMedia', 'editMessageReplyMarkup',
]);
function inferSequenceContext(method, params, ctx) {
  const messageId = ctx.message?.message_id;
  const inlineEdit = method.startsWith('editMessage') && params.inline_message_id !== undefined;
  if (SEQUENCE_CHAT_METHODS.has(method) && !inlineEdit && params.chat_id === undefined && ctx.chat?.id !== undefined) params.chat_id = ctx.chat.id;
  if (method === 'sendMessage' && params.reply_parameters === undefined && messageId !== undefined) params.reply_parameters = { message_id: messageId };
  if (method.startsWith('editMessage') && params.inline_message_id === undefined && params.message_id === undefined && messageId !== undefined) params.message_id = messageId;
  return params;
}

function makeContext(update, runtime, key, value) {
  const message = update.message || update.edited_message || update.channel_post || update.edited_channel_post || value;
  const chat = message?.chat || value?.chat || null;
  const context = {
    update,
    event: key,
    value,
    message,
    chat,
    from: message?.from || value?.from || null,
    text: message?.text ?? value?.text ?? '',
    runtime,
    api: runtime.telegram,
    reply: (text, extra = {}) => runtime.reply(context, text, extra),
    send_message: (text, extra = {}) => runtime.reply(context, text, extra),
    sendMessage: (text, extra = {}) => runtime.reply(context, text, extra),
    forward: () => runtime.forward(context),
    copy: () => runtime.copy(context),
    send: (text, extra = {}) => runtime.reply(context, text, extra),
    sendPhoto: (photo, caption = '', extra = {}) => runtime.method('sendPhoto', { chat_id: chat?.id, photo, ...(caption ? { caption } : {}), ...extra }),
    sendDocument: (document, caption = '', extra = {}) => runtime.method('sendDocument', { chat_id: chat?.id, document, ...(caption ? { caption } : {}), ...extra }),
    sendLocation: (latitude, longitude, extra = {}) => runtime.method('sendLocation', { chat_id: chat?.id, latitude, longitude, ...extra }),
    sendPoll: (question, options, extra = {}) => runtime.method('sendPoll', { chat_id: chat?.id, question, options: pollOptions(options), ...extra }),
    keyboard,
    mediaGroup,
    sequence: (...steps) => sequence(runtime.telegram, ...steps),
    editMessageText: (text, firstId, secondId, extra = {}) => {
      // In the common numeric form Telegram chat IDs are larger than message IDs; callers can pass an options object to avoid inference.
      let chatId = firstId, messageId = secondId;
      if (typeof firstId === 'number' && typeof secondId === 'number' && Math.abs(firstId) < Math.abs(secondId)) [chatId, messageId] = [secondId, firstId];
      return runtime.method('editMessageText', editTextParams(text, chatId, messageId, extra));
    },
    modifiers
  };
  return context;
}

export class BotRuntime {
  constructor(options = {}) {
    const { coordinationBackend, coordinationLease = {}, ...configOptions } = options;
    this.config = loadConfig(configOptions); this.telegram = this.config.telegram || configOptions.telegram || null;
    this.coordinationBackend = coordinationBackend ? assertCoordinationBackend(coordinationBackend) : null;
    if (coordinationLease === null || typeof coordinationLease !== 'object' || Array.isArray(coordinationLease)) throw new TypeError('coordinationLease must be an object');
    if (!this.coordinationBackend && Object.keys(coordinationLease).length) throw new TypeError('coordinationLease requires a coordinationBackend');
    this.pollingLease = {
      key: coordinationLease.key ?? 'telegram-poller',
      owner: coordinationLease.ownerId ?? randomUUID(),
      ttlMs: coordinationLease.ttlMs ?? 30000,
      retryMs: coordinationLease.retryMs ?? 1000,
    };
    if (typeof this.pollingLease.key !== 'string' || !this.pollingLease.key || typeof this.pollingLease.owner !== 'string' || !this.pollingLease.owner
      || !Number.isSafeInteger(this.pollingLease.ttlMs) || this.pollingLease.ttlMs <= 0
      || !Number.isSafeInteger(this.pollingLease.retryMs) || this.pollingLease.retryMs <= 0) {
      throw new TypeError('coordinationLease requires a non-empty key/ownerId and positive integer ttlMs/retryMs');
    }
    this.policy = new PolicyManager(this.config.policy, { rateLimit: this.config.rateLimit });
    this.metrics = new Metrics(); this.handlers = []; this.hooks = {}; this.middlewares = []; this.rateBuckets = new Map(); this.routes = { commands: [], texts: [], events: new Map() };
    this.server = null; this.stopTlsReload = null; this.ready = false; this.pollReady = false; this.stopping = false; this.offset = 0; this.pollTask = null; this.webhookIds = new Map();
    this.scheduler = new IntervalScheduler(); this.schedulerStarted = false;
    this.queue = new DurableQueue({ ...this.config, metrics: this.metrics, handler: u => this.#handle(u) });
  }
  onUpdate(fn) { this.handlers.push(fn); return this; }
  schedule(task) {
    if (this.schedulerStarted || this.stopping) throw new Error('scheduled tasks must be registered before runtime start');
    this.scheduler.add(task);
    return this;
  }
  use(fn) { if (typeof fn !== 'function') throw new TypeError('use(middleware) requires a function'); this.middlewares.push(fn); return this; }
  middleware(fn) { return this.use(fn); }
  feature(name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new TypeError('feature(name) requires a non-empty feature name');
    return async (_ctx, next) => {
      if (this.config.features?.[name] !== true) {
        this.metrics.inc('lljs_feature_gated_total');
        return undefined;
      }
      return next();
    };
  }
  /** Register a concise route or a canonical method-free API short route. */
  route(pattern, ...actions) {
    if (typeof pattern !== 'string') throw new TypeError('route(pattern, action) requires a string pattern');
    const action = actions[0];
    const sequenceSteps = Array.isArray(action) ? action : actions;
    const isSequence = sequenceSteps.length > 1 && typeof sequenceSteps[0] === 'string'
      && sequenceSteps.slice(1).every(step => typeof step === 'function' || (step && typeof step === 'object' && typeof (step.method || step.api) === 'string'));
    if (isSequence) {
      const steps = sequenceSteps.map((step, index) => index === 0
        ? { kind: 'reply', text: step }
        : typeof step === 'function'
          ? { kind: 'handler', run: step }
          : { kind: 'api', method: step.method || step.api, params: step.params || {} });
      const handler = async ctx => {
        const results = [];
        for (const step of steps) {
          if (step.kind === 'reply') results.push(await ctx.reply(interpolate(step.text, ctx.update, ctx.value, ctx.event)));
          else if (step.kind === 'handler') results.push(await step.run(ctx, this));
          else {
            const params = interpolateValue(structuredClone(step.params), ctx.update, ctx.value, ctx.event);
            inferSequenceContext(step.method, params, ctx);
            results.push(await this.method(step.method, params));
          }
        }
        return results;
      };
      if (pattern === 'text') return this.text(handler);
      if (pattern.startsWith('/') || pattern.startsWith('command:')) {
        const command = pattern.replace(/^command:/, '').replace(/^\//, '');
        return this.command(command, (ctx, runtime) => exactCommandMatch(ctx.text, command) ? handler(ctx, runtime) : undefined);
      }
      if (UPDATE_EVENTS.has(pattern.split(':', 1)[0])) return this.onEvent(pattern.split(':', 1)[0], async (ctx, runtime) => {
        const filter = pattern.includes(':') ? pattern.slice(pattern.indexOf(':') + 1) : null;
        const fields = routeScalars(ctx.update, ctx.event, ctx.value);
        if (filter === null || [fields.data, fields.query, fields.id, fields.user_id, fields.chat_id, fields.invoice_payload].includes(filter)) return handler(ctx, runtime);
      });
      return this.text(pattern, handler);
    }
    if (pattern.startsWith('/')) {
      const routeName = pattern.slice(1);
      const method = apiRouteAliases(this.telegram?.schema).get(routeName);
      if (method && actions.length === 1 && action && typeof action === 'object') {
        const wrappedMethod = action.method || action.api;
        const normalized = typeof wrappedMethod === 'string' ? canonicalAlias(wrappedMethod).replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()) : null;
        if (normalized === method) throw new TypeError(`/${routeName} is the canonical method-free route for ${method}; pass positional values, not action(method, params)`);
      }
      const shortAction = method ? shortRouteAction(routeName, actions, this.telegram?.schema) : null;
      if (shortAction) {
        const handler = async ctx => {
          const params = interpolateValue(structuredClone(shortAction.params), ctx.update, ctx.value, ctx.event);
          return this.method(shortAction.method, params);
        };
        return this.command(routeName, (ctx, runtime) => exactCommandMatch(ctx.text, routeName) ? handler(ctx, runtime) : undefined);
      }
      if (actions.length > 1) {
        if (typeof action !== 'string') throw new TypeError(`route(${pattern}, ...) is not a known canonical short route`);
        compactOptions('sendMessage', actions.slice(1), true);
      }
    }
    if (pattern.startsWith('callback_query') && typeof action === 'string') {
      if (actions.length > 2 || (actions.length === 2 && !['alert'].includes(String(actions[1]).toLowerCase()))) throw new TypeError('callback_query reply syntax is text optionally followed by alert');
      const params = { callback_query_id: '{event_id}', text: action };
      if (actions.length === 2) params.show_alert = true;
      if (pattern.split(':')[0] !== 'callback_query') throw new TypeError('callback_query response route must use callback_query or callback_query:payload');
      return this.onEvent('callback_query', async ctx => {
        if (!eventPayloadMatches(ctx.update, ctx.event, ctx.value, pattern)) return;
        return this.method('answerCallbackQuery', interpolateValue(params, ctx.update, ctx.value, ctx.event));
      });
    }
    if (pattern.startsWith('inline_query') && Array.isArray(action)) {
      if (actions.length !== 1) throw new TypeError('inline_query reply syntax accepts one results array');
      if (pattern.split(':')[0] !== 'inline_query') throw new TypeError('inline_query response route must use inline_query or inline_query:payload');
      return this.onEvent('inline_query', async ctx => {
        if (!eventPayloadMatches(ctx.update, ctx.event, ctx.value, pattern)) return;
        return this.method('answerInlineQuery', {
          inline_query_id: interpolate('{event_id}', ctx.update, ctx.value, ctx.event),
          results: interpolateValue(action, ctx.update, ctx.value, ctx.event),
        });
      });
    }
    if (typeof action !== 'function' && typeof action !== 'string' && (!action || typeof action !== 'object')) throw new TypeError('route(pattern, action) requires text, an action object, or a handler');
    const handler = typeof action === 'function' ? action : async ctx => {
      if (typeof action === 'string') {
        const text = interpolate(action, ctx.update, ctx.value, ctx.event);
        if (actions.length > 1) {
          const options = compactOptions('sendMessage', actions.slice(1), true);
          const messageId = ctx.message?.message_id;
          return this.method('sendMessage', { chat_id: ctx.chat?.id, text, ...(messageId !== undefined ? { reply_parameters: { message_id: messageId } } : {}), ...options });
        }
        return ctx.reply(text);
      }
      const method = action.method || action.api;
      if (method) {
        const params = interpolateValue(structuredClone(action.params || {}), ctx.update, ctx.value, ctx.event);
        if (!this.telegram?.call) throw new Error('A Telegram client is required for API route actions');
        return this.method(method, params);
      }
      if (action.send !== undefined) return ctx.reply(interpolate(action.send, ctx.update, ctx.value, ctx.event), action.options || {});
      throw new TypeError('route action object must contain method/api or send');
    };
    if (pattern === 'text') return this.text(handler);
    if (pattern.startsWith('/') || pattern.startsWith('command:')) {
      const command = pattern.replace(/^command:/, '').replace(/^\//, '');
      return this.command(command, (ctx, runtime) => exactCommandMatch(ctx.text, command) ? handler(ctx, runtime) : undefined);
    }
    if (UPDATE_EVENTS.has(pattern.split(':', 1)[0])) return this.onEvent(pattern.split(':', 1)[0], async (ctx, runtime) => { const filter = pattern.includes(':') ? pattern.slice(pattern.indexOf(':') + 1) : null; const fields = routeScalars(ctx.update, ctx.event, ctx.value); if (filter === null || [fields.data, fields.query, fields.id, fields.user_id, fields.chat_id, fields.invoice_payload].includes(filter)) return handler(ctx, runtime); });
    return this.text(pattern, handler);
  }
  on(event, fn) { (this.hooks[event] ??= []).push(fn); return this; }
  async handleUpdate(update) {
    const admission = await this.#admitUpdate(update, 'direct');
    if (!admission.allow) return undefined;
    return this.#handle(admission.update);
  }
  command(name, fn) { if (typeof name !== 'string' || typeof fn !== 'function') throw new TypeError('command(name, handler) requires a name and function'); this.routes.commands.push({ name: name.replace(/^\//, '').toLowerCase(), fn }); return this; }
  onCommand(name, fn) { return this.command(name, fn); }
  on_command(name, fn) { return this.command(name, fn); }
  text(pattern, fn) { if (typeof pattern === 'function' && typeof fn !== 'function') { fn = pattern; pattern = null; } if (typeof fn !== 'function') throw new TypeError('text(pattern, handler) requires a function'); this.routes.texts.push({ pattern, fn }); return this; }
  onText(pattern, fn) { return this.text(pattern, fn); }
  on_text(pattern, fn) { return this.text(pattern, fn); }
  onEvent(name, fn) { if (!UPDATE_EVENTS.has(name) || typeof fn !== 'function') throw new TypeError('onEvent(name, handler) requires a supported update event and function'); (this.routes.events.get(name) ?? this.routes.events.set(name, []).get(name)).push(fn); return this; }
  event(name, fn) { return this.onEvent(name, fn); }
  on_event(name, fn) { return this.onEvent(name, fn); }
  callback_query(fn) { return this.onEvent('callback_query', fn); }
  inline_query(fn) { return this.onEvent('inline_query', fn); }
  onCallbackQuery(fn) { return this.callback_query(fn); }
  onInlineQuery(fn) { return this.inline_query(fn); }
  async send(context, text, extra = {}) { return this.reply(context, text, extra); }
  async method(method, params) {
    if (!this.telegram?.call) throw new Error('A Telegram client is required for Telegram methods');
    const { pin, ...apiParams } = params;
    const result = await this.telegram.call(method, apiParams);
    if (pin) {
      const messageId = result?.message_id;
      const chatId = apiParams.chat_id ?? result?.chat?.id;
      if (messageId === undefined || chatId === undefined) throw new Error('pin modifier requires a sent message with chat and message IDs');
      await this.telegram.call('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: apiParams.disable_notification });
    }
    return result;
  }
  async forward(context) { const msg = context?.message; if (!msg?.chat?.id || !msg?.message_id) throw new Error('forward() requires a message with chat and message IDs'); return this.telegram.call('forwardMessage', { chat_id: msg.chat.id, from_chat_id: msg.chat.id, message_id: msg.message_id }); }
  async copy(context) { const msg = context?.message; if (!msg?.chat?.id || !msg?.message_id) throw new Error('copy() requires a message with chat and message IDs'); return this.telegram.call('copyMessage', { chat_id: msg.chat.id, from_chat_id: msg.chat.id, message_id: msg.message_id }); }
  async reply(context, text, extra = {}) {
    if (!this.telegram?.call) throw new Error('A Telegram client is required for reply()');
    const chatId = context?.chat?.id ?? context?.message?.chat?.id ?? context?.update?.message?.chat?.id;
    if (chatId === undefined || chatId === null) throw new Error('reply() requires an update with chat.id');
    const messageId = context?.message?.message_id;
    return this.method('sendMessage', { chat_id: chatId, text, ...(messageId !== undefined && extra.reply_parameters === undefined ? { reply_parameters: { message_id: messageId } } : {}), ...extra });
  }
  handleRequest(req, res) { return this.#http(req, res); }
  async #invokeRoute(ctx, handler) {
    const rate = this.config.rateLimit;
    if (rate && rate.limit > 0) {
      const key = String(typeof rate.key === 'function' ? rate.key(ctx) : (ctx.from?.id ?? ctx.chat?.id ?? 'global'));
      const now = Date.now();
      let bucket = this.rateBuckets.get(key);
      if (!bucket || now - bucket.startedAt >= rate.windowMs) bucket = { startedAt: now, count: 0 };
      if (bucket.count >= rate.limit) { this.rateBuckets.set(key, bucket); this.metrics.inc('lljs_rate_limited_total'); return undefined; }
      bucket.count++;
      this.rateBuckets.set(key, bucket);
    }
    const dispatch = async index => index === this.middlewares.length
      ? handler(ctx, this)
      : this.middlewares[index](ctx, () => dispatch(index + 1), this);
    return dispatch(0);
  }
  async #admitUpdate(update, source) {
    if (!this.config.policy || !Object.keys(this.config.policy).length) return { allow: true, update, stage: 'admitted', error: null };
    const decision = await this.policy.decide(update, { source });
    if (!decision.allow) {
      this.metrics.inc(decision.error ? 'lljs_policy_errors_total' : 'lljs_policy_rejected_total');
      return decision;
    }
    try {
      const encoded = JSON.stringify(decision.update);
      if (encoded === undefined || Buffer.byteLength(encoded) > 1024 * 1024) throw new Error('policy update is not JSON serializable or exceeds 1 MiB');
    } catch (error) {
      this.metrics.inc('lljs_policy_errors_total');
      return { allow: false, update: null, stage: 'transform', error };
    }
    return decision;
  }
  async #handle(update) {
    for (const fn of this.hooks.beforeUpdate || []) {
      const transformed = await fn(update);
      if (transformed === null) return;
      if (transformed !== undefined) {
        if (!transformed || typeof transformed !== 'object' || Array.isArray(transformed)) throw new TypeError('beforeUpdate must return an update object, null to reject, or undefined');
        update = transformed;
      }
    }
    const updateEvent = eventKey(update); const updateValue = updateEvent ? update[updateEvent] : null;
    const updateContext = makeContext(update, this, updateEvent || 'update', updateValue);
    for (const fn of this.handlers) await this.#invokeRoute(updateContext, async () => fn(update, this, updateContext));
    const key = eventKey(update); const value = key ? update[key] : null;
    if (key) for (const fn of this.routes.events.get(key) || []) await this.#invokeRoute(makeContext(update, this, key, value), fn);
    const routeMessage = update.message || update.edited_message || update.channel_post || update.edited_channel_post;
    const text = routeMessage?.text || '';
    const command = commandName(text);
    if (command) for (const route of this.routes.commands) if (route.name === command) await this.#invokeRoute(makeContext(update, this, 'message', routeMessage), route.fn);
    for (const route of this.routes.texts) {
      if (route.pattern instanceof RegExp) route.pattern.lastIndex = 0;
      const matches = route.pattern === null ? Boolean(routeMessage?.text) && !command : (route.pattern instanceof RegExp ? route.pattern.test(text) : typeof route.pattern === 'function' ? route.pattern(text, update) : text === route.pattern);
      if (matches) await this.#invokeRoute(makeContext(update, this, 'message', routeMessage), route.fn);
    }
    this.metrics.inc('lljs_handler_invocations_total');
  }
  async start() {
    if (this.ready) return this;
    this.stopping = false;
    await this.queue.restore();
    this.offset = await durableOffset(this.config.pollingOffsetPath);
    await this.queue.start();
    try {
      this.server = this.config.tlsCert || this.config.tlsKey
        ? createTlsServer(this, { cert: this.config.tlsCert, key: this.config.tlsKey, ca: this.config.tlsCa })
        : createServer((req, res) => this.#http(req, res));
      if (this.config.tlsAutoReload) this.stopTlsReload = await watchTlsFiles(this.server, {
        cert: this.config.tlsCert, key: this.config.tlsKey, ca: this.config.tlsCa,
        intervalMs: this.config.tlsReloadIntervalMs,
        onError: () => this.metrics.inc('lljs_tls_reload_errors_total'),
      });
      this.server.headersTimeout = 5_000;
      this.server.requestTimeout = 15_000;
      this.server.timeout = 15_000;
      this.server.keepAliveTimeout = 60_000;
      this.server.maxHeadersCount = 100;
      await new Promise((resolve, reject) => {
        const onError = error => { this.server.off('listening', onListening); reject(error); };
        const onListening = () => { this.server.off('error', onError); resolve(); };
        this.server.once('error', onError);
        this.server.once('listening', onListening);
        this.server.listen(this.config.port, this.config.host);
      });
    } catch (error) {
      this.stopTlsReload?.(); this.stopTlsReload = null;
      this.server = null;
      this.ready = false;
      await this.queue.stop();
      throw error;
    }
    this.ready = true;
    this.pollReady = this.config.mode !== 'polling';
    if (this.config.mode === 'polling') this.pollTask = this.#pollLoop();
    this.scheduler.start();
    this.schedulerStarted = true;
    this.#hooks('ready');
    return this;
  }
  async #pollLoop() {
    if (!this.coordinationBackend) return this.#pollOwned(() => true);
    const { key, owner, ttlMs, retryMs } = this.pollingLease;
    while (!this.stopping) {
      let lease;
      try {
        lease = await this.coordinationBackend.acquireLease({ key, owner, ttlMs });
      } catch {
        this.metrics.inc('lljs_poller_lease_errors_total');
        if (!this.stopping) await new Promise(resolve => setTimeout(resolve, retryMs));
        continue;
      }
      if (!lease) {
        this.pollReady = false;
        this.metrics.inc('lljs_poller_lease_waits_total');
        if (!this.stopping) await new Promise(resolve => setTimeout(resolve, retryMs));
        continue;
      }
      if (!Number.isSafeInteger(lease.fencingToken) || lease.fencingToken < 1) {
        this.metrics.inc('lljs_poller_lease_errors_total');
        if (!this.stopping) await new Promise(resolve => setTimeout(resolve, retryMs));
        continue;
      }
      let owned = true;
      let renewalTimer;
      let wakeRenewal;
      const renewalTask = (async () => {
        const interval = Math.max(10, Math.floor(ttlMs / 3));
        while (owned && !this.stopping) {
          await new Promise(resolve => {
            wakeRenewal = resolve;
            renewalTimer = setTimeout(resolve, interval);
          });
          renewalTimer = undefined;
          wakeRenewal = undefined;
          if (!owned || this.stopping) break;
          try {
            const renewed = await this.coordinationBackend.renewLease({ key, owner, fencingToken: lease.fencingToken, ttlMs });
            if (!renewed) {
              owned = false;
              this.pollReady = false;
              this.metrics.inc('lljs_poller_lease_lost_total');
            }
          } catch {
            owned = false;
            this.pollReady = false;
            this.metrics.inc('lljs_poller_lease_errors_total');
          }
        }
      })();
      try {
        await this.#pollOwned(() => owned);
      } finally {
        owned = false;
        clearTimeout(renewalTimer);
        wakeRenewal?.();
        await renewalTask;
        try {
          await this.coordinationBackend.releaseLease({ key, owner, fencingToken: lease.fencingToken });
        } catch {
          this.metrics.inc('lljs_poller_lease_errors_total');
        }
      }
    }
  }
  async #pollOwned(isOwner) {
    let backoffMs = 1000;
    let webhookCleared = false;
    const maxBackoffMs = 30000;
    while (!this.stopping && isOwner()) {
      try {
        if (!webhookCleared) {
          await this.config.telegram?.call('deleteWebhook', { drop_pending_updates: false });
          webhookCleared = true;
        }
        if (this.stopping || !isOwner()) break;
        const result = await this.config.telegram?.call('getUpdates', { offset: this.offset, limit: this.config.pollingLimit, timeout: this.config.pollingTimeoutSeconds });
        if (!Array.isArray(result)) throw new Error('Telegram getUpdates did not return an update array');
        if (this.stopping || !isOwner()) break;
        this.pollReady = true;
        for (const update of result || []) {
          if (this.stopping || !isOwner()) break;
          const admission = await this.#admitUpdate(update, 'polling');
          if (this.stopping || !isOwner()) break;
          if (!admission.allow) {
            this.offset = update.update_id + 1;
            if (this.config.spoolPath) await saveOffset(this.config.pollingOffsetPath, this.offset);
            continue;
          }
          if (await this.queue.enqueue(admission.update)) {
            this.offset = admission.update.update_id + 1;
            // A memory-only queue cannot recover admitted updates after a crash.
            // Keep its offset in-process, but persist only after durable admission.
            if (this.config.spoolPath) await saveOffset(this.config.pollingOffsetPath, this.offset);
          } else break;
        }
        backoffMs = 1000;
      } catch {
        this.pollReady = false;
        this.metrics.inc('lljs_poll_errors_total');
        if (!this.stopping && isOwner()) {
          await new Promise(r => setTimeout(r, backoffMs));
          backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
        }
      }
    }
  }
  async #http(req, res) { if (req.method === 'GET' && req.url === this.config.healthPath) return this.#json(res, 200, { status: 'ok' }); const isReady = this.ready && !this.stopping && this.queue.running && (this.config.mode !== 'polling' || this.pollReady); if (req.method === 'GET' && req.url === this.config.readyPath) return this.#json(res, isReady ? 200 : 503, { ready: isReady }); if (req.method === 'GET' && req.url === this.config.metricsPath) { res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }); return res.end(this.metrics.toPrometheus() + `lljs_queue_depth ${this.queue.depth}\nlljs_queue_inflight ${this.queue.inflight.size}\n`); } if (req.method === 'POST' && req.url === this.config.webhookPath) { if (this.config.mode === 'polling') { res.writeHead(404); return res.end('not found'); } return this.#webhook(req, res); } res.writeHead(404); res.end('not found'); }
  async #webhook(req, res) { if (this.stopping) return this.#json(res, 503, { error: 'shutting down' }); if (!this.config.webhookSecret) { this.metrics.inc('lljs_webhook_rejected_total'); return this.#json(res, 500, { error: 'webhook secret is not configured' }); } if (!secretsMatch(req.headers['x-telegram-bot-api-secret-token'] || '', this.config.webhookSecret)) { this.metrics.inc('lljs_webhook_rejected_total'); return this.#json(res, 403, { error: 'forbidden' }); } const chunks = []; let size = 0; for await (const chunk of req) { size += chunk.length; if (size > this.config.maxWebhookBytes) { this.metrics.inc('lljs_webhook_rejected_total'); res.writeHead(413); return res.end('payload too large'); } chunks.push(chunk); } try { const update = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); if (!update || typeof update !== 'object' || Array.isArray(update) || !Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('webhook update must contain a non-negative integer update_id'); const now = Date.now(); for (const [key, acceptedAt] of this.webhookIds) if (now - acceptedAt > this.config.webhookDedupWindowMs) this.webhookIds.delete(key); const id = String(update.update_id); if (this.webhookIds.has(id)) return this.#json(res, 202, { accepted: true, duplicate: true }); const admission = await this.#admitUpdate(update, 'webhook'); if (!admission.allow) { const status = admission.error ? 500 : admission.stage === 'rate' ? 429 : 403; return this.#json(res, status, { accepted: false, stage: admission.stage }); } const accepted = await this.queue.enqueue(admission.update); if (accepted) { this.webhookIds.set(id, now); while (this.webhookIds.size > this.config.webhookDedupMaxEntries) this.webhookIds.delete(this.webhookIds.keys().next().value); } return this.#json(res, accepted ? 202 : 429, { accepted }); } catch { this.metrics.inc('lljs_webhook_invalid_total'); return this.#json(res, 400, { error: 'invalid Telegram update object' }); } }
  #json(res, status, obj) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
  #hooks(name) { for (const fn of this.hooks[name] || []) Promise.resolve(fn(this)).catch(() => {}); }
  async reload(register) {
    const wasRunning = this.ready || this.queue.running;
    if (wasRunning) await this.stop();
    if (typeof register === 'function') {
      const previous = { handlers: this.handlers, hooks: this.hooks, routes: this.routes, middlewares: this.middlewares };
      this.handlers = [];
      this.hooks = {};
      this.routes = { commands: [], texts: [], events: new Map() };
      this.middlewares = [];
      try {
        await register(this);
      } catch (error) {
        this.handlers = previous.handlers;
        this.hooks = previous.hooks;
        this.routes = previous.routes;
        this.middlewares = previous.middlewares;
        if (wasRunning) await this.start();
        throw error;
      }
    }
    if (wasRunning) await this.start();
    return this;
  }
  async stop() { this.stopping = true; this.ready = false; this.pollReady = false; await this.scheduler.stop(); if (this.pollTask) { await this.pollTask; this.pollTask = null; } await this.queue.stop(); if (this.server) await new Promise(r => this.server.close(r)); this.stopTlsReload?.(); this.stopTlsReload = null; this.server = null; await this.queue.compact(); this.#hooks('stopped'); }
}
export async function durableOffset(path) { try { return Number(await readFile(path, 'utf8')) || 0; } catch (e) { if (e.code !== 'ENOENT') throw e; return 0; } }
export async function saveOffset(path, offset) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  const file = await open(temporary, 'w');
  try {
    await file.writeFile(String(offset));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}
