#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadConfigFile } from '../config.js';
import { BotRuntime } from '../runtime.js';
import { fetchSchema } from '../schema.js';
import { TelegramClient } from '../telegram.js';
import { action, send } from '../shortcuts.js';
import { looksLikeDsl, parseDsl, registerDsl } from '../dsl.js';

const args = process.argv.slice(2);
const value = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

if (args.includes('--help')) {
  console.log('Usage: ll-js [source.js|source.mjs] [--config file] [--mode webhook|polling] [--port 8080] [--allow-block lang:name]');
  process.exit(0);
}

const valueOptions = new Set(['--config', '--mode', '--port', '--allow-block']);
const entrypoint = args.find((arg, index) => !arg.startsWith('-') && !valueOptions.has(args[index - 1])) || 'main.js';
if (!['.js', '.mjs'].includes(extname(entrypoint))) throw new Error(`Unsupported source extension: ${entrypoint}; use .js or .mjs`);
const configFile = value('--config');
const base = configFile ? await loadConfigFile(configFile) : loadConfig();
const config = { ...base };
if (value('--mode')) config.mode = value('--mode');
if (value('--port')) config.port = Number(value('--port'));
if (!config.token) throw new Error('Set TELEGRAM_BOT_TOKEN or telegram token configuration');

const schema = await fetchSchema();
config.telegram = new TelegramClient(config.token, { schema, fileRoot: config.fileRoot, maxUploadBytes: config.maxUploadBytes });
const framework = { BotRuntime, TelegramClient, fetchSchema, loadConfig, loadConfigFile, action, send };
Object.assign(globalThis, { lazygram: framework });

const entryFile = pathToFileURL(resolve(entrypoint));
const source = await readFile(entryFile, 'utf8');
let register;
if (looksLikeDsl(source)) {
  const program = parseDsl(source, { schema });
  const permissions = args.flatMap((arg, index) => arg === '--allow-block' && args[index + 1] ? [args[index + 1]] : []);
  register = runtime => registerDsl(runtime, program, { permissions });
} else {
  const bot = await import(entryFile);
  if (typeof bot.register !== 'function') throw new Error(`${entrypoint} must export register(runtime, telegram), or contain canonical lazygram DSL`);
  register = (runtime, telegram) => bot.register(runtime, telegram);
}
const runtime = new BotRuntime(config);
register(runtime, config.telegram);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => runtime.stop().then(() => process.exit(0)));
await runtime.start();
console.log(`ll-js listening on http://${config.host}:${config.port}`);
