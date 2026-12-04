import { shortRouteAction, compactOptions, mediaGroup, apiRouteAliases } from './shortcuts.js';

const EVENTS = new Set([
  'message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_message', 'edited_business_message',
  'callback_query', 'inline_query', 'chosen_inline_result', 'shipping_query', 'pre_checkout_query', 'my_chat_member',
  'chat_member', 'chat_join_request', 'poll', 'poll_answer', 'message_reaction', 'message_reaction_count',
  'chat_boost', 'removed_chat_boost', 'business_connection', 'purchased_paid_media', 'deleted_business_messages',
  'guest_message', 'widget_query', 'shared_widget_query', 'managed_bot', 'subscription', 'stopped_message_generation',
]);
const HOST_LANGUAGE = 'js';
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function diagnostic(line, message) { return new Error(`DSL line ${line}: ${message}`); }
function isRequired(parameter) {
  return parameter.required === true || parameter.required === 'true' || parameter.is_required === true || parameter.optional === false;
}
function schemaMethod(schema, name) {
  if (schema?.methods instanceof Map) return schema.methods.get(name);
  const list = Array.isArray(schema?.methods) ? schema.methods : Object.values(schema?.methods || {});
  return list.find(method => method?.name === name);
}
function readQuoted(text, start = 0) {
  if (text[start] !== '"') throw new Error('expected quoted string');
  let out = '';
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== '\\') { out += c; continue; }
    if (++i >= text.length) throw new Error('unterminated escape in quoted string');
    const e = text[i];
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
    if (Object.hasOwn(simple, e)) out += simple[e];
    else if (e === 'u') {
      const hex = text.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('invalid Unicode escape');
      out += String.fromCharCode(parseInt(hex, 16)); i += 4;
    } else throw new Error(`unsupported escape \\${e}`);
  }
  throw new Error('unterminated quoted string');
}
function splitValues(text, line) {
  const values = []; let start = 0; let quote = false; let escaped = false; const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const push = end => { const v = text.slice(start, end).trim(); if (!v) throw diagnostic(line, 'empty positional value'); values.push(v); };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) { escaped = false; continue; }
    if (quote) { if (c === '\\') escaped = true; else if (c === '"') quote = false; continue; }
    if (c === '"') { quote = true; continue; }
    if ('([{'.includes(c)) { stack.push(c); continue; }
    if (')]}'.includes(c)) { if (stack.pop() !== pairs[c]) throw diagnostic(line, 'unbalanced JSON or value delimiter'); continue; }
    if (!stack.length && (c === ',' || /\s/.test(c))) {
      if (c === ',' || text.slice(start, i).trim()) push(i);
      if (c === ',') { start = i + 1; while (/\s/.test(text[start] || '')) start++; }
      else { start = i + 1; while (/\s/.test(text[start] || '')) start++; i = start - 1; }
    }
  }
  if (quote || escaped || stack.length) throw diagnostic(line, 'unterminated string or unbalanced value');
  if (text.slice(start).trim()) push(text.length);
  else if (text.trimEnd().endsWith(',')) throw diagnostic(line, 'trailing comma in positional values');
  return values;
}
function splitTopLevel(text, separator, line) {
  const chunks = []; let start = 0; let quote = false; let escaped = false; const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) { escaped = false; continue; }
    if (quote) { if (c === '\\') escaped = true; else if (c === '"') quote = false; continue; }
    if (c === '"') { quote = true; continue; }
    if ('([{'.includes(c)) stack.push(c);
    else if (')]}'.includes(c)) { if (stack.pop() !== pairs[c]) throw diagnostic(line, 'unbalanced value delimiter'); }
    else if (c === separator && !stack.length) { chunks.push(text.slice(start, i).trim()); start = i + 1; }
  }
  if (quote || stack.length) throw diagnostic(line, 'unterminated string or unbalanced value');
  chunks.push(text.slice(start).trim());
  return chunks;
}
function parseValue(raw, line) {
  const value = raw.trim();
  if (!value) throw diagnostic(line, 'missing value');
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(value)) throw diagnostic(line, 'named API parameters are not canonical; use positional values');
  if (value[0] === '"') {
    const parsed = readQuoted(value);
    if (value.slice(parsed.end).trim()) throw diagnostic(line, 'unexpected text after quoted value');
    return parsed.value;
  }
  if (value[0] === '[') {
    if (!value.endsWith(']')) throw diagnostic(line, 'malformed array value');
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitValues(inner, line).map(part => parseValue(part, line));
  }
  if (value[0] === '{') {
    try { return JSON.parse(value); } catch (error) { throw diagnostic(line, `malformed JSON object: ${error.message}`); }
  }
  if (/^(?:true|false|null)$/.test(value)) return JSON.parse(value);
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
  if (/\s/.test(value)) throw diagnostic(line, `quote text containing whitespace: ${value}`);
  return value;
}
function argumentValues(raw, line) {
  if (!raw.trim()) return [];
  return splitValues(raw, line).map(value => parseValue(value, line));
}
function matchingEnd(text, start, open, close) {
  let depth = 0, quote = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (escaped) { escaped = false; continue; }
    if (quote) { if (c === '\\') escaped = true; else if (c === '"') quote = false; continue; }
    if (c === '"') quote = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}
function lineAt(source, offset) { return source.slice(0, offset).split('\n').length; }
function extractBlock(source, offset, line) {
  const open = source.indexOf('{', offset);
  if (open < 0 || source.slice(offset, open).includes('}')) throw diagnostic(line, 'block must be @language name [requires package, ...] {');
  let depth = 1, quote = null, escaped = false, lineComment = false, blockComment = false;
  for (let i = open + 1; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (quote) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === quote) quote = null; continue; }
    if (c === '/' && next === '/') { lineComment = true; i++; continue; }
    if (c === '/' && next === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      const tail = source.slice(i + 1).split('\n', 1)[0].trim();
      if (tail && !tail.startsWith('//') && !tail.startsWith('#')) throw diagnostic(line, 'unexpected trailing text after language block');
      return { body: source.slice(open + 1, i).replace(/^\r?\n/, '').replace(/\r?\n\s*$/, ''), end: i + 1 };
    }
  }
  throw diagnostic(line, 'unterminated language block');
}
function collectStatements(source) {
  const lines = source.split(/\r?\n/); const statements = [];
  for (let i = 0; i < lines.length;) {
    const line = i + 1, trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//')) { i++; continue; }
    if (trimmed.startsWith('@')) {
      const start = lines.slice(0, i).reduce((n, x) => n + x.length + 1, 0);
      const endBrace = source.indexOf('{', start);
      if (endBrace < 0) { statements.push({ raw: lines[i], line, blockError: true }); i++; continue; }
      const block = extractBlock(source, start, line);
      const endLine = lineAt(source, block.end);
      statements.push({ raw: source.slice(start, block.end), line, block }); i = endLine; continue;
    }
    let raw = '', quote = false, escaped = false, depth = 0;
    do {
      const current = lines[i++]; raw += (raw ? '\n' : '') + current;
      for (const c of current) {
        if (escaped) { escaped = false; continue; }
        if (quote) { if (c === '\\') escaped = true; else if (c === '"') quote = false; continue; }
        if (c === '"') quote = true;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
      }
    } while (i < lines.length && (quote || depth > 0));
    statements.push({ raw, line });
  }
  return statements;
}
function normalizePattern(pattern) {
  if (pattern.startsWith('event:')) throw new Error('event: prefixes are removed; use the event name directly');
  return pattern;
}
function decodeInline(raw, line) {
  const { value, end } = readQuoted(raw);
  const rest = raw.slice(end).trim();
  if (!rest) return { text: value, options: [], pin: false };
  if (rest.startsWith('[') && rest.endsWith(']') && !/\b(?:HTML|MARKDOWN|MARKDOWNV2|mute|silent|quiet|notify|unmute|pin)\b/i.test(rest)) {
    return { text: value, options: [{ reply_markup: keyboardValues(rest, line) }], pin: false };
  }
  const flags = argumentValues(rest.replace(/^,\s*/, '').replace(/^\(|\)$/g, ''), line);
  const options = {}; let pin = false; const seen = new Set();
  for (const flag of flags) {
    if (typeof flag !== 'string') throw diagnostic(line, 'reply modifiers must be bare words');
    const lower = flag.toLowerCase();
    const field = ['html', 'markdown', 'markdownv2'].includes(lower) ? 'parse_mode' : ['mute', 'silent', 'quiet', 'unmute', 'notify'].includes(lower) ? 'disable_notification' : lower === 'pin' ? 'pin' : null;
    if (!field) throw diagnostic(line, `unknown reply modifier: ${flag}`);
    if (seen.has(field)) throw diagnostic(line, `duplicate reply modifier: ${flag}`);
    seen.add(field);
    if (lower === 'pin') pin = true;
    else Object.assign(options, compactOptions('sendMessage', [flag]));
  }
  return { text: value, options: Object.entries(options), pin };
}
function findUnquotedSeparator(text, separator) {
  let quoted = false; let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === separator) return i;
  }
  return -1;
}
function keyboardComponent(raw, line) {
  const value = raw.trim();
  if (!value) throw diagnostic(line, 'keyboard labels and callbacks must be non-empty');
  if (value.startsWith('"')) {
    const parsed = readQuoted(value);
    if (value.slice(parsed.end).trim()) throw diagnostic(line, 'unexpected text after quoted keyboard component');
    if (!parsed.value) throw diagnostic(line, 'keyboard labels and callbacks must be non-empty');
    return parsed.value;
  }
  if (/\s/.test(value)) throw diagnostic(line, 'keyboard components containing whitespace must be quoted');
  return value;
}
function keyboardValues(raw, line) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return null;
  const entries = splitTopLevel(inner, ',', line);
  if (entries.some(item => item.trimStart().startsWith('{') || item.trimStart().startsWith('['))) return null;
  const separators = entries.map(item => findUnquotedSeparator(item, ':'));
  if (!separators.some(index => index >= 0)) return null;
  if (separators.some(index => index < 0)) throw diagnostic(line, 'keyboard buttons use Label:callback');
  return { inline_keyboard: [entries.map((item, index) => {
    const separator = separators[index];
    const label = keyboardComponent(item.slice(0, separator), line);
    const callback = keyboardComponent(item.slice(separator + 1), line);
    return { text: label, callback_data: callback };
  })] };
}
function mediaItems(values, line) {
  if (!Array.isArray(values)) throw diagnostic(line, '/album expects an array');
  const items = values.map(value => {
    if (typeof value !== 'string') return value;
    const colon = value.indexOf(':');
    if (colon < 1) throw diagnostic(line, `typed media entry must use type:media: ${value}`);
    return { type: value.slice(0, colon), media: value.slice(colon + 1) };
  });
  try { return mediaGroup(items); } catch (error) { throw diagnostic(line, error.message); }
}
function parseSequence(raw, line) {
  const parts = splitTopLevel(raw, '|', line);
  if (parts.length < 2 || !parts[0].startsWith('"')) throw diagnostic(line, 'sequence starts with a quoted message followed by typed media using |');
  const first = decodeInline(parts[0], line);
  const media = parts.slice(1).map(part => {
    const vals = argumentValues(part, line); const firstArg = vals.shift();
    if (typeof firstArg !== 'string' || !/^(photo|video|audio|document):/.test(firstArg)) throw diagnostic(line, 'sequence media must use photo:, video:, audio:, or document:');
    const colon = firstArg.indexOf(':'); const type = firstArg.slice(0, colon), src = firstArg.slice(colon + 1);
    const item = { type, media: src };
    if (vals.length) { if (typeof vals[0] !== 'string') throw diagnostic(line, 'media caption must be text'); item.caption = vals[0]; }
    if (vals.length > 1) throw diagnostic(line, 'too many sequence media values');
    return item;
  });
  if (media.some(item => !['photo', 'video', 'audio', 'document'].includes(item.type) || typeof item.media !== 'string')) throw diagnostic(line, 'unsupported typed sequence media');
  return { kind: 'sequence', first, media };
}
function compileRoute(pattern, rawArgs, schema, line) {
  if (splitTopLevel(rawArgs, '|', line).length > 1) return { pattern, action: parseSequence(rawArgs, line) };
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(rawArgs)) throw diagnostic(line, 'API method wrappers are not canonical; use the method-free route with positional values');
  const blockRef = rawArgs.match(/^([A-Za-z][A-Za-z0-9_-]*):([A-Za-z0-9_-]+)$/);
  if (blockRef) throw diagnostic(line, `language-block route targets are not supported in the JavaScript port: ${blockRef[1]}:${blockRef[2]}`);
  if ((pattern === 'callback_query' || pattern.startsWith('callback_query:')) && rawArgs.startsWith('"')) {
    const quoted = readQuoted(rawArgs);
    const suffix = rawArgs.slice(quoted.end).trim();
    if (suffix && suffix.toLowerCase() !== 'alert') throw diagnostic(line, 'callback_query response accepts only alert modifier');
    return { pattern, action: { kind: 'callback', text: quoted.value, alert: Boolean(suffix) } };
  }
  const methodFree = pattern.startsWith('/') && apiRouteAliases(schema).has(pattern.slice(1));
  if (rawArgs.startsWith('"') && !methodFree) return { pattern, action: { kind: 'reply', ...decodeInline(rawArgs, line) } };
  if (pattern.startsWith('@')) throw diagnostic(line, 'expected route or language block');
  if ((pattern === 'inline_query' || pattern.startsWith('inline_query:')) && rawArgs.startsWith('[')) {
    const values = argumentValues(rawArgs, line);
    if (values.length !== 1 || !Array.isArray(values[0])) throw diagnostic(line, 'inline_query expects one results array');
    if (values[0].length > 50) throw diagnostic(line, 'inline_query results maximum is 50');
    return { pattern, action: { kind: 'inline', results: values[0] } };
  }
  if (!pattern.startsWith('/')) {
    throw diagnostic(line, 'non-command routes require a quoted reply or language-block target');
  }
  let values;
  if (pattern === '/send' && rawArgs.startsWith('"')) {
    const first = readQuoted(rawArgs);
    const suffix = rawArgs.slice(first.end).trim().replace(/^,\s*/, '');
    const rest = suffix ? splitValues(suffix, line).map(token => {
      const markup = token.startsWith('[') ? keyboardValues(token, line) : null;
      return markup ? { reply_markup: markup } : parseValue(token, line);
    }) : [];
    values = [first.value, ...rest];
  } else values = argumentValues(rawArgs, line);
  if (pattern === '/album' && values.length === 1) values = [mediaItems(values[0], line)];
  if (pattern === '/send' && values.length > 1 && Array.isArray(values[1]) && values[1].length && values[1].every(item => typeof item === 'string' && item.includes(':'))) {
    values[1] = values[1].map(x => x);
  }
  let action;
  try { action = shortRouteAction(pattern.slice(1), values, schema); }
  catch (error) { throw diagnostic(line, error.message); }
  if (!action) {
    if (!values.length) throw diagnostic(line, `unknown API route: ${pattern}`);
    throw diagnostic(line, `unknown API route or malformed positional values: ${pattern}`);
  }
  const method = schemaMethod(schema, action.method);
  if (!method) throw diagnostic(line, `unknown Telegram API method: ${action.method}`);
  const schemaParams = { ...action.params };
  delete schemaParams.pin;
  const validation = schema.validate?.(action.method, schemaParams);
  if (validation && !validation.ok) throw diagnostic(line, validation.error);
  const params = Array.isArray(method.parameters) ? method.parameters : Array.isArray(method.params) ? method.params : method.fields || [];
  for (const required of params.filter(isRequired)) {
    if (!(required.name in schemaParams)) throw diagnostic(line, `missing required parameter ${required.name} for API method ${action.method}`);
  }
  const allowed = new Set(params.map(p => p.name));
  for (const key of Object.keys(schemaParams)) if (!allowed.has(key)) throw diagnostic(line, `unknown parameter ${key} for API method ${action.method}`);
  return { pattern, action: { kind: 'api', ...action } };
}
function parseBlock(raw, line) {
  const brace = raw.indexOf('{'); const head = raw.slice(0, brace).trim();
  const match = head.match(/^@(\S+)\s+(\S+)(?:\s+(.*))?$/);
  if (!match || match[1] !== HOST_LANGUAGE) throw diagnostic(line, `foreign-language or malformed block is not supported: ${match?.[1] || head}`);
  const [, language, name, suffix = ''] = match;
  let dependencies = [];
  if (suffix) {
    if (!suffix.startsWith('requires ')) throw diagnostic(line, 'block dependencies must use requires package, package');
    dependencies = suffix.slice(9).split(',').map(v => v.trim());
    if (dependencies.some(v => !v || v.includes('"')) || new Set(dependencies).size !== dependencies.length) throw diagnostic(line, 'block dependencies must use requires package, package without duplicates');
  }
  return { language, name, dependencies, body: raw.slice(brace + 1, raw.lastIndexOf('}')), line };
}
export function parseDsl(source, { schema } = {}) {
  if (!schema) throw new Error('DSL parser requires a Telegram API schema');
  const routes = [], blocks = [], errors = [];
  for (const statement of collectStatements(source)) {
    if (statement.blockError) { errors.push(diagnostic(statement.line, 'language blocks are not supported; use a JavaScript module that exports register(runtime, telegram)')); continue; }
    if (statement.raw.trim().startsWith('@')) {
      errors.push(diagnostic(statement.line, 'language blocks are not supported; use a JavaScript module that exports register(runtime, telegram)'));
      continue;
    }
    const raw = statement.raw.trim();
    if (/[=]>?\s*"/.test(raw) || /(?:^|\s)(?:route|handle|on)\s+/.test(raw)) { errors.push(diagnostic(statement.line, 'removed route separators/forms are not supported; use canonical shortest route syntax')); continue; }
    const match = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) { errors.push(diagnostic(statement.line, 'expected route or language block')); continue; }
    let pattern, args;
    try { pattern = normalizePattern(match[1]); args = match[2] || ''; }
    catch (error) { errors.push(diagnostic(statement.line, error.message)); continue; }
    if (!pattern.startsWith('/') && !EVENTS.has(pattern.split(':')[0]) && pattern !== 'text') {
      // Arbitrary exact-text patterns are valid; malformed pseudo-route keywords are not.
      if (['route', 'on', 'handle'].includes(pattern)) { errors.push(diagnostic(statement.line, `${pattern} is not canonical lazygram syntax`)); continue; }
    }
    try {
      const route = compileRoute(pattern, args, schema, statement.line);
      if (routes.some(old => old.pattern === pattern)) throw diagnostic(statement.line, `duplicate route: ${pattern}`);
      routes.push({ ...route, line: statement.line });
    } catch (error) { errors.push(error); }
  }
  for (const route of routes) if (route.action.kind === 'block' && !blocks.some(block => block.language === route.action.language && block.name === route.action.name)) errors.push(diagnostic(route.line, `unknown block ${route.action.language}:${route.action.name}`));
  if (!routes.length && errors.length === 0 && blocks.length !== 1) errors.push(diagnostic(blocks[1]?.line || 0, 'a block-only bot requires exactly one language block; use routes to combine multiple blocks'));
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
  return { routes, blocks };
}
function eventPattern(pattern) { return EVENTS.has(pattern.split(':')[0]); }
function exactCommandMatch(text, command) {
  const match = typeof text === 'string' && text.match(/^\/([A-Za-z0-9_-]+)(?:@[A-Za-z0-9_]+)?$/);
  return Boolean(match && match[1].toLowerCase() === command.toLowerCase());
}
function makeBlockHandler(block) {
  if (block.language !== HOST_LANGUAGE) throw new Error(`unsupported DSL block language: ${block.language}`);
  const compiled = new AsyncFunction('console', 'process', 'ctx', 'runtime', 'telegram', block.body);
  return async ctx => {
    let output = '';
    const localConsole = { log: (...values) => { output += `${values.join(' ')}\n`; }, info: (...values) => { output += `${values.join(' ')}\n`; }, warn: (...values) => { output += `${values.join(' ')}\n`; }, error: (...values) => { output += `${values.join(' ')}\n`; } };
    const scopedProcess = { env: { LAZYGRAM_TEXT: ctx.text || ctx.value?.data || ctx.value?.query || '' } };
    await compiled(localConsole, scopedProcess, ctx, ctx.runtime, ctx.api);
    if (output) return ctx.reply(output.trimEnd());
  };
}
export function registerDsl(runtime, program, { permissions = [] } = {}) {
  const allowed = new Set(permissions.map(value => value.startsWith('block.') ? value : `block.${value.replace(':', '.')}`));
  for (const block of program.blocks) {
    const cap = `block.${block.language}.${block.name}`;
    if (!allowed.has(cap)) throw diagnostic(block.line, `permission denied for ${block.language}:${block.name}; grant with --allow-block ${block.language}:${block.name}`);
  }
  const handlers = new Map(program.blocks.map(block => [`${block.language}:${block.name}`, makeBlockHandler(block)]));
  if (!program.routes.length) {
    const handler = handlers.get(`${program.blocks[0].language}:${program.blocks[0].name}`);
    runtime.onUpdate(async update => {
      const event = Object.keys(update || {}).find(key => EVENTS.has(key));
      const value = event ? update[event] : null;
      await handler({ update, event, value, message: update.message || value, chat: update.message?.chat || value?.chat, text: update.message?.text || value?.data || value?.query || '', runtime, api: runtime.telegram, reply: text => runtime.reply({ update, message: update.message || value, chat: update.message?.chat || value?.chat }, text) });
    });
    return;
  }
  for (const route of program.routes) {
    const { pattern, action } = route;
    const perform = async ctx => {
      switch (action.kind) {
        case 'reply': {
          const text = replacePlaceholders(action.text, ctx);
          const opts = Object.fromEntries(action.options || []);
          const result = await runtime.reply(ctx, text, opts);
          if (action.pin) return runtime.method('pinChatMessage', { chat_id: ctx.chat?.id, message_id: result?.message_id, disable_notification: opts.disable_notification });
          return result;
        }
        case 'api': {
          const params = replacePlaceholders(action.params, ctx);
          return runtime.method(action.method, params);
        }
        case 'callback': return runtime.method('answerCallbackQuery', { callback_query_id: ctx.value?.id, text: replacePlaceholders(action.text, ctx), ...(action.alert ? { show_alert: true } : {}) });
        case 'inline': return runtime.method('answerInlineQuery', { inline_query_id: ctx.value?.id, results: replacePlaceholders(action.results, ctx) });
        case 'block': return handlers.get(`${action.language}:${action.name}`)(ctx);
        case 'sequence': {
          const replyText = replacePlaceholders(action.first.text, ctx);
          const sent = await runtime.reply(ctx, replyText, Object.fromEntries(action.first.options || []));
          for (const item of action.media) {
            const method = { photo: 'sendPhoto', video: 'sendVideo', audio: 'sendAudio', document: 'sendDocument' }[item.type];
            await runtime.method(method, {
              chat_id: ctx.chat?.id,
              [item.type]: replacePlaceholders(item.media, ctx),
              ...(item.caption ? { caption: replacePlaceholders(item.caption, ctx) } : {}),
            });
          }
          return sent;
        }
      }
    };
    if (action.kind === 'block' && eventPattern(pattern)) {
      const [event, payload] = pattern.split(':', 2);
      runtime.onEvent(event, async ctx => { if (payload === undefined || payloadMatches(ctx, payload)) return perform(ctx); });
    } else if (action.kind === 'callback' || action.kind === 'inline') {
      const [event, payload] = pattern.split(':', 2);
      runtime.onEvent(event, async ctx => { if (payload === undefined || payloadMatches(ctx, payload)) return perform(ctx); });
    } else if (eventPattern(pattern)) {
      const [event, payload] = pattern.split(':', 2);
      runtime.onEvent(event, async ctx => { if (payload === undefined || payloadMatches(ctx, payload)) return perform(ctx); });
    } else if (pattern.startsWith('/')) {
      const command = pattern.slice(1).toLowerCase();
      runtime.command(command, (ctx, owner) => { if (exactCommandMatch(ctx.text, command)) return perform(ctx, owner); });
    } else if (pattern === 'text') runtime.text(perform);
    else runtime.text(pattern, perform);
  }
}
function payloadMatches(ctx, expected) {
  const v = ctx.value || {};
  return [v.data, v.query, v.id, v.user_id, v.chat_id, v.invoice_payload].some(value => value !== undefined && String(value) === expected);
}
function placeholderFields(ctx) {
  const value = ctx.value || {}, event = ctx.event || '', id = value.id;
  return {
    text: ctx.text || value.text || value.message?.text, chat_id: ctx.chat?.id ?? value.chat_id ?? value.chat?.id ?? value.message?.chat?.id,
    message_id: ctx.message?.message_id ?? value.message_id ?? value.message?.message_id,
    user_id: ctx.from?.id ?? value.user_id ?? value.from?.id ?? value.user?.id,
    data: value.data, query: value.query, invoice_payload: value.invoice_payload,
    event_id: id, id, update_id: ctx.update?.update_id,
    ...(event && id !== undefined ? { [`${event}_id`]: id } : {}),
  };
}
function replacePlaceholders(value, ctx) {
  if (typeof value === 'string') return value.replace(/\{([a-z_][a-z0-9_.]*)\}/gi, (_, name) => {
    const key = name.toLowerCase();
    const v = key.startsWith('update.')
      ? key.slice(7).split('.').reduce((current, part) => current?.[part], ctx.update)
      : placeholderFields(ctx)[key];
    if (v === undefined) throw new Error(`Unavailable route placeholder: {${name}}`);
    return String(v);
  });
  if (Array.isArray(value)) return value.map(item => replacePlaceholders(item, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replacePlaceholders(item, ctx)]));
  return value;
}
export function looksLikeDsl(source) {
  const first = source.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('//')) || '';
  return first.startsWith('/') || first.startsWith('@') || /^\S+\s+"/.test(first) || /^(?:text|callback_query|inline_query|message|edited_message|channel_post|edited_channel_post|poll|poll_answer|shipping_query|pre_checkout_query|chosen_inline_result|my_chat_member|chat_member|chat_join_request|business_connection|business_message|edited_business_message|message_reaction|message_reaction_count|chat_boost|removed_chat_boost|purchased_paid_media|deleted_business_messages|guest_message|widget_query|shared_widget_query|managed_bot|subscription|stopped_message_generation)(?::|\s)/.test(first);
}
