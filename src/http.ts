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

/**
 * Behind a company proxy, requests go through HTTPS_PROXY or HTTP_PROXY, minding NO_PROXY: Node
 * 22.21+ and 24.5+ read them for an agent given proxyEnv (older ones ignore it and connect
 * directly). With none set, the global agent is used, as before. The options are the global agent's.
 */
let proxyAgents: Record<string, http.Agent> | undefined;
function agentFor(protocol: string): http.Agent | undefined {
  const proxyVar = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].find((name) => process.env[name]);
  if (proxyVar === undefined) return undefined;
  if (!proxyAgents && !honoursProxyEnv()) {
    // Otherwise every lookup fails behind the proxy and the packages are blocked with no hint why.
    process.stderr.write(`pkgsniff: ${proxyVar} is set, but Node.js ${process.versions.node} ignores it, so pkgsniff connects directly. Behind a proxy, use Node.js 22.21+ or 24.5+.\n`);
  }
  const options = { keepAlive: true, scheduling: 'lifo', timeout: 5000, proxyEnv: process.env } as const;
  proxyAgents ??= { 'http:': new http.Agent(options), 'https:': new https.Agent(options) };
  return proxyAgents[protocol];
}

/** Whether this Node.js reads the proxy variables for an agent given proxyEnv: 22.21+ and 24.5+. */
export function honoursProxyEnv(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
}

const MAX_REDIRECTS = 10;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Credentials never follow a redirect to another origin (scheme, host or port). */
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

function redirectInit(init: HttpInit, from: URL, to: URL): HttpInit {
  if (from.origin === to.origin || !init.headers) return init;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) headers[key] = value;
  }
  return { ...init, headers };
}
/** Largest body accepted off the wire, before decompression. Large enough for the 9 MB `windows` crate. */
export const MAX_ENCODED_BYTES = 32 * 1024 * 1024;
/** Largest body accepted after decompression: stops decompression bombs, not big packages (`renovate`'s npm document was 75 MB in 2026). */
export const MAX_DECODED_BYTES = 256 * 1024 * 1024;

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
    const req = client.request(url, { method, headers, signal, agent: agentFor(url.protocol) }, (res) => {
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
        // A registry answer that came over HTTPS must not continue over plain HTTP, where anyone on the path can change it.
        if (url.protocol === 'https:' && next.protocol !== 'https:') {
          return reject(new Error(`refused a redirect from HTTPS to ${next.protocol.replace(/:$/, '')} (${url.host})`));
        }
        get(next, redirectInit(init, url, next), redirects + 1).then(resolve, reject);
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
    const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
    if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip' && encoding !== 'x-gzip' && encoding !== 'br') {
      res.destroy();
      reject(new Error(`unsupported content encoding "${encoding}"`));
      return;
    }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_ENCODED_BYTES) {
      res.destroy();
      reject(new Error(`response is too large (Content-Length ${declared} exceeds ${MAX_ENCODED_BYTES} bytes)`));
      return;
    }

    let settled = false;
    let encodedBytes = 0;
    let decodedBytes = 0;
    const chunks: Buffer[] = [];
    let stream: Readable = res;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      if (!res.destroyed) res.destroy();
      if (stream !== res && !stream.destroyed) stream.destroy();
      reject(signal?.aborted ? signal.reason : err);
    };

    if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(createGunzip());
    else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());

    res.on('data', (chunk: Buffer) => {
      if (settled) return;
      encodedBytes += chunk.length;
      if (encodedBytes > MAX_ENCODED_BYTES) {
        fail(new Error(`response is too large (more than ${MAX_ENCODED_BYTES} bytes)`));
      }
    });
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      decodedBytes += chunk.length;
      if (decodedBytes > MAX_DECODED_BYTES) {
        fail(new Error(`decompressed response is too large (more than ${MAX_DECODED_BYTES} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, decodedBytes));
    });
    stream.on('error', fail);
    if (stream !== res) res.on('error', fail); // pipe() doesn't pass errors on
    res.on('close', () => {
      if (!res.complete) fail(new Error('the connection closed before the whole answer arrived'));
    });
  });
}
