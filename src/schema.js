export const SCHEMA_URL = 'https://raw.githubusercontent.com/ll-tg/api/main/api.min.json';
export const SCHEMA_TIMEOUT_MS = 15_000;
export const SCHEMA_MAX_BYTES = 8 * 1024 * 1024;
const SCHEMA_MAX_METHODS = 1_000;
const SCHEMA_MAX_PARAMETERS = 128;

/** Fetch the authoritative Telegram schema; it is intentionally never persisted locally. */
export async function fetchSchema(url = SCHEMA_URL, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new Error('Telegram API schema requires a runtime with fetch support');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${SCHEMA_TIMEOUT_MS}ms`)), SCHEMA_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? 'unknown'}${res?.statusText ? ` ${res.statusText}` : ''}`);
    const declaredLength = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > SCHEMA_MAX_BYTES) throw new Error(`schema exceeds ${SCHEMA_MAX_BYTES} byte limit`);
    let schema;
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (new TextEncoder().encode(text).byteLength > SCHEMA_MAX_BYTES) throw new Error(`schema exceeds ${SCHEMA_MAX_BYTES} byte limit`);
      schema = JSON.parse(text);
    } else schema = await res.json();
    return new ApiSchema(schema);
  } catch (error) {
    const reason = error?.name === 'AbortError' || controller.signal.aborted ? `request timed out or was aborted (${error.message})` : error.message;
    throw new Error(`Telegram API schema is unavailable; canonical method-free routes require internet access: ${reason}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function isRequired(parameter) {
  return parameter.required === true || parameter.required === 'true' || parameter.is_required === true || parameter.optional === false;
}

export class ApiSchema {
  constructor(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Telegram API schema must be a JSON object');
    if (typeof raw.version !== 'string' || !raw.version.trim()) throw new TypeError('Telegram API schema is missing its version string');
    const sourceMethods = raw.methods;
    if (!Array.isArray(sourceMethods) && (!sourceMethods || typeof sourceMethods !== 'object' || Array.isArray(sourceMethods))) {
      throw new TypeError(`Telegram API schema ${raw.version} has no valid methods catalog`);
    }
    this.raw = raw;
    this.version = raw.version;
    this.methods = new Map();
    const methods = Array.isArray(sourceMethods)
      ? sourceMethods.map((method, index) => [method?.name, method, index])
      : Object.entries(sourceMethods).map(([name, method]) => [method?.name || name, method, name]);
    if (methods.length > SCHEMA_MAX_METHODS) throw new TypeError(`Telegram API schema ${raw.version} exceeds ${SCHEMA_MAX_METHODS} methods`);
    for (const [name, method, key] of methods) {
      if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(name) || !method || typeof method !== 'object') {
        throw new TypeError(`Telegram API schema ${raw.version} has an invalid method entry at ${String(key)}`);
      }
      const parameters = method.parameters ?? method.params ?? method.fields ?? [];
      if (!Array.isArray(parameters) || parameters.length > SCHEMA_MAX_PARAMETERS || parameters.some(parameter => !parameter || typeof parameter.name !== 'string' || !parameter.name || (parameter.types !== undefined && !Array.isArray(parameter.types)))) {
        throw new TypeError(`Telegram API schema ${raw.version} has invalid parameters for ${name}`);
      }
      this.methods.set(name, { ...method, name, parameters });
    }
    if (!this.methods.size) throw new TypeError(`Telegram API schema ${raw.version} has an empty methods catalog`);
  }

  hasMethod(name) {
    return this.methods.has(name);
  }

  validate(name, params = {}) {
    const method = this.methods.get(name);
    if (!method) return { ok: false, error: `Unknown Telegram method in Telegram Bot API ${this.version}: ${name}` };
    if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, error: `Parameters for ${name} must be an object` };
    const parameters = method.parameters;
    const allowed = new Set(parameters.map(parameter => parameter.name));
    const unknown = Object.keys(params).filter(key => !allowed.has(key));
    if (unknown.length) return { ok: false, error: `Unknown parameter(s) for ${name}: ${unknown.join(', ')}` };
    // Inherited values are not serialized by JSON.stringify and cannot satisfy
    // a required Telegram parameter; only own input fields count here.
    const missing = parameters.filter(isRequired).map(parameter => parameter.name).filter(name => !Object.hasOwn(params, name));
    if (missing.length) return { ok: false, error: `Missing required parameter(s) for ${name}: ${missing.join(', ')}` };
    for (const parameter of parameters) {
      if (!Object.hasOwn(params, parameter.name) || !Array.isArray(parameter.types) || params[parameter.name] === null) continue;
      const value = params[parameter.name];
      if (typeof value === 'string' && /^\{[^{}]+\}$/.test(value)) continue;
      const compatible = parameter.types.some(type => {
        const normalized = String(type).toLowerCase();
        if (normalized.includes('array of')) return Array.isArray(value);
        if (normalized === 'string' || normalized === 'inputfile') return typeof value === 'string';
        if (normalized === 'integer') return Number.isInteger(value);
        if (normalized === 'float') return typeof value === 'number' && Number.isFinite(value);
        if (normalized === 'boolean') return typeof value === 'boolean';
        if (normalized === 'true') return value === true;
        return true;
      });
      if (!compatible) return { ok: false, error: `Invalid type for ${name}.${parameter.name}; expected ${parameter.types.join(' or ')}` };
    }
    return { ok: true };
  }
}
