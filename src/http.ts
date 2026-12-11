// A small GET client on node:https, used instead of Node's built-in fetch. On Windows fetch
// costs a command-line tool dearly: its first call blocks for 60–85 ms while it sets itself
// up, and after an HTTPS request the process takes about 200 ms more to exit. node:https
// has neither cost, which roughly halves the time of a check that has to ask a registry.
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip } from 'node:zlib';

/** The part of a fetch Response that pkgsniff reads. */
export interface HttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface HttpInit {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** A GET request. fetch itself fits this too (the tests pass a mock of it). */
export type HttpGet = (url: string, init: HttpInit) => Promise<HttpResponse>;

/** A POST with a JSON body (OSV.dev's query API). */
export type HttpPost = (url: string, body: string, init: HttpInit) => Promise<HttpResponse>;

const MAX_REDIRECTS = 10;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** GET with redirects followed and gzip or brotli bodies decoded, like fetch. Rejects with the signal's reason when aborted. */
export function httpGet(url: string, init: HttpInit = {}): Promise<HttpResponse> {
  return get(new URL(url), init, 0);
}

/** POST a JSON body. Redirects aren't followed (a POST API doesn't send them). */
export function httpPost(url: string, body: string, init: HttpInit = {}): Promise<HttpResponse> {
  return get(new URL(url), init, MAX_REDIRECTS, body);
}

function get(url: URL, init: HttpInit, redirects: number, body?: string): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const { signal } = init;
    if (signal?.aborted) return reject(signal.reason);
    const client = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : undefined;
    if (!client) return reject(new TypeError(`Unsupported URL: ${url.href}`));
    const fail = (err: unknown) => reject(signal?.aborted ? signal.reason : err);

    const headers: Record<string, string> = { 'accept-encoding': 'gzip, br', ...init.headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    const method = body === undefined ? 'GET' : 'POST';
    const req = client.request(url, { method, headers, signal }, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (body === undefined && REDIRECTS.has(status) && location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error(`too many redirects from ${url.host}`));
        let next: URL;
        try {
          next = new URL(location, url);
        } catch (err) {
          return reject(err);
        }
        get(next, init, redirects + 1).then(resolve, reject);
        return;
      }
      resolve(toResponse(res, status, signal));
    });
    req.on('error', fail);
    req.end(body);
  });
}

function toResponse(res: IncomingMessage, status: number, signal: AbortSignal | undefined): HttpResponse {
  let body: Promise<Buffer> | undefined;
  const bytes = () => (body ??= readBody(res, signal));
  const text = async () => new TextDecoder().decode(await bytes()); // drops a byte-order mark, as fetch does
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const value = res.headers[name.toLowerCase()];
        return value === undefined ? null : Array.isArray(value) ? value.join(', ') : String(value);
      },
    },
    text,
    json: async () => JSON.parse(await text()) as unknown,
    async arrayBuffer() {
      const b = await bytes();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}

function readBody(res: IncomingMessage, signal: AbortSignal | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fail = (err: unknown) => reject(signal?.aborted ? signal.reason : err);
    const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
    let stream: Readable = res;
    if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(createGunzip());
    else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());
    else if (encoding !== '' && encoding !== 'identity') {
      res.resume();
      return reject(new Error(`unsupported content encoding "${encoding}"`));
    }
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', fail);
    if (stream !== res) res.on('error', fail); // pipe() doesn't pass errors on
    res.on('close', () => {
      if (!res.complete) fail(new Error('the connection closed before the whole answer arrived'));
    });
  });
}
