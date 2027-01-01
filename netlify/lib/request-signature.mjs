import crypto from 'node:crypto';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function decodeB64(value, url = false) {
  const re = url ? /^[A-Za-z0-9_-]+={0,2}$/ : /^[A-Za-z0-9+/]+={0,2}$/;
  if (!re.test(value)) return null;
  const buf = Buffer.from(value, url ? 'base64url' : 'base64');
  const unpadded = buf.toString(url ? 'base64url' : 'base64').replace(/=+$/, '');
  const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4);
  return value === unpadded || value === padded ? buf : null;
}

export function parseUpdatePublicKey(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    let v = value.trim();
    if (v.length > 1 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
      v = v.slice(1, -1).trim();
    }
    let key;
    if (v.startsWith('-----BEGIN ')) {
      const slash = String.fromCharCode(92);
      v = v.replaceAll(slash + 'r', '\n').replaceAll(slash + 'n', '\n').trim();
      if (!v.startsWith('-----BEGIN PUBLIC KEY-----') || !v.endsWith('-----END PUBLIC KEY-----')) return null;
      const inner = v.slice('-----BEGIN PUBLIC KEY-----'.length, -'-----END PUBLIC KEY-----'.length).replace(/\s/g, '');
      const der = decodeB64(inner);
      if (!der) return null;
      key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    } else {
      const candidates = [];
      if (/^(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{88})$/.test(v)) candidates.push(Buffer.from(v, 'hex'));
      candidates.push(decodeB64(v), decodeB64(v, true));
      for (const buf of candidates) {
        if (!buf) continue;
        if (buf.length === 32) {
          key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: buf.toString('base64url') }, format: 'jwk' });
          break;
        }
        if (buf.length === 44 && buf.subarray(0, 12).equals(SPKI_PREFIX)) {
          key = crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' });
          break;
        }
      }
    }
    return key && key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

export function verifyRequestSignature(publicKey, timestamp, signature, raw) {
  try {
    if (!publicKey || typeof timestamp !== 'string' || typeof signature !== 'string') return false;
    if (!/^[0-9]{1,16}$/.test(timestamp)) return false;
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
    const sig = decodeB64(signature);
    if (!sig || sig.length !== 64) return false;
    const message = Buffer.concat([Buffer.from(timestamp + '.', 'utf8'), raw]);
    return crypto.verify(null, message, publicKey, sig);
  } catch {
    return false;
  }
}
