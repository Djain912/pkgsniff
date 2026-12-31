import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { trustProjectConfig } from '../src/config.js';
import { parseArgs } from '../src/args.js';
import { LEGACY_VERSIONS, McpServer, serveStdio, type Tool } from '../src/mcp/server.js';
import { createServer, TOOLS } from '../src/mcp/tools.js';

const echo: Tool = {
  name: 'echo',
  title: 'Echo',
  description: 'Says it back',
  inputSchema: { type: 'object', properties: { say: { type: 'string' } } },
  annotations: { readOnlyHint: true },
  async run(args) {
    if (args.say === 'boom') throw new Error('the registry did not answer');
    if (args.say === 'slow') await new Promise((r) => setTimeout(r, 150));
    return { text: `you said ${String(args.say)}`, structured: { said: args.say } };
  },
};

const server = () => new McpServer([echo], 'Use echo.');
const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const req = (id: number | string, method: string, params?: object) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

describe('MCP server: protocol versions up to 2025-11-25 (initialize)', () => {
  it('answers initialize with the version the client asked for when it knows it', async () => {
    for (const version of LEGACY_VERSIONS) {
      const a = (await server().handle(req(1, 'initialize', { protocolVersion: version, capabilities: {} }))) as any;
      expect(a.result.protocolVersion).toBe(version);
      expect(a.result.capabilities).toEqual({ tools: {} });
      expect(a.result.serverInfo.name).toBe('pkgsniff');
      expect(a.result.instructions).toBe('Use echo.');
    }
  });

  it('answers an unknown version with its newest one', async () => {
    const a = (await server().handle(req(1, 'initialize', { protocolVersion: '2099-01-01' }))) as any;
    expect(a.result.protocolVersion).toBe('2025-11-25');
  });

  it('lists and calls tools without the 2026 fields', async () => {
    const s = server();
    const list = (await s.handle(req(2, 'tools/list'))) as any;
    expect(list.result.tools).toEqual([
      { name: 'echo', title: 'Echo', description: 'Says it back', inputSchema: echo.inputSchema, annotations: { title: 'Echo', readOnlyHint: true } },
    ]);
    expect(list.result.resultType).toBeUndefined();
    const call = (await s.handle(req(3, 'tools/call', { name: 'echo', arguments: { say: 'hi' } }))) as any;
    expect(call.result).toEqual({ content: [{ type: 'text', text: 'you said hi' }], structuredContent: { said: 'hi' }, isError: false });
  });

  it('answers ping', async () => {
    expect(await server().handle(req('p', 'ping'))).toEqual({ jsonrpc: '2.0', id: 'p', result: {} });
  });
});

describe('MCP server: protocol version 2026-07-28 (no initialize)', () => {
  it('answers server/discover', async () => {
    const a = (await server().handle(req('d', 'server/discover', { _meta: modernMeta }))) as any;
    expect(a.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: { tools: {} },
      instructions: 'Use echo.',
      cacheScope: 'public',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'pkgsniff' } },
    });
    expect(a.result.ttlMs).toBeGreaterThan(0);
  });

  it('refuses a version it does not know, listing the ones it does', async () => {
    const a = (await server().handle(
      req(1, 'tools/list', { _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }),
    )) as any;
    expect(a.error.code).toBe(-32022);
    expect(a.error.data.requested).toBe('2030-01-01');
    expect(a.error.data.supported).toEqual(['2026-07-28', ...LEGACY_VERSIONS]);
  });

  it('requires the client capabilities on every request', async () => {
    const a = (await server().handle(req(1, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }))) as any;
    expect(a.error.code).toBe(-32602);
    const d = (await server().handle(req(2, 'server/discover', {}))) as any;
    expect(d.error.code).toBe(-32602);
  });

  it('adds resultType and serverInfo to tool results', async () => {
    const s = server();
    const list = (await s.handle(req(1, 'tools/list', { _meta: modernMeta }))) as any;
    expect(list.result.resultType).toBe('complete');
    expect(list.result.tools).toHaveLength(1);
    const call = (await s.handle(req(2, 'tools/call', { name: 'echo', arguments: { say: 'yo' }, _meta: modernMeta }))) as any;
    expect(call.result).toMatchObject({ resultType: 'complete', isError: false, content: [{ type: 'text', text: 'you said yo' }] });
    expect(call.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('pkgsniff');
  });
});

describe('MCP server: errors and odd messages', () => {
  it('reports an unknown tool as invalid params, and a failing tool as a tool error', async () => {
    const s = server();
    expect(((await s.handle(req(1, 'tools/call', { name: 'nope' }))) as any).error.code).toBe(-32602);
    const failed = (await s.handle(req(2, 'tools/call', { name: 'echo', arguments: { say: 'boom' } }))) as any;
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0].text).toBe('pkgsniff: the registry did not answer');
    const bad = (await s.handle(req(3, 'tools/call', { name: 'echo', arguments: ['x'] }))) as any;
    expect(bad.result.isError).toBe(true);
  });

  it('answers unknown methods, bad JSON, bad ids and batches', async () => {
    const s = server();
    expect(((await s.handle(req(1, 'resources/list'))) as any).error.code).toBe(-32601);
    expect(await s.handleLine('{not json')).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await s.handle({ jsonrpc: '2.0', id: null, method: 'ping' })).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await s.handle({ id: 1, method: 'ping' })).toMatchObject({ id: 1, error: { code: -32600 } });
    const batch = (await s.handleLine(JSON.stringify([req(1, 'ping'), { jsonrpc: '2.0', method: 'notifications/initialized' }, req(2, 'ping')]))) as any[];
    expect(batch.map((a) => a.id)).toEqual([1, 2]);
  });

  it('sends nothing back for notifications, responses, or a request the client cancelled', async () => {
    const s = server();
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await s.handle({ jsonrpc: '2.0', id: 9, result: {} })).toBeUndefined();
    const pending = s.handle(req(7, 'tools/call', { name: 'echo', arguments: { say: 'slow' } }));
    await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
    expect(await pending).toBeUndefined();
  });

  it('keeps the cancelled-id set bounded: the oldest ids drop out first', async () => {
    const s = server();
    for (let id = 1; id <= 1001; id++) {
      await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    }
    // 1 was evicted, so its answer is sent; 1001 is still cancelled.
    expect(await s.handle(req(1, 'ping'))).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(await s.handle(req(1001, 'ping'))).toBeUndefined();
  });

  it('writes one JSON message per line on stdout, and answers requests still running when stdin closes', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (chunk) => (written += chunk));
    const done = serveStdio(server(), input, output);
    input.write(`${JSON.stringify(req(1, 'ping'))}\r\n\n`);
    input.write(`﻿${JSON.stringify(req(2, 'tools/call', { name: 'echo', arguments: { say: 'a\nb' } }))}\n`);
    input.write(`${JSON.stringify(req(3, 'tools/call', { name: 'echo', arguments: { say: 'slow' } }))}\n`);
    input.end();
    await done;
    const lines = written.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => JSON.parse(l).id).sort()).toEqual([1, 2, 3]);
  });
});

describe('pkgsniff mcp tools', () => {
  const call = (name: string, args: object) => createServer().handle(req(1, 'tools/call', { name, arguments: args })) as Promise<any>;

  it('offers check_packages, audit_lockfiles and list_checks, all read-only', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['check_packages', 'audit_lockfiles', 'list_checks']);
    for (const t of TOOLS) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.inputSchema.type).toBe('object');
    }
  });

  it('tells the model what is wrong with its arguments', async () => {
    expect((await call('check_packages', { ecosystem: 'nuget', packages: ['Newtonsoft.Json'] })).result).toMatchObject({ isError: true });
    expect((await call('check_packages', { ecosystem: 'npm', packages: [] })).result.content[0].text).toMatch(/at least one/);
    expect((await call('check_packages', { ecosystem: 'npm', packages: ['zod'], projectDir: path.join(tmpdir(), 'no-such-folder-x') })).result.content[0].text).toMatch(
      /is not a folder/,
    );
    expect((await call('audit_lockfiles', { projectDir: mkdtempSync(path.join(tmpdir(), 'pkgsniff-mcp-')) })).result).toMatchObject({ isError: true });
  });

  it("lists the checks with the project's own settings", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-mcp-'));
    writeFileSync(path.join(dir, '.pkgsniff.json'), JSON.stringify({ checks: { vulnerabilities: true, popularity: false } }));
    vi.stubEnv('PKGSNIFF_CONFIG', path.join(dir, 'user', 'config.json'));
    trustProjectConfig(path.join(dir, '.pkgsniff.json'));
    const r = (await call('list_checks', { projectDir: dir })).result;
    vi.unstubAllEnvs();
    expect(r.isError).toBe(false);
    expect(r.content[0].text).toMatch(/pkgsniff checks: \d+ of \d+ on/);
    const byId = Object.fromEntries(r.structuredContent.checks.map((c: { id: string; on: boolean }) => [c.id, c.on]));
    expect(byId.vulnerabilities).toBe(true);
    expect(byId.popularity).toBe(false);
  });

  it('is started by "pkgsniff mcp", which takes no arguments', () => {
    expect(parseArgs(['mcp'])).toEqual({ command: 'mcp' });
    expect(() => parseArgs(['mcp', '--port', '3000'])).toThrow(/an MCP server on stdin and stdout/);
    expect(parseArgs(['mcp', 'check'])).toMatchObject({ command: 'mcp-check' });
  });
});
