#!/usr/bin/env node
// Issues complimentary (comp) CaneOS keys for Alan's approved family members.
// Raw keys are written only to /home/box/shared/secrets/caneos-comp-keys.txt (mode 600), one line per person: name=<key>.
// Re-running reuses existing keys. Never prints key values. No Stripe customer, subscription or charge is created.
// Usage: node scripts/issue-comp-keys.mjs [--dry-run]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStore } from '@netlify/blobs';
import { generateSubscriberKey, hashKey, isValidKeyFormat, keyPrefix } from '../netlify/lib/keys.mjs';
import { COMP_PEOPLE, compEmailFor, compKeyRecord, compSubscriberRecord, isCompRecord } from '../netlify/lib/comp.mjs';
import { evaluateKey } from '../netlify/functions/key-verify.mjs';

const dryRun = process.argv.includes('--dry-run');
const dir = '/home/box/shared/secrets';
const file = path.join(dir, 'caneos-comp-keys.txt');
const siteID = '9ce445b2-2a6c-4a4c-bb4c-06618d03d119';

const existing = {};
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) existing[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
}
const keys = { ...existing };
for (const name of COMP_PEOPLE) {
  if (keys[name] && !isValidKeyFormat(keys[name])) throw new Error('Existing comp key for ' + name + ' has an unexpected format');
  if (!keys[name]) keys[name] = generateSubscriberKey('live');
  if (!keys[name].startsWith('cos_live_')) throw new Error('Comp keys must be live keys');
}
if (!dryRun) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const order = [...COMP_PEOPLE, ...Object.keys(keys).filter(k => !COMP_PEOPLE.includes(k))];
  fs.writeFileSync(file, order.map(n => n + '=' + keys[n]).join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

let token = process.env.NETLIFY_AUTH_TOKEN;
if (!token) {
  const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/netlify/config.json'), 'utf8'));
  token = cfg.users[cfg.userId]?.auth?.token;
}
if (!token) throw new Error('No authorized Netlify token available');
const keyStore = () => getStore({ name: 'caneos-keys', siteID, token, consistency: 'strong' });
const subStore = () => getStore({ name: 'caneos-subscribers', siteID, token, consistency: 'strong' });

const out = [];
for (const name of COMP_PEOPLE) {
  const sha = hashKey(keys[name]);
  const priorKey = await keyStore().get(sha, { type: 'json' });
  if (priorKey && !isCompRecord(priorKey, sha)) throw new Error('Refusing to overwrite a non-comp key record for ' + name);
  const subKey = 'email:' + compEmailFor(name);
  const priorSub = await subStore().get(subKey, { type: 'json' });
  if (priorSub && !isCompRecord(priorSub, subKey)) throw new Error('Refusing to overwrite a non-comp subscriber record for ' + name);
  const now = new Date().toISOString();
  const status = priorKey?.status === 'revoked' ? 'revoked' : 'active';
  if (!dryRun) {
    if (!priorKey) await keyStore().setJSON(sha, compKeyRecord({ key_sha256: sha, name, status, now }));
    else if (priorKey.paid_through !== compKeyRecord({ key_sha256: sha, name }).paid_through) {
      await keyStore().setJSON(sha, { ...priorKey, paid_through: compKeyRecord({ key_sha256: sha, name }).paid_through, updated_at: now });
    }
    if (!priorSub) await subStore().setJSON(subKey, compSubscriberRecord({ key_sha256: sha, key_prefix: keyPrefix(keys[name]), name, status, now }));
    else if (priorSub.paid_through !== compKeyRecord({ key_sha256: sha, name }).paid_through) {
      await subStore().setJSON(subKey, { ...priorSub, paid_through: compKeyRecord({ key_sha256: sha, name }).paid_through, updated_at: now });
    }
  }
  const saved = dryRun ? (priorKey || compKeyRecord({ key_sha256: sha, name, status, now })) : await keyStore().get(sha, { type: 'json' });
  const verdict = evaluateKey(saved);
  out.push({ name, key_sha256: sha, existed: Boolean(priorKey), plan: saved?.tier, access: saved?.access, status: saved?.status, comp: saved?.comp === true, paid_through: saved?.paid_through ?? null, verify_valid: verdict.valid, customer_ref: saved?.customer_ref });
}
console.log(JSON.stringify({ dry_run: dryRun, key_file: file, people: out }, null, 2));
