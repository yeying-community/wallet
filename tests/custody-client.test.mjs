import test from 'node:test';
import assert from 'node:assert/strict';
import { CustodyClient } from '../js/background/custody-client.js';

test('deleteSecret requires an ID and version before resolving credentials or sending a request', async () => {
  const client = new CustodyClient({ getToken: () => assert.fail('must reject before requesting a token') });
  await assert.rejects(client.deleteSecret(' ', 'v1'), /钱包标识不能为空/);
  await assert.rejects(client.deleteSecret('one'), /CUSTODY_RECORD_CONFLICT/);
  await assert.rejects(client.deleteSecret('one', '  '), /CUSTODY_RECORD_CONFLICT/);
});

test('deleteSecret sends the expected cloud version in the DELETE body', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ code: 0, data: { deleted: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const client = new CustodyClient({ endpoint: 'https://custody.example', getToken: async () => 'test-token' });
    await client.deleteSecret('wallet/one', '2026-09-12T11:30:48.788Z');

    assert.equal(request.url, 'https://custody.example/api/v1/public/custody/secrets/wallet%2Fone');
    assert.equal(request.options.method, 'DELETE');
    assert.deepEqual(JSON.parse(request.options.body), { expectedUpdatedAt: '2026-09-12T11:30:48.788Z' });
    assert.equal(request.options.headers.Authorization, 'Bearer test-token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
