import fs from 'node:fs';
import path from 'node:path';

const memoryStores = new Map();

function getMemoryStore(name) {
  if (!memoryStores.has(name)) memoryStores.set(name, new Map());
  return memoryStores.get(name);
}

function isNetlifyRuntime() {
  return Boolean(process.env.NETLIFY || process.env.NETLIFY_BLOBS_CONTEXT || process.env.SITE_ID);
}

function getMode() {
  if (process.env.CANEOS_STORE_MODE === 'memory') return 'memory';
  if (process.env.CANEOS_STORE_MODE === 'file') return 'file';
  if (isNetlifyRuntime()) return 'blobs';
  return 'memory';
}

function filePathFor(storeName, key) {
  const dir = process.env.CANEOS_STORE_DIR || '/tmp/caneos-test-store';
  const safeStore = storeName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeKey = Buffer.from(key, 'utf8').toString('base64url');
  const storeDir = path.join(dir, safeStore);
  fs.mkdirSync(storeDir, { recursive: true });
  return path.join(storeDir, safeKey + '.json');
}

async function getNetlifyBlobStore(storeName) {
  const { getStore } = await import('@netlify/blobs');
  return getStore({ name: 'caneos-' + storeName, consistency: 'strong' });
}

// Netlify turns literal '+' in Blob keys into spaces. The Function runtime also decodes
// percent escapes, so store unusual keys as hex and leave ordinary existing keys unchanged.
export function encodeBlobKey(key) {
  const k = String(key);
  if (/^[A-Za-z0-9_.:@-]*$/.test(k) && !k.startsWith('encoded:')) return k;
  return 'encoded:' + Buffer.from(k, 'utf8').toString('hex');
}

export function decodeBlobKey(key) {
  return key.startsWith('encoded:') ? Buffer.from(key.slice(8), 'hex').toString('utf8') : key;
}

export async function getJSON(storeName, key) {
  const mode = getMode();
  if (mode === 'blobs') {
    const s = await getNetlifyBlobStore(storeName);
    const val = await s.get(encodeBlobKey(key), { type: 'json' });
    return val ?? null;
  }
  if (mode === 'file') {
    const fp = filePathFor(storeName, key);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  }
  const m = getMemoryStore(storeName);
  return m.has(key) ? structuredClone(m.get(key)) : null;
}

export async function setJSON(storeName, key, value) {
  const mode = getMode();
  if (mode === 'blobs') {
    const s = await getNetlifyBlobStore(storeName);
    await s.setJSON(encodeBlobKey(key), value);
    return;
  }
  if (mode === 'file') {
    const fp = filePathFor(storeName, key);
    fs.writeFileSync(fp, JSON.stringify(value, null, 2), 'utf8');
    return;
  }
  getMemoryStore(storeName).set(key, structuredClone(value));
}

export async function deleteKey(storeName, key) {
  const mode = getMode();
  if (mode === 'blobs') {
    const s = await getNetlifyBlobStore(storeName);
    await s.delete(encodeBlobKey(key));
    return;
  }
  if (mode === 'file') {
    const fp = filePathFor(storeName, key);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return;
  }
  getMemoryStore(storeName).delete(key);
}

export async function listKeys(storeName, prefix = '') {
  const mode = getMode();
  if (mode === 'blobs') {
    const s = await getNetlifyBlobStore(storeName);
    const { blobs } = await s.list();
    return blobs.map((b) => decodeBlobKey(b.key)).filter((k) => k.startsWith(prefix));
  }
  if (mode === 'file') {
    const dir = path.join(process.env.CANEOS_STORE_DIR || '/tmp/caneos-test-store', storeName.replace(/[^a-zA-Z0-9_-]/g, '_'));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => Buffer.from(f.slice(0, -5), 'base64url').toString('utf8'))
      .filter((k) => k.startsWith(prefix));
  }
  return Array.from(getMemoryStore(storeName).keys()).filter((k) => k.startsWith(prefix));
}

export async function storeHealthCheck() {
  const mode = getMode();
  const probeKey = '_health_probe';
  try {
    await setJSON('health', probeKey, { ok: true, ts: new Date().toISOString() });
    const back = await getJSON('health', probeKey);
    return { ok: Boolean(back?.ok), mode };
  } catch (err) {
    return { ok: false, mode, error: err?.message || 'store error' };
  }
}

export function clearMemoryStores() {
  memoryStores.clear();
}
