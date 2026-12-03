import { readFile } from 'node:fs/promises';

export const defaults = { host:'127.0.0.1', port:8080, mode:'webhook', webhookPath:'/telegram/webhook', workers:9, queueCapacity:1024, spoolPath:'', deadLetterPath:'', maxRetries:8, retryBaseMs:1000, pollingLimit:100, pollingTimeoutSeconds:25, pollingOffsetPath:'.runtime/offset', webhookSecret:process.env.TELEGRAM_WEBHOOK_SECRET||'', token:process.env.TELEGRAM_BOT_TOKEN||'', fileRoot:process.cwd(), maxUploadBytes:16*1024*1024, healthPath:'/healthz', readyPath:'/readyz', metricsPath:'/metrics', tlsCert:'', tlsKey:'', tlsCa:'', features:{}, rateLimit:null, policy:null };
const configNames = { queue_spool_path:'spoolPath', spool_path:'spoolPath', dead_letter_path:'deadLetterPath', max_retries:'maxRetries', retry_base_seconds:'retryBaseSeconds', retry_base_ms:'retryBaseMs', polling_limit:'pollingLimit', polling_timeout_seconds:'pollingTimeoutSeconds', polling_offset_path:'pollingOffsetPath', webhook_path:'webhookPath', webhook_secret:'webhookSecret', file_root:'fileRoot', max_upload_bytes:'maxUploadBytes', health_path:'healthPath', ready_path:'readyPath', metrics_path:'metricsPath', tls_cert:'tlsCert', cert:'tlsCert', tls_key:'tlsKey', key:'tlsKey', tls_ca:'tlsCa', ca:'tlsCa', queue_capacity:'queueCapacity' };
const fields = new Set([...Object.keys(defaults), 'retryBaseSeconds', 'telegram', ...Object.keys(configNames)]);
const numeric = new Set(['port','workers','queueCapacity','maxRetries','retryBaseMs','pollingLimit','pollingTimeoutSeconds','maxUploadBytes']);
const strings = new Set(['host','mode','webhookPath','spoolPath','deadLetterPath','pollingOffsetPath','webhookSecret','token','fileRoot','healthPath','readyPath','metricsPath','tlsCert','tlsKey','tlsCa']);
function validate(config) {
  for (const [key, value] of Object.entries(config)) {
    if (!fields.has(key)) throw new TypeError(`Unknown configuration field: ${key}`);
    const target = configNames[key] || key;
    if (numeric.has(target) && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError(`${key} must be a non-negative integer`);
    if (strings.has(target) && typeof value !== 'string') throw new TypeError(`${key} must be a string`);
    if (key === 'features' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new TypeError('features must be a table/object');
    if (key === 'policy' && value !== null && (!value || typeof value !== 'object' || Array.isArray(value))) throw new TypeError('policy must be a policy object');
    if (key === 'telegram' && value !== null && typeof value !== 'object') throw new TypeError('telegram must be a client object');
    if (key === 'rateLimit' && value !== null && (!value || typeof value !== 'object' || !Number.isSafeInteger(value.limit) || value.limit < 0 || !Number.isSafeInteger(value.windowMs) || value.windowMs <= 0)) throw new TypeError('rateLimit requires non-negative integer limit and positive integer windowMs');
  }
  const c = { ...defaults, ...config, workers:9 };
  if (c.port > 65535) throw new TypeError('port must be between 0 and 65535');
  if (!['webhook','polling'].includes(c.mode)) throw new TypeError('mode must be webhook or polling');
  if (c.pollingLimit > 100 || c.pollingTimeoutSeconds > 60) throw new TypeError('pollingLimit must be 0..100 and pollingTimeoutSeconds must be 0..60');
  return c;
}
export function loadConfig(overrides={}) { return validate(overrides); }
function tomlValue(source, lineNo) {
  const value = source.trim();
  if (value.startsWith('"')) { try { const parsed=JSON.parse(value); if(typeof parsed!=='string') throw Error(); return parsed; } catch { throw new SyntaxError(`Invalid TOML string on line ${lineNo}`); } }
  if (value.startsWith("'")) { if (!/^'[^'\n]*'$/.test(value)) throw new SyntaxError(`Invalid TOML literal string on line ${lineNo}`); return value.slice(1,-1); }
  if (value === 'true' || value === 'false') return value === 'true';
  if (/^[+-]?(?:0|[1-9][0-9_]*)(?:\.[0-9_]+)?$/.test(value)) { const n=Number(value.replaceAll('_','')); if (!Number.isFinite(n)) throw new SyntaxError(`Invalid number on line ${lineNo}`); return n; }
  if (value.startsWith('[') && value.endsWith(']')) return value.slice(1,-1).trim() ? value.slice(1,-1).split(',').map(x=>tomlValue(x.trim(),lineNo)) : [];
  throw new SyntaxError(`Unsupported or invalid TOML value on line ${lineNo}`);
}
export async function loadConfigFile(path) {
  const raw=await readFile(path,'utf8'); const out={}; let section='';
  for (const [index, original] of raw.split(/\r?\n/).entries()) {
    let line=original.trim(); if (!line || line.startsWith('#')) continue;
    const table=line.match(/^\[([A-Za-z_][\w]*)\]$/);
    if(table) { section=table[1]; if(section !== 'telegram' && section !== 'runtime') throw new TypeError(`Unknown configuration table: ${section}`); continue; }
    if(line.startsWith('[')) throw new SyntaxError(`Invalid TOML table on line ${index+1}`);
    let quote='', cut=line.length;
    for(let i=0;i<line.length;i++){ const ch=line[i]; if(quote){ if(ch===quote && (quote==='\'' || line[i-1]!=='\\')) quote=''; } else if(ch==='"'||ch==="'") quote=ch; else if(ch==='#'){cut=i;break;} }
    line=line.slice(0,cut).trim(); const match=line.match(/^([A-Za-z_][\w]*)\s*=\s*(.*?)\s*$/);
    if(!match) throw new SyntaxError(`Invalid TOML assignment on line ${index+1}`);
    const sourceName=match[1], qualified=section ? `${section}.${sourceName}` : sourceName;
    const aliases={ 'telegram.token':'token','telegram.mode':'mode','telegram.webhook_path':'webhookPath','telegram.polling_limit':'pollingLimit','telegram.polling_timeout_seconds':'pollingTimeoutSeconds','telegram.polling_offset_path':'pollingOffsetPath','runtime.max_retries':'maxRetries','runtime.retry_base_seconds':'retryBaseSeconds','runtime.dead_letter_path':'deadLetterPath','runtime.metrics_path':'metricsPath' };
    const name=aliases[qualified] || configNames[sourceName] || sourceName;
    if(!fields.has(name) || Object.hasOwn(out,name)) throw new TypeError(Object.hasOwn(out,name) ? `Duplicate configuration field: ${name}` : `Unknown configuration field: ${qualified}`);
    const value=tomlValue(match[2],index+1);
    if(name==='retryBaseSeconds') out.retryBaseMs=value*1000;
    else out[name]=value;
  }
  return loadConfig(out);
}
