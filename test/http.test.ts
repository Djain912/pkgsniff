import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpGet } from '../src/http.js';

let server: Server;
let base: string;
const seen: IncomingMessage[] = [];

const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  '/json': (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', etag: '"e1"' });
    res.end('{"a":1}');
  },
  '/gzip': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(gzipSync('﻿hello gzip'));
  },
  '/br': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'br' });
    res.end(brotliCompressSync('hello brotli'));
  },
  '/bytes': (_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from([0, 1, 2, 250, 255]));
  },
  '/moved': (_req, res) => {
    res.writeHead(301, { location: '/json' });
    res.end();
  },
  '/loop': (_req, res) => {
    res.writeHead(302, { location: '/loop' });
    res.end();
  },
  '/missing': (_req, res) => {
    res.writeHead(404);
    res.end('nope');
  },
  '/hang': () => {},
  '/half': (_req, res) => {
    res.writeHead(200, { 'content-length': '100' });
    res.write('only part');
  },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req);
    (routes[req.url ?? ''] ?? routes['/missing']!)(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe('httpGet', () => {
  it('reads a JSON answer, its status and headers, and sends the headers given', async () => {
    const res = await httpGet(`${base}/json`, { headers: { 'user-agent': 'pkgsniff-test', accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get('ETag')).toBe('"e1"');
    expect(res.headers.get('x-none')).toBeNull();
    expect(await res.json()).toEqual({ a: 1 });
    const req = seen.at(-1)!;
    expect(req.headers['user-agent']).toBe('pkgsniff-test');
    expect(req.headers['accept-encoding']).toBe('gzip, br');
  });

  it('decodes gzip and brotli bodies, and drops a byte-order mark from text', async () => {
    expect(await (await httpGet(`${base}/gzip`)).text()).toBe('hello gzip');
    expect(await (await httpGet(`${base}/br`)).text()).toBe('hello brotli');
  });

  it('returns bytes unchanged', async () => {
    const body = await (await httpGet(`${base}/bytes`)).arrayBuffer();
    expect([...new Uint8Array(body)]).toEqual([0, 1, 2, 250, 255]);
  });

  it('follows redirects, but not forever', async () => {
    expect(await (await httpGet(`${base}/moved`)).json()).toEqual({ a: 1 });
    await expect(httpGet(`${base}/loop`)).rejects.toThrow('too many redirects');
  });

  it('returns error statuses instead of throwing', async () => {
    const res = await httpGet(`${base}/missing`);
    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
  });

  it('rejects with the signal reason when a request times out, before or during the body', async () => {
    await expect(httpGet(`${base}/hang`, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: 'TimeoutError' });
    const res = await httpGet(`${base}/half`, { signal: AbortSignal.timeout(100) });
    await expect(res.text()).rejects.toMatchObject({ name: 'TimeoutError' });
    const stopped = new AbortController();
    stopped.abort();
    await expect(httpGet(`${base}/json`, { signal: stopped.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses other URL schemes', async () => {
    await expect(httpGet('file:///etc/passwd')).rejects.toThrow('Unsupported URL');
  });
});
