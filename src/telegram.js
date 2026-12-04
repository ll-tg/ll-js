import { isIP } from 'node:net';
import { canonicalAlias } from './shortcuts.js';
function canonicalMethod(method) {
  method = canonicalAlias(method);
  return String(method).replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function boundedText(params, name, min, max) {
  if (!(name in params)) return;
  const value = params[name];
  if (typeof value !== 'string') throw new Error(`Telegram parameter ${name} must be text`);
  const length = [...value].length;
  if (length < min || length > max) throw new Error(`Telegram parameter ${name} must contain ${min}..${max} characters`);
}
function boundedInt(params, name, min, max = Infinity) {
  if (!(name in params)) return;
  const value = params[name];
  if (!Number.isInteger(Number(value)) || Number(value) < min || Number(value) > max) throw new Error(`Telegram parameter ${name} must be an integer in ${min}..${max}`);
}
function boundedNumber(params, name, min, max) {
  if (!(name in params)) return;
  const value = Number(params[name]);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`Telegram parameter ${name} must be a number in ${min}..${max}`);
}
function boundedCollection(params, name, min, max) {
  if (!(name in params) || !Array.isArray(params[name])) return;
  const items = params[name];
  if (items.length < min || items.length > max) throw new Error(`Telegram parameter ${name} must contain ${min}..${max} items (got ${items.length})`);
}
function validateMediaGroup(params) {
  if (!Array.isArray(params.media)) return;
  const types = params.media.map(item => item?.type);
  if (types.some(type => !type)) throw new Error('Telegram media group item type is required');
  const first = types[0];
  for (const type of types) {
    if ((first === 'audio' || first === 'document') ? type !== first : !['photo', 'video'].includes(type)) throw new Error(`Telegram media group type ${JSON.stringify(type)} is incompatible with the other items`);
  }
}
function validateCommands(params) {
  if (!Array.isArray(params.commands)) return;
  for (const item of params.commands) {
    const command = item?.command;
    const description = item?.description;
    if (typeof command !== 'string' || [...command].length < 1 || [...command].length > 32) throw new Error('Telegram command must contain 1..32 characters');
    if (typeof description !== 'string' || [...description].length < 1 || [...description].length > 256) throw new Error('Telegram command description must contain 1..256 characters');
  }
}
function validateChatOrInline(params) {
  const hasInline = params.inline_message_id !== undefined && params.inline_message_id !== null && params.inline_message_id !== '';
  const hasChat = params.chat_id !== undefined && params.chat_id !== null && params.chat_id !== '';
  const hasMessage = params.message_id !== undefined && params.message_id !== null && params.message_id !== '';
  if (hasInline && (hasChat || hasMessage)) throw new Error('Telegram parameters inline_message_id and chat_id/message_id are mutually exclusive');
  if (!hasInline && (!hasChat || !hasMessage)) throw new Error('Telegram method requires either inline_message_id or chat_id with message_id');
}

const diceEmojis = new Set(['🎲', '🎯', '🏀', '⚽', '🎰', '🏈']);
const chatActions = new Set(['typing', 'upload_photo', 'record_video', 'upload_video', 'record_voice', 'upload_voice', 'upload_document', 'choose_sticker', 'find_location', 'record_video_note', 'upload_video_note']);
function normalizeObjectAliases(value) {
  if (Array.isArray(value)) return value.map(item => normalizeObjectAliases(item));
  if (value && typeof value === 'object') {
    const normalized = {};
    const isRequestUsersButton = value.type === 'KeyboardButtonRequestUser' || value.type === 'KeyboardButtonRequestUsers';
    for (const [originalKey, originalValue] of Object.entries(value)) {
      const key = isRequestUsersButton && originalKey === 'request_user' ? 'request_users' : originalKey;
      if (key in normalized) throw new Error(`duplicate values for aliased field ${key}`);
      const item = originalKey === 'type' && originalValue === 'KeyboardButtonRequestUser'
        ? 'KeyboardButtonRequestUsers'
        : originalValue;
      normalized[key] = normalizeObjectAliases(item);
    }
    return normalized;
  }
  return value;
}
// Deterministic documented limits mirror canonical lazygram/api semantics.go.
export function validateMethodParams(method, params = {}) {
  switch (canonicalMethod(method)) {
    case 'sendMessage': boundedText(params, 'text', 1, 4096); break;
    case 'editMessageText': boundedText(params, 'text', 1, 4096); validateChatOrInline(params); break;
    case 'sendPhoto': case 'sendAudio': case 'sendDocument': case 'sendVideo': case 'sendAnimation': case 'sendVoice':
      boundedText(params, 'caption', 0, 1024); break;
    case 'editMessageCaption': boundedText(params, 'caption', 0, 1024); validateChatOrInline(params); break;
    case 'answerCallbackQuery': boundedText(params, 'text', 0, 200); boundedInt(params, 'cache_time', 0); break;
    case 'getUpdates': boundedInt(params, 'limit', 1, 100); boundedInt(params, 'timeout', 0); break;
    case 'setWebhook': {
      boundedInt(params, 'max_connections', 1, 100);
      if (params.url) {
        let url;
        try { url = new URL(params.url); } catch { throw new Error('Telegram setWebhook url must be a valid HTTPS URL'); }
        if (url.protocol !== 'https:' || !url.hostname) throw new Error('Telegram setWebhook url must be a valid HTTPS URL');
      }
      if (params.ip_address && isIP(params.ip_address) === 0) throw new Error('Telegram setWebhook ip_address must be a valid IP address');
      boundedText(params, 'secret_token', 1, 256);
      if ('secret_token' in params && !/^[A-Za-z0-9_-]+$/.test(params.secret_token)) throw new Error('Telegram setWebhook secret_token contains an unsupported character');
      break;
    }
    case 'sendMediaGroup': boundedCollection(params, 'media', 2, 10); validateMediaGroup(params); break;
    case 'answerInlineQuery': boundedCollection(params, 'results', 0, 50); boundedText(params, 'next_offset', 0, 64); break;
    case 'sendPoll': boundedText(params, 'question', 1, 300); boundedCollection(params, 'options', 2, 10); boundedText(params, 'explanation', 0, 200); boundedInt(params, 'open_period', 5, 600); break;
    case 'sendDice': if ('emoji' in params && !diceEmojis.has(params.emoji)) throw new Error('Telegram sendDice emoji must be one of 🎲, 🎯, 🏀, ⚽, 🎰, or 🏈'); break;
    case 'sendChatAction': if ('action' in params && !chatActions.has(params.action)) throw new Error(`Telegram sendChatAction action ${JSON.stringify(params.action)} is not supported`); break;
    case 'sendVideoNote': boundedInt(params, 'length', 1, 640); break;
    case 'setMyName': boundedText(params, 'name', 0, 64); break;
    case 'setMyDescription': boundedText(params, 'description', 0, 512); break;
    case 'setMyShortDescription': boundedText(params, 'short_description', 0, 120); break;
    case 'setChatTitle': boundedText(params, 'title', 1, 128); break;
    case 'setChatDescription': boundedText(params, 'description', 0, 255); break;
    case 'sendLocation': case 'editMessageLiveLocation':
      boundedNumber(params, 'latitude', -90, 90); boundedNumber(params, 'longitude', -180, 180);
      boundedNumber(params, 'horizontal_accuracy', 0, 1500); boundedInt(params, 'live_period', 60, 86400); break;
    case 'setMyCommands': boundedCollection(params, 'commands', 1, 100); validateCommands(params); break;
    case 'answerPreCheckoutQuery': case 'answerShippingQuery':
      if (String(params.ok).toLowerCase() === 'false' && (!params.error_message || !String(params.error_message).trim())) throw new Error(`Telegram ${canonicalMethod(method)} requires error_message when ok is false`);
      break;
    case 'editMessageReplyMarkup': validateChatOrInline(params); break;
  }
}

export class TelegramClient {
  constructor(token, { fetchImpl = globalThis.fetch, schema = null, fileRoot = process.cwd(), maxUploadBytes = 16 * 1024 * 1024, rateIntervalMs = 1000 / 30 } = {}) {
    if (!token) throw new Error('Telegram token is required');
    this.base = `https://api.telegram.org/bot${token}`; this.fetch = fetchImpl; this.schema = schema;
    this.fileRoot = resolve(fileRoot); this.maxUploadBytes = maxUploadBytes;
    if (!Number.isFinite(rateIntervalMs) || rateIntervalMs < 0) throw new RangeError('rateIntervalMs must be a non-negative finite number');
    this.rateIntervalMs = rateIntervalMs; this.lastRequestAt = 0; this.requestQueue = Promise.resolve();
    this.updateMode = 'unset';
    return new Proxy(this, { get: (target, property, receiver) => {
      if (typeof property === 'string' && !(property in target) && property !== 'then') return params => target.call(property, params);
      return Reflect.get(target, property, receiver);
    } });
  }
  async waitForRequestSlot() {
    const slot = this.requestQueue.then(async () => {
      const waitMs = this.rateIntervalMs - (Date.now() - this.lastRequestAt);
      if (this.lastRequestAt && waitMs > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, waitMs));
      this.lastRequestAt = Date.now();
    });
    this.requestQueue = slot.catch(() => {});
    await slot;
  }
  async call(method, params = {}) { return this.dispatch(method, params, 'json', false); }
  async callForm(method, params = {}) { return this.dispatch(method, params, 'form', false); }
  async callGet(method, params = {}) { return this.dispatch(method, params, 'get', false); }
  async callChecked(method, params = {}) { return this.dispatch(method, params, 'json', true); }
  async dispatch(method, params = {}, transport = 'json', requireSchema = false) {
    const canonical = canonicalMethod(method);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error(`Parameters for ${canonical} must be an object`);
    validateMethodParams(canonical, params);
    if (canonical === 'getUpdates' && this.updateMode === 'webhook') throw new Error('Telegram getUpdates cannot be used while a webhook is active; call deleteWebhook first');
    if (canonical === 'setWebhook' && this.updateMode === 'polling') throw new Error('Telegram setWebhook cannot be used after polling on this client; call deleteWebhook or create a new client');
    // Validate the wire representation so documented legacy Telegram object
    // aliases (request_user and KeyboardButtonRequestUser) are accepted at
    // the public boundary instead of being rejected before normalization.
    const transformed = normalizeObjectAliases(structuredClone(params));
    if (requireSchema && (!this.schema || typeof this.schema.validate !== 'function')) throw new Error('Telegram API schema catalog is required for callChecked');
    const check = this.schema?.validate(canonical, transformed);
    if (check && !check.ok) throw new Error(check.error);
    const attachments = new Map();
    const upload = async (value, key) => {
      if (typeof value !== 'string' || !['photo','document','video','audio','animation','voice','video_note','thumbnail','media'].includes(key)) return value;
      if (/^(https?:\/\/|attach:\/\/)/i.test(value) || !(/[\\/]/.test(value) || value.startsWith('.') || /\.[^./\\]+$/.test(value))) return value;
      const candidate = resolve(this.fileRoot, value);
      const actualRoot = await realpath(this.fileRoot);
      const actual = await realpath(candidate);
      const rel = relative(actualRoot, actual);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Local upload path escapes configured fileRoot');
      const info = await stat(actual);
      if (!info.isFile()) throw new Error('Local upload must be a regular file');
      if (info.size > this.maxUploadBytes) throw new Error(`Local upload exceeds ${this.maxUploadBytes} bytes`);
      const name = `file${attachments.size}`;
      attachments.set(name, { blob: new Blob([await readFile(actual)]), filename: basename(actual) });
      return `attach://${name}`;
    };
    for (const [key, value] of Object.entries(transformed)) {
      if (key === 'media' && Array.isArray(value)) {
        for (const item of value) item.media = await upload(item.media, 'media');
      } else transformed[key] = await upload(value, key);
    }
    let body, headers, url = `${this.base}/${canonical}`, requestMethod = 'POST';
    if (transport === 'get') {
      if (attachments.size) throw new Error('Local file uploads are not supported with GET requests');
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(transformed)) {
        if (value === undefined) continue;
        query.append(key, value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      url += `?${query}`;
      requestMethod = 'GET';
    } else if (attachments.size) {
      const form = new FormData();
      for (const [key, value] of Object.entries(transformed)) form.append(key, typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));
      for (const [name, attachment] of attachments) form.append(name, attachment.blob, attachment.filename);
      body = form; headers = undefined;
    } else if (transport === 'form') {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(transformed)) {
        if (value === undefined) continue;
        form.append(key, value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      body = form; headers = { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' };
    } else { body = JSON.stringify(transformed); headers = { 'content-type': 'application/json' }; }
    await this.waitForRequestSlot();
    const res = await this.fetch(url, { method: requestMethod, headers, body });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const e = new Error(data.description || `Telegram request failed: ${res.status}`);
      e.retryAfter = data.parameters?.retry_after;
      e.errorCode = data.error_code;
      e.parameters = data.parameters;
      throw e;
    }
    if (canonical === 'setWebhook') this.updateMode = 'webhook';
    if (canonical === 'getUpdates') this.updateMode = 'polling';
    if (canonical === 'deleteWebhook') this.updateMode = 'unset';
    return data.result;
  }
  resetUpdateMode() { this.updateMode = 'unset'; }
}

export { canonicalMethod };
import { realpath, stat, readFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
