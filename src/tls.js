import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

export function createTlsServer(runtime, { cert, key, ca, requestCert = Boolean(ca), rejectUnauthorized = Boolean(ca) } = {}) {
  if (!cert || !key) throw new Error('TLS cert and key are required');
  const options = { cert: readFileSync(cert), key: readFileSync(key), requestCert, rejectUnauthorized };
  if (ca) options.ca = readFileSync(ca);
  return createServer(options, (req, res) => runtime.handleRequest?.(req, res));
}
