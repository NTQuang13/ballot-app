'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { io } = require('socket.io-client');
const { createApp, collectVotes } = require('../server');

test('collects counts without treating unknown options as results', () => {
  assert.deepEqual(collectVotes([{ vote: 'a', count: '2' }, { vote: 'c', count: '8' }]), { a: 2, b: 0 });
});

test('reports DB failure, retries, and streams fresh results after recovery', async (t) => {
  const pool = new EventEmitter();
  let fail = true;
  pool.query = async () => {
    if (fail) throw new Error('DB unavailable');
    return { rows: [{ vote: 'b', count: '3' }] };
  };
  pool.end = async () => {};
  const service = createApp({ pool, logger: { error() {} }, pollInterval: 20 });
  const address = await service.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  t.after(() => service.stop());
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await fetch(url + '/readyz')).status, 503);
  assert.equal((await fetch(url + '/')).status, 200);
  assert.equal((await fetch(url + '/socket.io/socket.io.js')).status, 200);
  const socket = io(url, { transports: ['websocket'], autoConnect: false });
  t.after(() => socket.close());
  const options = once(socket, 'poll-options', { signal: AbortSignal.timeout(3000) });
  socket.connect();
  assert.deepEqual((await options)[0], { a: 'Male', b: 'Female' });
  fail = false;
  const [scores] = await once(socket, 'scores', { signal: AbortSignal.timeout(3000) });
  assert.deepEqual(JSON.parse(scores), { a: 0, b: 3 });
  assert.equal((await fetch(url + '/readyz')).status, 200);
  fail = true;
  const unavailable = once(socket, 'results-unavailable', { signal: AbortSignal.timeout(3000) });
  pool.emit('error', new Error('connection closed'));
  await unavailable;
  assert.equal((await fetch(url + '/readyz')).status, 503);
});
