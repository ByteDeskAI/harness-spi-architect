// Thin node:http adapter hosting the portable Web-Standard Fetch catalog handler locally (`harness-spi serve`).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFsCatalogStore, handleCatalogRequest, type CatalogStore } from './handler.mts';
import { WritableFsCatalogStore } from './writable-store.mts';

const DEFAULT_CATALOG_DIR = path.resolve(fileURLToPath(new URL('../dist/catalog', import.meta.url)));

export interface StartCatalogServerOptions {
  readonly catalogDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly writable?: boolean;
  readonly dataDir?: string;
  readonly adminToken?: string;
}

export interface StartedCatalogServer {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wellKnownUrl: string;
  readonly writable: boolean;
  readonly store: CatalogStore | WritableFsCatalogStore;
  close(): Promise<void>;
}

function readNodeRequestBody(req: http.IncomingMessage): Promise<string | undefined> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export function startCatalogServer({
  catalogDir = DEFAULT_CATALOG_DIR,
  host = '127.0.0.1',
  port = 4173,
  writable = false,
  dataDir,
  adminToken,
}: StartCatalogServerOptions = {}): Promise<StartedCatalogServer> {
  const store: CatalogStore | WritableFsCatalogStore = writable
    ? new WritableFsCatalogStore({
        dataDir: dataDir ?? catalogDir,
        adminToken,
        baseUrl: `http://${host}:${port}`,
      })
    : createFsCatalogStore(catalogDir);

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${host}:${port}`}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const body = await readNodeRequestBody(req);
      const webReq = new Request(`${origin}${req.url || '/'}`, {
        method: req.method || 'GET',
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const webRes = await handleCatalogRequest(webReq, store, { writable, adminToken });
      const headerObj: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        headerObj[k] = v;
      });
      res.writeHead(webRes.status, headerObj);
      if (req.method === 'HEAD' || webRes.status === 304 || webRes.status === 204) {
        res.end();
        return;
      }
      const text = await webRes.text();
      res.end(text);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: actualPort,
        baseUrl: `http://${host}:${actualPort}`,
        wellKnownUrl: `http://${host}:${actualPort}/.well-known/harness-spi.json`,
        writable,
        store,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
