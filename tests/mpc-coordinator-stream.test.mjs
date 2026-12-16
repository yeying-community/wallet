import test from 'node:test';
import assert from 'node:assert/strict';
import { MpcCoordinatorClient } from '../js/background/mpc-coordinator-client.js';

const client = () => new MpcCoordinatorClient({ endpoint: 'http://127.0.0.1:8100' });
const flush = () => new Promise(resolve => setImmediate(resolve));

function streamingResponse(signal, status = 200) {
  return new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
    }
  }), { status });
}

test('SSE opening deadline aborts a queued connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  const opening = client().openSessionStream('s', { token: 'token' });
  const rejected = assert.rejects(opening, { name: 'AbortError' });
  t.mock.timers.tick(8000);
  await rejected;
  assert.equal(signal.aborted, true);
});

test('SSE error response body remains subject to the opening deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return streamingResponse(signal, 503);
  });
  const opening = client().openSessionStream('s', { token: 'token' });
  const rejected = assert.rejects(opening, { name: 'AbortError' });
  await flush();
  t.mock.timers.tick(8000);
  await rejected;
  assert.equal(signal.aborted, true);
});

test('established SSE survives the opening deadline and closes on caller abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const errors = [];
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return streamingResponse(signal);
  });
  const stream = await client().openSessionStream('s', { token: 'token', signal: controller.signal, onError: e => errors.push(e) });
  t.mock.timers.tick(16000);
  assert.equal(signal.aborted, false);
  controller.abort();
  await flush();
  assert.equal(signal.aborted, true);
  assert.deepEqual(errors, []);
  stream.close();
});

test('caller abort also cancels an SSE connection before response headers arrive', async t => {
  const controller = new AbortController();
  let signal;
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  const opening = client().openSessionStream('s', { token: 'token', signal: controller.signal });
  const rejected = assert.rejects(opening, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(signal.aborted, true);
});

test('message discovery forwards its caller cancellation signal', async t => {
  const controller = new AbortController();
  let received;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    received = options.signal;
    return new Response('{"messages":[]}');
  });
  await client().fetchMessages('s', { signal: controller.signal });
  assert.equal(received, controller.signal);
});
