import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import handler from '../api/[...all].js';

test('vercel catch-all handler answers /api/state', async t => {
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = 'http://127.0.0.1:' + server.address().port;
  const res = await fetch(base + '/api/state');
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.ok(json.data);
  assert.ok(Array.isArray(json.data.channels));
});

test('vercel catch-all handler handles path without /api prefix', async t => {
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = 'http://127.0.0.1:' + server.address().port;
  const res = await fetch(base + '/state');
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.ok(json.data);
});
