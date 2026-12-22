import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const response = { '200': { description: 'Success', content: { 'application/json': { schema: { type: 'object' } } } } };
const spec = {
  openapi: '3.1.0',
  info: { title: 'Tembo Public API', version: 'test' },
  paths: {
    '/v1/jobs/{jobId}/wait': {
      get: {
        operationId: 'waitForJob',
        parameters: [
          { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'timeoutSeconds', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 240, default: 50 } },
        ],
        responses: response,
      },
    },
  },
};

/** An API whose waits stay open until the test answers them. */
const api = createServer((request, reply) => {
  if (request.url === '/auth/context') return void reply.setHeader('Content-Type', 'application/json').end(JSON.stringify({ userId: 'user_a', organizationId: 'org_a' }));
  api.emit('held', request, reply);
});
let app: Awaited<ReturnType<typeof createApp>>;

before(async () => {
  await once(api.listen(0, '127.0.0.1'), 'listening');
  const config = loadConfig({ MCP_PUBLIC_URL: 'http://localhost:3000/mcp', TEMBO_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` });
  app = await createApp(config, JSON.stringify(spec));
});
after(() => { api.closeAllConnections(); api.close(); });

async function startWait(args: Record<string, unknown>, signal?: AbortSignal) {
  const held = once(api, 'held') as Promise<[IncomingMessage, ServerResponse]>;
  const call = Promise.resolve(app.request('/mcp', {
    method: 'POST',
    signal,
    headers: { Authorization: 'Bearer api-key', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'wait-for-job' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait-for-job', arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }),
  }));
  const [request, reply] = await held;
  return { call, request, reply };
}

describe('operations that hold their request open', () => {
  it('outlast the 30 second limit of ordinary requests', async () => {
    const { call, request, reply } = await startWait({ jobId: 'job-1', timeoutSeconds: 40 });
    assert.equal(request.url, '/v1/jobs/job-1/wait?timeoutSeconds=40');
    await new Promise((resolve) => setTimeout(resolve, 31_000));
    reply.setHeader('Content-Type', 'application/json').end(JSON.stringify({ outcome: 'finished' }));
    const { result } = await (await call).json();
    assert.deepEqual(result.structuredContent, { data: { outcome: 'finished' } });
  });

  it('end upstream when the caller disconnects', async () => {
    const caller = new AbortController();
    const { call, reply } = await startWait({ jobId: 'job-1' }, caller.signal);
    const closed = once(reply, 'close', { signal: AbortSignal.timeout(5_000) });
    caller.abort();
    await closed;
    await call.catch(() => undefined);
  });
});
