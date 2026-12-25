// node --test compat/server.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const ERR = { result: 'GetHeadersError', message: 'state restoration or OTP generation failed' };
let replies = [], bodies = [];
const backend = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  bodies.push(b);
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(replies.length > 1 ? replies.shift() : replies[0]));
});
await new Promise((r) => backend.listen(0, '127.0.0.1', r));
process.env.BACKEND = `http://127.0.0.1:${backend.address().port}`;
const { default: proxy } = await import('./server.mjs');
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${proxy.address().port}`;
test.after(() => { proxy.close(); backend.close(); });

async function getHeaders(r, identifier = Buffer.alloc(16, 1).toString('base64')) {
  replies = r; bodies = [];
  return (await fetch(`${url}/v3/get_headers`, { method: 'POST', body: JSON.stringify({ identifier, adi_pb: 'AA==' }) })).json();
}

test('persistent restore error tells the client to reprovision', async () => {
  const out = await getHeaders([ERR]);
  assert.equal(out.result, 'GetHeadersError');
  assert.match(out.message, /-45061/);
  assert.equal(bodies.length, 2);
});
test('transient restore error is retried and hidden', async () => {
  const ok = { result: 'Headers', 'X-Apple-I-MD': 'x' };
  assert.deepEqual(await getHeaders([ERR, ok]), ok);
});
test('other errors and success pass through once', async () => {
  for (const msg of [{ result: 'GetHeadersError', message: 'invalid identifier or state' }, { result: 'Headers' }]) {
    assert.deepEqual(await getHeaders([msg]), msg);
    assert.equal(bodies.length, 1);
  }
});
test('hex identifier is normalized', async () => {
  const hex = '00112233445566778899aabbccddeeff';
  await getHeaders([{ result: 'Headers' }], hex);
  assert.equal(JSON.parse(bodies[0]).identifier, Buffer.from(hex, 'base64').subarray(0, 16).toString('base64'));
});
