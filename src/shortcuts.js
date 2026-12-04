/** Reusable JavaScript helpers for concise Telegram calls; all inputs become ordinary Bot API parameters. */
export function action(method, params = {}) {
  if (typeof method !== 'string' || !method) throw new TypeError('action(method, params) requires a Telegram method name');
  return Object.freeze({ method: canonicalAlias(method), params });
}
const METHOD_ALIASES = Object.freeze({ poll: 'getUpdates', webhook: 'setWebhook', unwebhook: 'deleteWebhook', send_message: 'sendMessage', kickChatMember: 'banChatMember', getChatMembersCount: 'getChatMemberCount' });
export function canonicalAlias(method) { return METHOD_ALIASES[method] || method; }

const POSITIONAL = Object.freeze({ sendMessage: ['text'], sendPhoto: ['photo', 'caption'], sendDocument: ['document', 'caption'], sendLocation: ['latitude', 'longitude'], sendPoll: ['question', 'options'], editMessageText: ['text', 'chat_id', 'message_id'], answerCallbackQuery: ['callback_query_id', 'text'], answerInlineQuery: ['inline_query_id', 'results'], forwardMessage: ['chat_id', 'from_chat_id', 'message_id'], copyMessage: ['chat_id', 'from_chat_id', 'message_id'], sendMediaGroup: ['media'] });
/** Convert known Telegram positional profiles to ordinary named parameters. */
export function positional(method, ...args) {
  method = canonicalAlias(method);
  const profile = POSITIONAL[method];
  if (!profile) throw new TypeError(`No positional profile for ${method}; pass an explicit parameter object`);
  const params = {};
  let values = args;
  if (['sendPhoto', 'sendDocument'].includes(method)) {
    const looksLikeMedia = value => typeof value === 'string' && /^(?:https?:\/\/|attach:\/\/|\.?\/|[A-Za-z]:[\\/])|\.(?:jpe?g|png|gif|webp|pdf|docx?|xlsx?|zip)$/i.test(value);
    if (args.length > 1 && looksLikeMedia(args[0])) throw new TypeError(`${method} positional form is (caption, media); use only media when there is no caption`);
    values = args.length === 1 ? args : [args[1], args[0], ...args.slice(2)];
  }
  for (let i = 0; i < Math.min(values.length, profile.length); i++) if (values[i] !== undefined) params[profile[i]] = values[i];
  if (values.length > profile.length) throw new TypeError(`Too many positional arguments for ${method}`);
  if (params.options && Array.isArray(params.options)) params.options = pollOptions(params.options);
  if (params.media && Array.isArray(params.media)) params.media = mediaGroup(params.media);
  if (method === 'sendMessage' && params.text === undefined) throw new TypeError('sendMessage positional profile requires text');
  return { method, params };
}

const PREFERRED_ROUTES = Object.freeze({ sendMessage: 'send', sendPhoto: 'photo', sendDocument: 'document', sendLocation: 'location', sendPoll: 'poll', editMessageText: 'edit', sendMediaGroup: 'album', forwardMessage: 'forward', copyMessage: 'copy', getUpdates: 'updates', setWebhook: 'webhook', deleteWebhook: 'off', banChatMember: 'ban', getChatMemberCount: 'count' });
const ACTION_PREFIXES = new Set(['add', 'answer', 'approve', 'ban', 'close', 'convert', 'copy', 'create', 'decline', 'delete', 'edit', 'export', 'forward', 'get', 'gift', 'hide', 'leave', 'log', 'open', 'pin', 'post', 'promote', 'read', 'refund', 'remove', 'reopen', 'replace', 'repost', 'restrict', 'revoke', 'save', 'send', 'set', 'stop', 'transfer', 'unban', 'unhide', 'unpin', 'upgrade', 'upload', 'verify']);
function kebabCase(method) {
  return String(method).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}
function schemaMethods(schema) {
  const methods = schema?.methods;
  if (methods instanceof Map) return [...methods.keys()];
  if (Array.isArray(methods)) return methods.map(item => item?.name).filter(Boolean);
  if (methods && typeof methods === 'object') return Object.values(methods).map(item => item?.name).filter(Boolean);
  return [];
}
/** Build the single canonical method-free route for each method in a known API schema. */
export function apiRouteAliases(schema) {
  const names = new Set([...Object.keys(PREFERRED_ROUTES), ...schemaMethods(schema)]);
  const candidates = [];
  for (const method of names) {
    if (method === 'answerCallbackQuery' || method === 'answerInlineQuery') continue;
    const full = kebabCase(method);
    const preferred = PREFERRED_ROUTES[method];
    const prefix = full.split('-', 1)[0];
    const shortened = ACTION_PREFIXES.has(prefix) && full.includes('-') ? full.slice(prefix.length + 1) : full;
    candidates.push({ method, full, preferred, candidate: preferred || shortened });
  }
  const counts = new Map();
  for (const candidate of candidates) counts.set(candidate.candidate, (counts.get(candidate.candidate) || 0) + 1);
  const aliases = new Map(candidates.map(({ method, full, preferred, candidate }) => [preferred || counts.get(candidate) === 1 ? candidate : full, method]));
  aliases.set('reply', 'sendMessage');
  return aliases;
}
function objectValue(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function compactOptions(method, values, allowKeyboard = false) {
  const options = {};
  const flags = [];
  for (const value of values) {
    if (typeof value === 'string' && /^(html|markdown|markdownv2|mute|silent|quiet|unmute|notify|pin)$/i.test(value)) flags.push(value);
    else if (allowKeyboard && Array.isArray(value)) {
      if (value.every(item => objectValue(item) && typeof item.type === 'string' && Number.isInteger(item.offset) && Number.isInteger(item.length))) options.entities = value;
      else options.reply_markup = keyboard(value);
    }
    else if (objectValue(value)) Object.assign(options, value);
    else throw new TypeError(`Unsupported compact option for ${method}: ${String(value)}`);
  }
  return { ...options, ...modifiers(...flags) };
}
function schemaMethod(schema, method) {
  if (schema?.methods instanceof Map) return schema.methods.get(method) || null;
  const methods = schema?.methods;
  if (Array.isArray(methods)) return methods.find(item => item?.name === method) || null;
  if (methods && typeof methods === 'object') return Object.values(methods).find(item => item?.name === method) || null;
  return null;
}
function schemaParameters(schema, method) {
  const entry = schemaMethod(schema, method);
  return Array.isArray(entry?.parameters) ? entry.parameters : Array.isArray(entry?.params) ? entry.params : Array.isArray(entry?.fields) ? entry.fields : [];
}
function requiredParameter(parameter) {
  return parameter.required === true || parameter.required === 'true' || parameter.is_required === true || parameter.optional === false;
}
function schemaParameterNames(schema, method) {
  const parameters = schemaParameters(schema, method).filter(parameter => typeof parameter?.name === 'string' && parameter.name !== 'chat_id');
  const declared = new Set(parameters.map(parameter => parameter.name));
  const names = [...new Set((POSITIONAL[method] || []).filter(name => declared.has(name)))];
  for (const parameter of parameters) if (requiredParameter(parameter) && !names.includes(parameter.name)) names.push(parameter.name);
  for (const parameter of parameters) if (!names.includes(parameter.name)) names.push(parameter.name);
  return names;
}
function pollExtraParams(method, values, schema) {
  const declared = new Set(schemaParameterNames(schema, method));
  const positionalNames = [...new Set([...(POSITIONAL[method] || []), ...schemaParameterNames(schema, method)])]
    .filter(name => name !== 'chat_id' && name !== 'question' && name !== 'options');
  const params = {};
  for (const value of values) {
    if (typeof value === 'string') {
      const word = value.toLowerCase();
      let parameter;
      let normalized;
      if (['html', 'markdown', 'markdownv2'].includes(word)) {
        parameter = declared.has('parse_mode') ? 'parse_mode' : declared.has('question_parse_mode') ? 'question_parse_mode' : undefined;
        normalized = word === 'html' ? 'HTML' : word === 'markdown' ? 'Markdown' : 'MarkdownV2';
      } else if (['mute', 'silent', 'quiet'].includes(word) && declared.has('disable_notification')) {
        parameter = 'disable_notification'; normalized = true;
      } else if (['unmute', 'notify'].includes(word) && declared.has('disable_notification')) {
        parameter = 'disable_notification'; normalized = false;
      }
      if (parameter) {
        if (params[parameter] !== undefined) throw new TypeError(`Duplicate /poll modifier: ${parameter}`);
        params[parameter] = normalized;
        continue;
      }
    }
    if (objectValue(value)) {
      Object.assign(params, value);
      continue;
    }
    const next = positionalNames.find(name => params[name] === undefined);
    if (!next) throw new TypeError('Too many positional values for /poll');
    params[next] = value;
  }
  return params;
}
/** Compile canonical method-free positional values into a normal API action. */
export function shortRouteAction(route, args, schema = null) {
  route = String(route).replace(/^\//, '');
  const method = apiRouteAliases(schema).get(route);
  if (!method) return null;
  const values = [...args];
  const params = {};
  const contextualChat = ['sendMessage', 'sendPhoto', 'sendDocument', 'sendLocation', 'sendPoll', 'editMessageText', 'sendMediaGroup', 'forwardMessage', 'copyMessage', 'banChatMember'].includes(method);
  if (contextualChat) params.chat_id = '{chat_id}';
  switch (route) {
    case 'send':
      if (typeof values[0] !== 'string') throw new TypeError('/send requires reply text first');
      params.text = values.shift();
      Object.assign(params, compactOptions(method, values.map(value => {
        if (objectValue(value)) {
          const declared = new Set(schemaParameterNames(schema, method));
          if (!Object.keys(value).some(key => declared.has(key))) return { reply_markup: value };
        }
        return value;
      }), true));
      break;
    case 'reply':
      if (typeof values[0] !== 'string') throw new TypeError('/reply requires reply text first');
      params.text = values.shift();
      params.reply_parameters = { message_id: '{message_id}' };
      Object.assign(params, compactOptions(method, values));
      break;
    case 'photo': case 'document': {
      if (!values.length || values.length > 2) throw new TypeError(`/${route} requires media, or caption followed by media`);
      const mediaKey = route === 'photo' ? 'photo' : 'document';
      if (values.length === 1) params[mediaKey] = values[0];
      else {
        const looksLikeMedia = value => typeof value === 'string' && /^(?:https?:\/\/|attach:\/\/|\.?\/|[A-Za-z]:[\\/])|\.(?:jpe?g|png|gif|webp|pdf|docx?|xlsx?|zip)$/i.test(value);
        if (looksLikeMedia(values[0]) && !looksLikeMedia(values[1])) throw new TypeError(`/${route} uses canonical order: caption first, media second`);
        params.caption = values[0]; params[mediaKey] = values[1];
      }
      break;
    }
    case 'location':
      if (values.length < 2 || values.length > 3) throw new TypeError('/location requires latitude then longitude, optionally followed by an options object');
      [params.latitude, params.longitude] = values;
      if (values.length === 3) Object.assign(params, compactOptions(method, values.slice(2)));
      break;
    case 'edit': {
      if (values.length < 2 || values.length > 4) throw new TypeError('/edit requires updated text and an inline message ID, or chat ID and message ID');
      params.text = values[0];
      if (values.length === 2 && typeof values[1] === 'string') {
        delete params.chat_id;
        params.inline_message_id = values[1];
        break;
      }
      if (values.length < 3) throw new TypeError('/edit requires both chat ID and message ID unless using an inline message ID');
      let [chatId, messageId] = values.slice(1, 3);
      const numericId = value => typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
      const explicitChatId = value => (typeof value === 'number' && value < 0) || (typeof value === 'string' && (value === '{chat_id}' || value.startsWith('-') || value.startsWith('@')));
      const first = numericId(chatId), second = numericId(messageId);
      if (explicitChatId(messageId) && !explicitChatId(chatId)) [chatId, messageId] = [messageId, chatId];
      else if (!explicitChatId(chatId) && !explicitChatId(messageId) && first > 0 && second > 0 && first < second) [chatId, messageId] = [messageId, chatId];
      params.chat_id = chatId; params.message_id = messageId;
      if (values.length === 4) Object.assign(params, compactOptions(method, values.slice(3)));
      break;
    }
    case 'poll':
      if (values.length < 2 || !Array.isArray(values[1])) throw new TypeError('/poll requires a question followed by an options array');
      params.question = values[0]; params.options = pollOptions(values[1]);
      if (values.length > 2) Object.assign(params, pollExtraParams(method, values.slice(2), schema));
      break;
    case 'album':
      if (values.length !== 1 || !Array.isArray(values[0])) throw new TypeError('/album requires one media array');
      params.media = mediaGroup(values[0]);
      break;
    case 'forward': case 'copy':
      if (values.length) throw new TypeError(`/${route} takes no arguments; the current message supplies its IDs`);
      params.from_chat_id = '{chat_id}'; params.message_id = '{message_id}';
      break;
    case 'webhook':
      if (values.length > 1 || (values.length && typeof values[0] !== 'string')) throw new TypeError('/webhook accepts at most one URL');
      if (values.length) params.url = values[0];
      break;
    case 'off':
      if (values.length) throw new TypeError('/off takes no arguments');
      break;
    case 'ban':
      if (values.length !== 1) throw new TypeError('/ban requires one user ID');
      params.user_id = values[0];
      break;
    case 'count':
      if (values.length > 1) throw new TypeError('/count accepts at most one chat ID');
      if (values.length) params.chat_id = values[0];
      break;
    default: {
      const declared = schemaParameters(schema, method);
      const hasChat = declared.some(parameter => parameter?.name === 'chat_id');
      if (hasChat && params.chat_id === undefined) params.chat_id = '{chat_id}';
      const optionKeys = new Set(declared.map(parameter => parameter?.name).filter(Boolean));
      const mediaKey = ({ sendAudio: 'audio', sendVideo: 'video', sendAnimation: 'animation', sendVoice: 'voice' })[method];
      if (mediaKey && values.length >= 2) {
        const looksLikeMedia = value => typeof value === 'string' && /^(?:https?:\/\/|attach:\/\/|\.?\/|[A-Za-z]:[\\/])|\.(?:mp3|m4a|ogg|oga|opus|wav|mp4|mov|webm|gif)$/i.test(value);
        if (looksLikeMedia(values[0]) && !looksLikeMedia(values[1])) throw new TypeError(`/${route} uses canonical order: caption first, media second`);
        params.caption = values[0];
        params[mediaKey] = values[1];
        values.splice(0, 2);
      } else if (mediaKey && values.length === 1) {
        params[mediaKey] = values.shift();
      }
      const candidate = values.at(-1);
      const options = objectValue(candidate) && Object.keys(candidate).some(key => optionKeys.has(key)) ? values.pop() : null;
      const parameterNames = schemaParameterNames(schema, method);
      const remainingNames = parameterNames.filter(name => params[name] === undefined);
      if (values.length > remainingNames.length) throw new TypeError(`Too many positional arguments for /${route}`);
      for (let index = 0; index < values.length; index++) params[remainingNames[index]] = values[index];
      if (options) Object.assign(params, options);
    }
  }
  return { method, params };
}
export function send(text, options = {}) { return Object.freeze({ send: String(text), options }); }

const parseModes = new Map([['HTML', 'HTML'], ['MARKDOWN', 'Markdown'], ['MARKDOWNV2', 'MarkdownV2']]);
/** Convert concise modifiers such as HTML, mute, and pin into Bot API options. */
export function modifiers(...values) {
  const out = {};
  for (const value of values.flat()) {
    if (typeof value !== 'string') { if (value && typeof value === 'object') Object.assign(out, value); continue; }
    const word = value.toUpperCase();
    if (parseModes.has(word)) out.parse_mode = parseModes.get(word);
    else if (['MUTE', 'SILENT', 'QUIET'].includes(word)) out.disable_notification = true;
    else if (['UNMUTE', 'NOTIFY'].includes(word)) out.disable_notification = false;
    else if (word === 'PIN') out.pin = true;
    else throw new TypeError(`Unknown Telegram modifier: ${value}`);
  }
  return out;
}

/** One-row inline keyboard shorthand: [{text:'Yes', callback_data:'yes'}] or 'Yes:yes'. */
export function keyboard(buttons) {
  if (!Array.isArray(buttons) || !buttons.length) throw new TypeError('keyboard(buttons) requires a non-empty array');
  return { inline_keyboard: [buttons.map(button => {
    if (typeof button === 'string') {
      const split = button.indexOf(':');
      if (split < 1) throw new TypeError(`Keyboard button must be Label:callback: ${button}`);
      return { text: button.slice(0, split).trim(), callback_data: button.slice(split + 1).trim() };
    }
    if (!button || typeof button.text !== 'string' || typeof (button.callback_data ?? button.url) !== 'string') throw new TypeError('Keyboard button needs text and callback_data or url');
    return { ...button };
  })] };
}
export function pollOptions(options) {
  if (!Array.isArray(options) || options.length < 2) throw new TypeError('pollOptions requires at least two options');
  return options.map(option => option !== null && typeof option === 'object' ? option : String(option));
}
export function mediaGroup(items) {
  if (!Array.isArray(items) || items.length < 2 || items.length > 10) throw new TypeError('mediaGroup requires 2–10 media items');
  const normalized = items.map(item => {
    if (typeof item === 'string') {
      const separator = item.indexOf(':');
      if (separator < 1) throw new TypeError(`Typed media entry must use type:media: ${item}`);
      item = { type: item.slice(0, separator), media: item.slice(separator + 1) };
    }
    if (!item || typeof item.type !== 'string' || typeof item.media !== 'string') throw new TypeError('Media entries require type and media');
    if (!['photo', 'video', 'audio', 'document'].includes(item.type)) throw new TypeError(`Unsupported media group type: ${item.type}`);
    return { ...item };
  });
  const first = normalized[0].type;
  if (normalized.some(item => (first === 'audio' || first === 'document') ? item.type !== first : !['photo', 'video'].includes(item.type))) {
    throw new TypeError('Media group entries must be photos/videos mixed, or all audio, or all documents');
  }
  return normalized;
}

/** Execute multiple Telegram API calls in order, aborting on the first failure. */
export async function sequence(api, ...steps) {
  if (!api || typeof api.call !== 'function') throw new TypeError('sequence requires a Telegram client');
  const results = [];
  for (const step of steps.flat()) {
    if (typeof step === 'function') { results.push(await step(api)); continue; }
    if (!step || typeof step.method !== 'string') throw new TypeError('Each sequence step must be action() or a function');
    results.push(await api.call(step.method, step.params || {}));
  }
  return results;
}

/** Build a minimal method-aware sendMessage parameter object. */
export function messageParams(chatId, text, ...flags) {
  return { chat_id: chatId, text: String(text), ...modifiers(...flags) };
}
/** Telegram editMessageText positional order: text, chat ID, message ID (or IDs reversed). */
export function editTextParams(text, chatId, messageId, options = {}) {
  if (chatId === undefined || messageId === undefined) throw new TypeError('editTextParams(text, chatId, messageId) requires both IDs');
  return { text: String(text), chat_id: chatId, message_id: messageId, ...options };
}
