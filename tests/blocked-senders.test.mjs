import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const execFileAsync = promisify(execFile);
const cliBin = fileURLToPath(new URL('../bin/mailly.mjs', import.meta.url));

test('blocking posts the sender, and removing resolves the sender to its id', async (t) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : undefined });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true,
      blocked_senders: [{ id: 'blk_1', sender: 'example.com', kind: 'domain', created_at: 1 }],
      blocked_sender: { id: 'blk_2', sender: 'spam@example.com', kind: 'address', created_at: 1 },
      moved_count: 2,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const run = (args) => execFileAsync(process.execPath, [cliBin, '--api-key', 'sk_test', '--base-url', `http://127.0.0.1:${server.address().port}`, ...args, '--json']);

  await run(['inbox', 'blocked', 'add', 'spam@example.com', '--yes']);
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/inbox/blocked-senders', body: { sender: 'spam@example.com' } });

  await run(['inbox', 'blocked', 'remove', '@Example.com', '--yes']);
  assert.deepEqual(requests.slice(-2).map(({ method, url }) => [method, url]), [
    ['GET', '/inbox/blocked-senders'],
    ['DELETE', '/inbox/blocked-senders/blk_1'],
  ]);
  await assert.rejects(run(['inbox', 'blocked', 'remove', 'other.com', '--yes']));
});
