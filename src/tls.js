import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';

export function createTlsServer(runtime, { cert, key, ca, requestCert = Boolean(ca), rejectUnauthorized = Boolean(ca) } = {}) {
  if (!cert || !key) throw new Error('TLS cert and key are required');
  const options = { cert: readFileSync(cert), key: readFileSync(key), requestCert, rejectUnauthorized };
  if (ca) options.ca = readFileSync(ca);
  return createServer(options, (req, res) => runtime.handleRequest?.(req, res));
}

/** Reload changed certificate/key files without replacing the active context on a bad update. */
export async function watchTlsFiles(server, { cert, key, ca, intervalMs = 30_000, onError = () => {} } = {}) {
  if (!server || typeof server.setSecureContext !== 'function') throw new TypeError('server must support setSecureContext()');
  if (!cert || !key) throw new TypeError('TLS cert and key paths are required');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError('TLS reload interval must be a positive integer');
  const signature = async () => {
    const [certInfo, keyInfo, caInfo] = await Promise.all([
      stat(cert), stat(key), ca ? stat(ca) : Promise.resolve(null),
    ]);
    return [certInfo.mtimeMs, certInfo.size, keyInfo.mtimeMs, keyInfo.size, caInfo?.mtimeMs ?? 0, caInfo?.size ?? 0].join(':');
  };
  let current = await signature();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const next = await signature();
      if (next === current) return;
      const [certPem, keyPem, caPem] = await Promise.all([readFile(cert), readFile(key), ca ? readFile(ca) : Promise.resolve(undefined)]);
      const options = { cert: certPem, key: keyPem };
      if (caPem) options.ca = caPem;
      server.setSecureContext(options);
      current = next;
    } catch (error) {
      try { onError(error); } catch {}
    } finally {
      checking = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
