import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { httpGet, MAX_DECODED_BYTES, MAX_ENCODED_BYTES } from '../src/http.js';

let server: Server;
let base: string;
const seen: IncomingMessage[] = [];
let oversizedClosed = false;
// Concatenated gzip members: 1 MiB of zeros each, about 1 KB compressed, one more than the limit allows.
const gzipBomb = Buffer.concat(Array(MAX_DECODED_BYTES / 2 ** 20 + 1).fill(gzipSync(Buffer.alloc(2 ** 20))));
const oversizedChunk = Buffer.alloc(1024 * 1024, 1);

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
  '/declared-too-big': (_req, res) => {
    res.writeHead(200, { 'content-length': String(MAX_ENCODED_BYTES + 1) });
    res.flushHeaders();
  },
  '/streamed-too-big': (_req, res) => {
    res.on('close', () => {
      oversizedClosed = true;
    });
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const pump = () => {
      if (res.destroyed) return;
      if (res.write(oversizedChunk)) setImmediate(pump);
      else res.once('drain', pump);
    };
    pump();
  },
  '/gzip-bomb': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(gzipBomb);
  },
  '/deflate': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'deflate' });
    res.end('not supported');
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

  it('keeps credentials on same-origin redirects and strips them across origins (including A -> B -> A)', async () => {
    let secondSeen: IncomingMessage | undefined;
    let bounceSeen: IncomingMessage | undefined;
    const second = createServer((req, res) => {
      secondSeen = req;
      if (req.url === '/bounce') {
        res.writeHead(302, { location: `${base}/json` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => second.listen(0, '127.0.0.1', resolve));
    const otherBase = `http://127.0.0.1:${(second.address() as AddressInfo).port}`;
    routes['/cross-origin'] = (_req, res) => {
      res.writeHead(302, { location: `${otherBase}/target` });
      res.end();
    };
    routes['/bounce-back'] = (_req, res) => {
      res.writeHead(302, { location: `${otherBase}/bounce` });
      res.end();
    };
    try {
      // Same-origin redirect keeps Authorization.
      const sameHeaders = { Authorization: 'Bearer SAME_ORIGIN', 'user-agent': 'pkgsniff-test' };
      await httpGet(`${base}/moved`, { headers: sameHeaders });
      expect(seen.at(-1)!.headers.authorization).toBe('Bearer SAME_ORIGIN');

      // Cross-origin redirect (different port) strips sensitive headers without mutating caller headers.
      const crossHeaders = {
        Authorization: 'Bearer SECRET_TOKEN',
        'Proxy-Authorization': 'Basic c2VjcmV0',
        Cookie: 'sid=secret',
        Accept: 'application/json',
      };
      await httpGet(`${base}/cross-origin`, { headers: crossHeaders });
      expect(secondSeen?.headers.authorization).toBeUndefined();
      expect(secondSeen?.headers['proxy-authorization']).toBeUndefined();
      expect(secondSeen?.headers.cookie).toBeUndefined();
      expect(secondSeen?.headers.accept).toBe('application/json');
      expect(crossHeaders.Authorization).toBe('Bearer SECRET_TOKEN');

      // A -> B -> A must not restore stripped credentials on the return to A.
      await httpGet(`${base}/bounce-back`, { headers: { authorization: 'Bearer SECRET_TOKEN' } });
      bounceSeen = seen.at(-1);
      expect(bounceSeen?.url).toBe('/json');
      expect(bounceSeen?.headers.authorization).toBeUndefined();
    } finally {
      delete routes['/cross-origin'];
      delete routes['/bounce-back'];
      second.closeAllConnections();
      await new Promise((resolve) => second.close(resolve));
    }
  });

  it('does not follow a redirect from HTTPS to plain HTTP', async () => {
    // A fake HTTPS answer (no certificate needed): 302 to the plain-HTTP test server.
    const request = vi.spyOn(https, 'request').mockImplementation(((_url: URL, _opts: unknown, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => callback({ statusCode: 302, headers: { location: `${base}/json` }, resume: () => undefined });
      return req;
    }) as never);
    try {
      await expect(httpGet('https://registry.example/pkg')).rejects.toThrow('refused a redirect from HTTPS to http (registry.example)');
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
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

  it('rejects oversized bodies from Content-Length or while streaming and destroys the connection', async () => {
    const declared = await httpGet(`${base}/declared-too-big`);
    await expect(declared.text()).rejects.toThrow('response is too large');

    const streamed = await httpGet(`${base}/streamed-too-big`);
    await expect(streamed.text()).rejects.toThrow('response is too large');
    await expect.poll(() => oversizedClosed, { timeout: 2_000 }).toBe(true);
  });

  it('rejects a small compressed body that expands past the decompressed limit', async () => {
    expect(gzipBomb.length).toBeLessThan(MAX_ENCODED_BYTES);
    const res = await httpGet(`${base}/gzip-bomb`);
    await expect(res.text()).rejects.toThrow('decompressed response is too large');
  }, 60_000); // decompresses 256 MB: about 1 s alone, several with the whole suite running

  it('refuses content encodings other than gzip, brotli and identity', async () => {
    const res = await httpGet(`${base}/deflate`);
    await expect(res.text()).rejects.toThrow('unsupported content encoding "deflate"');
  });

  it('refuses other URL schemes', async () => {
    await expect(httpGet('file:///etc/passwd')).rejects.toThrow('Unsupported URL');
  });
});
