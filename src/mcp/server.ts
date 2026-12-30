// "pkgsniff mcp": a Model Context Protocol server on stdin and stdout, so agents in Cursor,
// VS Code, Windsurf, Claude Desktop and other MCP clients can check packages before they add
// them. Written without the MCP SDK, so pkgsniff keeps its single dependency.
//
// It speaks both eras of the protocol: clients that open with "initialize" (protocol
// versions 2024-11-05 to 2025-11-25) and clients that send the protocol version with every
// request instead (2026-07-28).

import { createInterface } from 'node:readline';
import { format } from 'node:util';
import { VERSION } from '../version.js';

export const MODERN_VERSIONS: readonly string[] = ['2026-07-28'];
export const LEGACY_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_VERSION = -32022;

/** The tool list rarely changes within a version: clients may keep it for a day. */
const LIST_TTL_MS = 86_400_000;

export interface ToolResult {
  /** What the model reads. */
  text: string;
  /** The same result as data, for clients that use it. */
  structured?: Record<string, unknown>;
  /** The tool could not do its job (bad arguments, a registry that didn't answer). A blocked package is not an error. */
  isError?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

type Id = string | number;
type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v));

const reply = (id: Id | null, result: Json): Json => ({ jsonrpc: '2.0', id, result });
const failure = (id: Id | null, code: number, message: string, data?: unknown): Json => ({
  jsonrpc: '2.0',
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

const MAX_CANCELLED = 1_000;

export class McpServer {
  private readonly cancelled = new Set<Id>();
  private readonly info = { name: 'pkgsniff', title: 'pkgsniff', version: VERSION, websiteUrl: 'https://djain912.github.io/pkgsniff/' };

  constructor(
    private readonly tools: readonly Tool[],
    private readonly instructions: string,
  ) {}

  /** Answers one line of input: a response, a batch of responses, or nothing (notifications, responses). */
  async handleLine(line: string): Promise<Json | Json[] | undefined> {
    let message: unknown;
    try {
      message = JSON.parse(line.replace(/^﻿/, ''));
    } catch {
      return failure(null, PARSE_ERROR, 'Parse error: each line must be one JSON-RPC message.');
    }
    // Batches were allowed by protocol version 2025-03-26 only; they still get answers.
    if (Array.isArray(message)) {
      if (message.length === 0) return failure(null, INVALID_REQUEST, 'Invalid request: empty batch.');
      const answers = (await Promise.all(message.map((m) => this.handle(m)))).filter((a): a is Json => a !== undefined);
      return answers.length > 0 ? answers : undefined;
    }
    return this.handle(message);
  }

  /** Answers one message; undefined for notifications, responses and cancelled requests. */
  async handle(message: unknown): Promise<Json | undefined> {
    if (!isObject(message)) return failure(null, INVALID_REQUEST, 'Invalid request: expected a JSON object.');
    const hasId = 'id' in message;
    if (message.jsonrpc !== '2.0' || (typeof message.method !== 'string' && !('result' in message) && !('error' in message))) {
      return failure(hasId && isId(message.id) ? message.id : null, INVALID_REQUEST, 'Invalid request: not a JSON-RPC 2.0 message.');
    }
    // Responses: this server sends no requests, so there is nothing to match them to.
    if (typeof message.method !== 'string') return undefined;
    const params = isObject(message.params) ? message.params : {};
    if (!hasId) {
      if (message.method === 'notifications/cancelled' && isId(params.requestId)) {
        if (this.cancelled.size >= MAX_CANCELLED) {
          const oldest = this.cancelled.values().next().value;
          if (oldest !== undefined) this.cancelled.delete(oldest);
        }
        this.cancelled.add(params.requestId);
      }
      return undefined;
    }
    if (!isId(message.id)) return failure(null, INVALID_REQUEST, 'Invalid request: the id must be a string or an integer.');
    const id = message.id;
    let answer: Json;
    try {
      answer = await this.request(id, message.method, params);
    } catch (e) {
      answer = failure(id, INTERNAL_ERROR, `Internal error: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (this.cancelled.delete(id)) return undefined;
    return answer;
  }

  private async request(id: Id, method: string, params: Json): Promise<Json> {
    if (method === 'initialize') return this.initialize(id, params);

    // 2026-07-28: every request names the protocol version and the client's capabilities.
    const meta = isObject(params._meta) ? params._meta : {};
    const modern = META_VERSION in meta || method === 'server/discover';
    if (modern) {
      const version = meta[META_VERSION];
      if (typeof version !== 'string') return failure(id, INVALID_PARAMS, `Invalid params: _meta "${META_VERSION}" is required.`);
      if (!MODERN_VERSIONS.includes(version)) {
        return failure(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', {
          supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
          requested: version,
        });
      }
      if (!isObject(meta[META_CAPABILITIES])) {
        return failure(id, INVALID_PARAMS, `Invalid params: _meta "${META_CAPABILITIES}" is required.`);
      }
    }
    // Fields every 2026-07-28 result carries.
    const extra = (more: Json = {}): Json =>
      modern ? { resultType: 'complete', ...more, _meta: { [META_SERVER]: { name: this.info.name, version: this.info.version } } } : {};

    switch (method) {
      case 'server/discover':
        return reply(id, {
          supportedVersions: [...MODERN_VERSIONS],
          capabilities: { tools: {} },
          instructions: this.instructions,
          ...extra({ ttlMs: LIST_TTL_MS, cacheScope: 'public' }),
        });
      case 'ping':
        return reply(id, extra());
      case 'tools/list':
        return reply(id, {
          tools: this.tools.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: { title: t.title, ...t.annotations } } : {}),
          })),
          ...extra({ ttlMs: LIST_TTL_MS, cacheScope: 'public' }),
        });
      case 'tools/call':
        return this.call(id, params, extra);
      default:
        return failure(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  /** Protocol versions up to 2025-11-25: answer with the client's version when it is one of ours, else our newest. */
  private initialize(id: Id, params: Json): Json {
    const asked = params.protocolVersion;
    const version = typeof asked === 'string' && LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0]!;
    return reply(id, {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: this.info,
      instructions: this.instructions,
    });
  }

  private async call(id: Id, params: Json, extra: (more?: Json) => Json): Promise<Json> {
    const name = params.name;
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return failure(id, INVALID_PARAMS, `Unknown tool: ${String(name)}`);
    let result: ToolResult;
    if (params.arguments !== undefined && !isObject(params.arguments)) {
      result = { text: 'pkgsniff: the arguments must be an object.', isError: true };
    } else {
      try {
        result = await tool.run(isObject(params.arguments) ? params.arguments : {});
      } catch (e) {
        // Wrong arguments and unreachable registries are told to the model, which can fix or retry them.
        result = { text: `pkgsniff: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    }
    return reply(id, {
      content: [{ type: 'text', text: result.text }],
      ...(result.structured ? { structuredContent: result.structured } : {}),
      isError: result.isError === true,
      ...extra(),
    });
  }
}

/**
 * Serves until stdin closes. Requests are answered as they finish, so a slow registry
 * doesn't hold up a quick tools/list. Only protocol messages go to stdout.
 */
export async function serveStdio(server: McpServer, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const toStderr = (...args: unknown[]) => process.stderr.write(`${format(...args)}\n`);
  console.log = console.info = console.warn = console.debug = toStderr;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const answered: Promise<void> = server.handleLine(line).then((answer) => {
      if (answer !== undefined) output.write(`${JSON.stringify(answer)}\n`);
    });
    pending.add(answered);
    void answered.finally(() => pending.delete(answered));
  }
  // stdin closed: answer the requests still running before the process exits.
  await Promise.allSettled([...pending]);
}
