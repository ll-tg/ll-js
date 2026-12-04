import { open, readFile, rename, mkdir, unlink, rmdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Binary framing bounds UTF-8 JSON payloads and permits validated tail repair.
export const MAX_JOURNAL_RECORD_BYTES = 8 * 1024 * 1024;
const LOCK_RETRIES = 100;
const FRAME_MAGIC = Buffer.from('LLQ1');
const LEASE_MAGIC = Buffer.from('LLL1');
function crc32(b) { let c=0xffffffff; for(const x of b){ c^=x; for(let i=0;i<8;i++) c=(c>>>1)^(c&1?0xedb88320:0); } return (c^0xffffffff)>>>0; }
function encodeRecord(record) { const p=Buffer.from(JSON.stringify(record)); if(p.length>MAX_JOURNAL_RECORD_BYTES) throw new RangeError(`journal record exceeds ${MAX_JOURNAL_RECORD_BYTES} bytes`); const b=Buffer.alloc(12+p.length); FRAME_MAGIC.copy(b); b.writeUInt32BE(p.length,4); p.copy(b,8); b.writeUInt32BE(crc32(p),8+p.length); return b; }
function encodeLease(pid,token) { const b=Buffer.alloc(28); LEASE_MAGIC.copy(b); b.writeUInt32BE(pid>>>0,4); Buffer.from(token.replaceAll('-',''),'hex').copy(b,8); b.writeUInt32BE(crc32(b.subarray(0,24)),24); return b; }
function decodeLease(b) { if(b.length!==28 || !b.subarray(0,4).equals(LEASE_MAGIC) || b.readUInt32BE(24)!==crc32(b.subarray(0,24))) throw new Error('invalid binary lease'); return {pid:b.readUInt32BE(4),token:b.subarray(8,24).toString('hex')}; }

async function withWriterLock(path, operation) {
  const lockPath = `${path}.writer-lock`;
  await ensure(path);
  const token = randomUUID();
  let lock;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    try {
      lock = await open(lockPath, 'wx', 0o600);
      await lock.writeFile(encodeLease(process.pid, token));
      await lock.sync();
      break;
    } catch (error) {
      if (lock) { await lock.close(); lock = undefined; await unlink(lockPath).catch(() => {}); }
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try { const owner = decodeLease(await readFile(lockPath)); process.kill(owner.pid, 0); }
      catch (readError) { stale = readError.code === 'ENOENT' || readError.code === 'ESRCH' || (!readError.code && readError.message === 'invalid binary lease'); if (readError.code === 'EPERM') stale = false; }
      if (stale) { await unlink(lockPath).catch(error => { if (error.code !== 'ENOENT') throw error; }); continue; }
      await delay(10);
    }
  }
  if (!lock) throw new Error(`timed out acquiring durable queue writer lock: ${lockPath}`);
  try { return await operation(); }
  finally {
    await lock.close();
    try { const owner = decodeLease(await readFile(lockPath)); if (owner.token === token.replaceAll('-', '')) await unlink(lockPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function acquireOwner(path) {
  const ownerPath = `${path}.owner-lease`;
  await ensure(path);
  const token = randomUUID();
  try {
    await mkdir(ownerPath, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = decodeLease(await readFile(`${ownerPath}/lease.bin`)); }
    catch { throw new Error(`durable queue spool already has an owner or an unreadable owner lease: ${ownerPath}`); }
    let alive = true;
    try { process.kill(owner.pid, 0); }
    catch (probeError) { if (probeError.code === 'ESRCH') alive = false; else if (probeError.code === 'EPERM') alive = true; else throw probeError; }
    if (alive) throw new Error(`durable queue spool already has active owner pid ${owner.pid}: ${ownerPath}`);
    await unlink(`${ownerPath}/lease.bin`).catch(e => { if (e.code !== 'ENOENT') throw e; });
    await rmdir(ownerPath).catch(e => { if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e; });
    return acquireOwner(path);
  }
  const ownerFile = `${ownerPath}/lease.bin`;
  try {
    const file = await open(ownerFile, 'wx', 0o600);
    try { await file.writeFile(encodeLease(process.pid, token)); await file.sync(); }
    finally { await file.close(); }
  } catch (error) {
    await rmdir(ownerPath).catch(() => {});
    throw error;
  }
  return async () => {
    try { const current = decodeLease(await readFile(ownerFile)); if (current.token === token.replaceAll('-', '')) { await unlink(ownerFile); await rmdir(ownerPath); } }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
}

async function ensure(path) {
  await mkdir(dirname(path), { recursive: true });
}

async function appendDurably(path, record) {
  const framed = encodeRecord(record);
  return withWriterLock(path, async () => {
    const file = await open(path, 'a');
    try { await file.writeFile(framed); await file.sync(); }
    finally { await file.close(); }
  });
}

function parseJournal(bytes) {
  const pending = new Map();
  const updateIds = new Set();
  let legacyId = 0;
  let validLength = 0;
  while (validLength < bytes.length) {
    const start = validLength; if (bytes.length-start<8 || !bytes.subarray(start,start+4).equals(FRAME_MAGIC)) break;
    const length=bytes.readUInt32BE(start+4); if(length>MAX_JOURNAL_RECORD_BYTES || bytes.length-start<12+length) break;
    const payload=bytes.subarray(start+8,start+8+length); if(bytes.readUInt32BE(start+8+length)!==crc32(payload)) break;
    let record; try { record=JSON.parse(payload.toString('utf8')); } catch { break; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) break;
    if (record.type === 'ack') {
      if (record.id === undefined) break;
      pending.delete(record.id);
    } else if (record.type === 'seen') {
      if (!Number.isSafeInteger(record.update_id)) break;
      updateIds.add(String(record.update_id));
    } else {
      if (record.id !== undefined && (typeof record.id !== 'string' && !Number.isSafeInteger(record.id))) break;
      const id = record.id ?? `legacy-${legacyId++}`;
      pending.set(id, { ...record, id });
      if (Number.isSafeInteger(record.update?.update_id)) updateIds.add(String(record.update.update_id));
    }
    validLength = start + 12 + length;
  }
  return { items: [...pending.values()], updateIds, validLength };
}

export class DurableQueue {
  constructor({ capacity = 1024, workers = 9, spoolPath = '', deadLetterPath = '', maxDeadLetterBytes = 0, maxRetries = 8, retryBaseMs = 1000, handler, metrics } = {}) {
    this.capacity = capacity;
    this.workerCount = workers;
    this.spoolPath = spoolPath;
    this.deadLetterPath = deadLetterPath;
    this.maxDeadLetterBytes = maxDeadLetterBytes;
    this.maxRetries = maxRetries;
    this.retryBaseMs = retryBaseMs;
    this.handler = handler;
    this.metrics = metrics;
    this.items = [];
    this.inflight = new Map();
    this.running = false;
    this.waiters = [];
    this.workers = [];
    this.nextId = 0;
    this.updateIds = new Set();
    this.enqueueTail = Promise.resolve();
    this.releaseOwner = null;
    this.ownerTail = Promise.resolve();
  }

  async open() {
    if (this.spoolPath && !this.releaseOwner) this.releaseOwner = await acquireOwner(this.spoolPath);
    return this;
  }

  async close() {
    if (this.running) throw new Error('cannot close a durable queue while it is running');
    await this.enqueueTail;
    if (this.releaseOwner) { const release = this.releaseOwner; this.releaseOwner = null; await release(); }
  }

  #withSpoolOwner(operation) {
    if (!this.spoolPath || this.releaseOwner) return operation();
    const run = this.ownerTail.then(async () => {
      if (this.releaseOwner) return operation();
      const release = await acquireOwner(this.spoolPath);
      try { return await operation(); } finally { await release(); }
    });
    this.ownerTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async restore() {
    if (!this.spoolPath) return;
    await this.#withSpoolOwner(() => withWriterLock(this.spoolPath, async () => {
      let text;
      try { text = await readFile(this.spoolPath); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      if (text.length && !text.subarray(0, 4).equals(FRAME_MAGIC)) throw new Error(`legacy or unknown durable queue format at ${this.spoolPath}; stop writers and migrate the existing JSONL records to binary LLQ1 frames before reopening (no data was changed)`);
      const restored = parseJournal(text);
      if (restored.validLength < text.length) {
        const journal = await open(this.spoolPath, 'r+');
        try { await journal.truncate(restored.validLength); await journal.sync(); }
        finally { await journal.close(); }
      }
      this.items = restored.items;
      this.updateIds = restored.updateIds;
      this.nextId = this.items.reduce((max, item) => typeof item.id === 'number' ? Math.max(max, item.id) : max, -1) + 1;
    }));
  }

  enqueue(update) {
    const operation = this.enqueueTail.then(async () => {
      const updateId = Number.isSafeInteger(update?.update_id) ? String(update.update_id) : null;
      if (updateId !== null && this.updateIds.has(updateId)) return true;
      if (this.items.length + this.inflight.size >= this.capacity) {
        this.metrics?.inc('lljs_queue_rejected_total');
        return false;
      }
      const item = { id: this.nextId++, update, attempts: 0, enqueuedAt: Date.now() };
      if (this.spoolPath) await this.#withSpoolOwner(() => appendDurably(this.spoolPath, item));
      this.items.push(item);
      if (updateId !== null) this.updateIds.add(updateId);
      this.metrics?.inc('lljs_updates_enqueued_total');
      this.#wake();
      return true;
    });
    this.enqueueTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #wake() {
    this.waiters.splice(0).forEach(resolve => resolve());
  }

  async start() {
    if (this.running) return;
    await this.open();
    this.running = true;
    this.workers = [];
    for (let i = 0; i < this.workerCount; i++) this.#worker();
  }

  async stop() {
    this.running = false;
    this.#wake();
    await Promise.all(this.workers);
    this.workers = [];
    await this.close();
  }

  async #next() {
    while (this.running && !this.items.length) await new Promise(resolve => this.waiters.push(resolve));
    return this.items.shift();
  }

  async #ack(id) {
    if (this.spoolPath) await appendDurably(this.spoolPath, { type: 'ack', id });
    this.inflight.delete(id);
  }

  async #worker() {
    const worker = (async () => {
      while (this.running) {
        const item = await this.#next();
        if (!item) continue;
        this.inflight.set(item.id, item);
        try {
          await this.handler(item.update);
          await this.#ack(item.id);
          this.metrics?.inc('lljs_updates_succeeded_total');
        } catch (error) {
          item.attempts++;
          if (item.attempts > this.maxRetries) {
            if (this.deadLetterPath) {
              try {
                const record = { ...item, error: String(error) };
                const framed = encodeRecord(record);
                await this.#withSpoolOwner(() => withWriterLock(this.deadLetterPath, async () => {
                  await ensure(this.deadLetterPath);
                  let existingBytes = 0;
                  try { existingBytes = (await stat(this.deadLetterPath)).size; }
                  catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
                  if (this.maxDeadLetterBytes > 0 && existingBytes + framed.length > this.maxDeadLetterBytes) {
                    throw new Error(`dead-letter queue exceeds configured ${this.maxDeadLetterBytes} byte limit`);
                  }
                  const file = await open(this.deadLetterPath, 'a');
                  try { await file.writeFile(framed); await file.sync(); } finally { await file.close(); }
                }));
                await this.#ack(item.id);
                this.metrics?.inc('lljs_updates_dead_lettered_total');
              } catch (deadLetterError) {
                this.metrics?.inc('lljs_dead_letter_write_errors_total');
                this.inflight.delete(item.id);
                await new Promise(resolve => setTimeout(resolve, Math.min(30000, this.retryBaseMs * 2 ** Math.min(item.attempts - 1, 6))));
                this.items.push(item);
              }
            } else {
              // Without durable dead-letter storage, do not convert a handler
              // rejection into a successful acknowledgement and data loss.
              item.attempts = 0;
              this.inflight.delete(item.id);
              await new Promise(resolve => setTimeout(resolve, Math.min(30000, this.retryBaseMs)));
              this.items.push(item);
            }
          } else {
            this.inflight.delete(item.id);
            await new Promise(resolve => setTimeout(resolve, Math.min(30000, this.retryBaseMs * 2 ** (item.attempts - 1))));
            // Keep the journal's pending item represented in memory even when stop()
            // was requested during backoff; compact() runs after workers settle.
            this.items.push(item);
          }
        }
      }
    })();
    this.workers.push(worker);
    await worker;
  }

  async compact() {
    if (!this.spoolPath) return;
    if (this.running) throw new Error('cannot compact while the durable queue is running');
    const operation = this.enqueueTail.then(() => this.#withSpoolOwner(() => withWriterLock(this.spoolPath, async () => {
      await ensure(this.spoolPath);
      const tmp = `${this.spoolPath}.${randomUUID()}.tmp`;
      let file;
      try {
        file = await open(tmp, 'wx');
        const records = [
          ...this.items.map(encodeRecord),
          ...[...this.inflight.values()].map(encodeRecord),
          ...[...this.updateIds].map(id => encodeRecord({ type: 'seen', update_id: Number(id) })),
        ];
        await file.writeFile(Buffer.concat(records));
        await file.sync();
        await file.close();
        file = undefined;
        await rename(tmp, this.spoolPath);
        const directory = await open(dirname(this.spoolPath), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      } finally {
        if (file) await file.close();
        await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    })));
    this.enqueueTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  get depth() {
    return this.items.length;
  }
}
