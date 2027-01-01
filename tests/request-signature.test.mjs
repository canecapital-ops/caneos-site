import test, { beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import verify, { clearVerifyRateLimits } from '../netlify/functions/key-verify.mjs';
import { parseUpdatePublicKey } from '../netlify/lib/request-signature.mjs';
import { setJSON, clearMemoryStores } from '../netlify/lib/store.mjs';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.NODE_ENV = 'test';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519');
const rawKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
const der = publicKey.export({ format: 'der', type: 'spki' });
const pem = publicKey.export({ format: 'pem', type: 'spki' });
const hash = 'a'.repeat(64);
const body = JSON.stringify({ key_sha256: hash });
const now = 1798761600; // 2027-01-01T00:00:00Z
const saved = {
  secret: process.env.CANEOS_KEY_VERIFY_SECRET,
  pub: process.env.CANEOS_UPDATE_PUBLIC_KEY,
};

beforeEach(async () => {
  clearMemoryStores();
  clearVerifyRateLimits();
  mock.method(Date, 'now', () => now * 1000);
  process.env.CANEOS_KEY_VERIFY_SECRET = 'unit-test-verify-secret';
  process.env.CANEOS_UPDATE_PUBLIC_KEY = rawKey.toString('base64');
  await setJSON('keys', hash, {
    tier: 'entrepreneur', access: 'full', status: 'active',
    paid_through: '2027-12-31T00:00:00Z', addons: [],
  });
});
afterEach(() => {
  mock.restoreAll();
  if (saved.secret === undefined) delete process.env.CANEOS_KEY_VERIFY_SECRET;
  else process.env.CANEOS_KEY_VERIFY_SECRET = saved.secret;
  if (saved.pub === undefined) delete process.env.CANEOS_UPDATE_PUBLIC_KEY;
  else process.env.CANEOS_UPDATE_PUBLIC_KEY = saved.pub;
});

function headersFor(content = body, ts = String(now), key = privateKey) {
  const bytes = Buffer.from(content);
  return {
    'X-CaneOS-Timestamp': ts,
    'X-CaneOS-Request-Signature': crypto.sign(null, Buffer.concat([Buffer.from(ts + '.'), bytes]), key).toString('base64'),
  };
}
function call(headers = {}, content = body) {
  return verify(new Request('http://localhost/api/key/verify', { method: 'POST', headers, body: content }), { ip: '127.0.0.1' });
}
async function unauthorized(res) {
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  assert.equal(res.headers.get('cache-control'), 'no-store');
}

test('signed verify: valid signature passes', async () => {
  const res = await call(headersFor());
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.valid, true);
  assert.equal(data.access, 'full');
});

test('signed verify: signs exact raw bytes, preserving whitespace', async () => {
  const raw = ' {\n  "key_sha256" : "' + hash + '"\n}\n'.replaceAll('\\n', '\n');
  assert.ok(raw.includes('\n'));
  assert.equal((await call(headersFor(raw), raw)).status, 200);
  await unauthorized(await call(headersFor(raw), JSON.stringify(JSON.parse(raw))));
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]);
  assert.equal((await call(headersFor(bom), bom)).status, 200);
});

test('signed verify: tampered body fails', async () => {
  await unauthorized(await call(headersFor(), JSON.stringify({ key_sha256: 'b'.repeat(64) })));
  await unauthorized(await call(headersFor(), 'not json'));
});

test('signed verify: stale and future timestamps fail; 300-second boundary passes', async () => {
  for (const delta of [-301, 301, -3600, 3600]) {
    await unauthorized(await call(headersFor(body, String(now + delta))));
  }
  for (const delta of [-300, 300]) {
    assert.equal((await call(headersFor(body, String(now + delta)))).status, 200);
  }
});

test('signed verify: malformed or changed timestamps fail', async () => {
  for (const ts of ['', 'abc', '1e9', String(now) + '.0', '-' + String(now), 'NaN', String(now * 1000)]) {
    await unauthorized(await call({ ...headersFor(), 'X-CaneOS-Timestamp': ts }));
  }
  await unauthorized(await call({ ...headersFor(), 'X-CaneOS-Timestamp': String(now + 1) }));
});

test('signed verify: bad signatures and missing headers fail', async () => {
  for (const sig of ['', 'bad', '!!!', crypto.randomBytes(64).toString('base64'), Buffer.alloc(64).toString('base64')]) {
    await unauthorized(await call({ ...headersFor(), 'X-CaneOS-Request-Signature': sig }));
  }
  await unauthorized(await call(headersFor(body, String(now), other.privateKey)));
  const h = headersFor();
  await unauthorized(await call({ 'X-CaneOS-Timestamp': h['X-CaneOS-Timestamp'] }));
  await unauthorized(await call({ 'X-CaneOS-Request-Signature': h['X-CaneOS-Request-Signature'] }));
  await unauthorized(await call());
  await unauthorized(await call(headersFor('x'.repeat(65537)), 'x'.repeat(65537)));
});

test('signed verify: Bearer still passes', async () => {
  const bearer = { Authorization: 'Bearer unit-test-verify-secret' };
  assert.equal((await call(bearer)).status, 200);
  assert.equal((await call({ ...bearer, ...headersFor(body, String(now - 1000)) })).status, 200);
  assert.equal((await call({ ...headersFor(), Authorization: 'Bearer incorrect' })).status, 200);
  await unauthorized(await call({ Authorization: 'Bearer incorrect' }));
  const bad = await call(headersFor('{}'), '{}');
  assert.equal(bad.status, 400);
  const large = ' '.repeat(4097);
  assert.equal((await call(headersFor(large), large)).status, 400);
  delete process.env.CANEOS_KEY_VERIFY_SECRET;
  await unauthorized(await call({ Authorization: 'Bearer ' }));
  assert.equal((await call(headersFor())).status, 200);
});

test('signed verify: missing or invalid public key disables signature path', async () => {
  for (const value of [undefined, '', '   ', 'not-a-key', privateKey.export({ format: 'pem', type: 'pkcs8' })]) {
    clearVerifyRateLimits();
    if (value === undefined) delete process.env.CANEOS_UPDATE_PUBLIC_KEY;
    else process.env.CANEOS_UPDATE_PUBLIC_KEY = value;
    await unauthorized(await call(headersFor()));
    assert.equal((await call({ Authorization: 'Bearer unit-test-verify-secret' })).status, 200);
  }
});

test('signed verify: accepted public key formats', async () => {
  const formats = {
    base64: rawKey.toString('base64'),
    base64Unpadded: rawKey.toString('base64').replace(/=+$/, ''),
    base64url: rawKey.toString('base64url'),
    base64urlPadded: rawKey.toString('base64url') + '=',
    hex: rawKey.toString('hex'),
    hexUpper: rawKey.toString('hex').toUpperCase(),
    pem,
    escapedPem: pem.replaceAll('\n', String.fromCharCode(92) + 'n'),
    spkiBase64: der.toString('base64'),
    spkiBase64url: der.toString('base64url'),
    spkiHex: der.toString('hex'),
    quoted: '"' + rawKey.toString('base64') + '"',
  };
  for (const [name, value] of Object.entries(formats)) {
    process.env.CANEOS_UPDATE_PUBLIC_KEY = value;
    assert.equal((await call(headersFor())).status, 200, name);
  }
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
  assert.equal(parseUpdatePublicKey(rsa.export({ format: 'pem', type: 'spki' })), null);
  const x = crypto.generateKeyPairSync('x25519').publicKey;
  assert.equal(parseUpdatePublicKey(x.export({ format: 'pem', type: 'spki' })), null);
});

test('signed verify: failed signatures share the failed-authentication rate limit', async () => {
  for (let i = 0; i < 30; i++) await unauthorized(await call(headersFor(), '{}'));
  const res = await call(headersFor(), '{}');
  assert.equal(res.status, 429);
  assert.ok(res.headers.get('retry-after'));
});
