import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const execFileAsync = promisify(execFile);
const cliBin = fileURLToPath(new URL('../bin/mailly.mjs', import.meta.url));

async function mockApi(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : undefined });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true,
      rule: { id: 'frule_1', address_id: null, address: null, name: null, to: [{ address: 'me@example.com', status: 'pending' }], filters: {}, include_lists: false, enabled: true },
      destination: { id: 'fdst_1', address: 'me@example.com', status: 'pending' },
      delivery: { id: 'fdel_1', status: 'sent', destination: 'me@example.com' },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const run = (args) => execFileAsync(process.execPath, [cliBin, '--api-key', 'sk_test', '--base-url', `http://127.0.0.1:${server.address().port}`, ...args, '--json']);
  return { requests, run };
}

test('forwarding rule options become API fields, and destinations and retries reach their routes', async (t) => {
  const { requests, run } = await mockApi(t);
  await run(['forwarding', 'add', '--address-id', 'adr_1', '--to', 'me@example.com,ops@example.com', '--subject-include', 'invoice', '--include-lists']);
  assert.deepEqual(requests.at(-1), {
    method: 'POST', url: '/inbox/forwarding/rules',
    body: { address_id: 'adr_1', to: ['me@example.com', 'ops@example.com'], filters: { subjectInclude: ['invoice'] }, include_lists: true },
  });

  await run(['forwarding', 'update', 'frule_1', '--all', '--clear-filters', '--disable']);
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: '/inbox/forwarding/rules/frule_1', body: { address_id: null, filters: null, enabled: false } });

  await run(['forwarding', 'destinations', 'resend', 'fdst_1']);
  assert.equal(requests.at(-1).url, '/inbox/forwarding/destinations/fdst_1/resend-verification');
  await run(['forwarding', 'deliveries', '--failed', '--limit', '10']);
  assert.equal(requests.at(-1).url, '/inbox/forwarding/deliveries?status=failed&limit=10');
  await run(['forwarding', 'retry', 'fdel_1']);
  assert.deepEqual([requests.at(-1).method, requests.at(-1).url], ['POST', '/inbox/forwarding/deliveries/fdel_1/retry']);
});
