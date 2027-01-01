#!/usr/bin/env node
// Seeds two generated test keys into the deployed Netlify Blobs store.
// Raw keys are written only to /home/box/shared/secrets/caneos-test-keys.txt.
// Re-running reuses the existing file and therefore the same keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStore } from '@netlify/blobs';
import { isMonitoringRecord } from '../netlify/lib/monitoring.mjs';
import { generateSubscriberKey, hashKey, isValidKeyFormat } from '../netlify/lib/keys.mjs';

const dir = '/home/box/shared/secrets';
const file = path.join(dir, 'caneos-test-keys.txt');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.chmodSync(dir, 0o700);

if (process.argv.length > 2) {
  console.error('Usage: node scripts/seed-test-keys.mjs (generates or reuses our own two test keys)');
  process.exit(1);
}

if (!fs.existsSync(file)) {
  const content = 'active_full=' + generateSubscriberKey('test') + '\n' + 'past_due=' + generateSubscriberKey('test') + '\n';
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
}
fs.chmodSync(file, 0o600);
const keys = Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => {
  const i = line.indexOf('=');
  return [line.slice(0, i), line.slice(i + 1)];
}));
if (!isValidKeyFormat(keys.active_full) || !isValidKeyFormat(keys.past_due)) {
  throw new Error('Existing test key file has an unexpected format');
}

let token = process.env.NETLIFY_AUTH_TOKEN;
if (!token) {
  const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/netlify/config.json'), 'utf8'));
  token = cfg.users[cfg.userId]?.auth?.token;
}
if (!token) throw new Error('No authorized Netlify token available');
const siteID = '9ce445b2-2a6c-4a4c-bb4c-06618d03d119';

function open() {
  return getStore({ name: 'caneos-keys', siteID, token, consistency: 'strong' });
}

const now = new Date().toISOString();
const records = {
  active_full: {
    key_sha256: hashKey(keys.active_full), tier: 'entrepreneur', access: 'full', status: 'active',
    paid_through: '2027-12-31T00:00:00Z', addons: [], customer_ref: 'test_seed_active_full',
    test_seed: true, updated_at: now,
  },
  past_due: {
    key_sha256: hashKey(keys.past_due), tier: 'individual', access: 'core', status: 'past_due',
    paid_through: '2026-12-15T00:00:00Z', addons: [], customer_ref: 'test_seed_past_due',
    test_seed: true, updated_at: now,
  },
};

const store = open();
for (const rec of Object.values(records)) {
  const existing = await store.get(rec.key_sha256, { type: 'json' });
  if (isMonitoringRecord(existing) || isMonitoringRecord(rec)) throw new Error('Refusing to overwrite an internal monitoring record');
}
for (const rec of Object.values(records)) await store.setJSON(rec.key_sha256, rec);

const reader = open();
for (const [name, rec] of Object.entries(records)) {
  const saved = await reader.get(rec.key_sha256, { type: 'json' });
  if (!saved || saved.key_sha256 !== rec.key_sha256 || saved.status !== rec.status) {
    throw new Error('Read-back failed for ' + name);
  }
  console.log(JSON.stringify({ name, key_sha256: rec.key_sha256, plan: saved.tier, status: saved.status, access: saved.access, paid_through: saved.paid_through, stored: 'caneos-keys' }));
}
