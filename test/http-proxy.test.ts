// Its own file: http.ts reads the proxy variables once, at its first request.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpGet } from '../src/http.js';

const NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'];
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const proxied: string[] = [];
let proxy: Server;
let target: Server;

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

beforeAll(async () => {
  // A proxy for plain HTTP gets the whole URL in the request line and answers itself here.
  proxy = createServer((req, res) => {
    proxied.push(req.url ?? '');
    res.end('{"via":"proxy"}');
  });
  target = createServer((_req, res) => res.end('{"via":"direct"}'));
  const proxyPort = await listen(proxy);
  await listen(target);
  for (const name of NAMES) delete process.env[name];
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.NO_PROXY = 'localhost';
});

afterAll(async () => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await Promise.all([proxy, target].map((s) => new Promise((resolve) => s.close(resolve))));
});

describe('a company proxy', () => {
  it('sends requests through HTTP_PROXY', async () => {
    const res = await httpGet('http://registry.invalid/left-pad');
    expect(await res.json()).toEqual({ via: 'proxy' });
    expect(proxied).toEqual(['http://registry.invalid/left-pad']);
  });

  it('connects directly to hosts NO_PROXY names', async () => {
    const res = await httpGet(`http://localhost:${(target.address() as AddressInfo).port}/left-pad`);
    expect(await res.json()).toEqual({ via: 'direct' });
    expect(proxied).toHaveLength(1);
  });
});
