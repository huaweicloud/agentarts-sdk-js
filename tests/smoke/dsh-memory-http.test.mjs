// Run against the built SDK and plugin under each supported Node runtime.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

test('DSH memory works with the host fetch dispatcher and refuses redirects', async (t) => {
  // Initialize Node's built-in dispatcher before the SDK imports npm undici.
  await fetch('data:,init');
  const { AgentArtsMemoryClient } =
    await import('../../packages/dsh-agentarts-memory/dist/shared/agentarts-memory-client.js');
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body });
    if (requests.length === 2) {
      res.writeHead(307, { Location: '/unexpected' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"records":[]}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const client = new AgentArtsMemoryClient(
    new URL(`http://127.0.0.1:${server.address().port}`),
    'test-space',
    { getCredentials: async () => ({ authType: 'API_KEY', apiKey: 'fixture' }) },
  );
  const query = { query: 'local check' };
  assert.deepEqual(await client.searchMemories(query), { records: [] });
  assert.deepEqual(requests[0], {
    path: '/v1/core/spaces/test-space/memories/search',
    body: JSON.stringify(query),
  });
  await assert.rejects(client.searchMemories(query), { status: 307 });
  assert.equal(requests.length, 2);
});
