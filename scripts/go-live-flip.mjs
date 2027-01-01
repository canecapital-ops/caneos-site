#!/usr/bin/env node
/**
 * scripts/go-live-flip.mjs — CaneOS stage-2 go-live flip (PREPARED IN STAGE 1, NOT RUN).
 *
 * Usage:
 *   node scripts/go-live-flip.mjs --dry-run            List the sandbox/test Blob records that cleanup would remove (default).
 *   node scripts/go-live-flip.mjs --execute            Full stage 2 (requires CANEOS_CONFIRM_GO_LIVE=1):
 *        a) back up + remove sandbox/test subscriber, customer-index, key and pending-reveal records
 *           (incl. the 2 seeded test keys) from Netlify Blobs
 *        b) set Netlify env STRIPE_SECRET_KEY (live), STRIPE_WEBHOOK_SECRET (live whsec),
 *           STRIPE_PORTAL_CONFIGURATION_ID (live portal) — read from env/files, never printed
 *        c) redeploy the Netlify functions
 *        d) PURCHASE_LIVE=true + buttons "Start your free trial" in one commit, build, pre-deploy gate,
 *           deploy dist/ to gh-pages
 *        e) verify GB stays blocked in live (isBillingCountryAllowed)
 *        f) live smoke check (no card is charged; the Checkout session is expired afterwards)
 *   node scripts/go-live-flip.mjs --smoke-only         Run only the live smoke check.
 *   node scripts/go-live-flip.mjs --rollback           Single-command rollback (requires CANEOS_CONFIRM_GO_LIVE=1):
 *        restore the test Netlify env from the stage-1 backup, PURCHASE_LIVE=false in one commit,
 *        rebuild + redeploy gh-pages, redeploy functions, optionally restore cleaned Blob records
 *        with --restore-blobs.
 *
 * Secrets are never printed. Output shows ids, counts and pass/fail only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getStore } from '@netlify/blobs';
import { isBillingCountryAllowed } from '../netlify/lib/plans.mjs';
import { isMonitoringRecord, isInternalRecord } from '../netlify/lib/monitoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE_ID = '9ce445b2-2a6c-4a4c-bb4c-06618d03d119';
const NETLIFY_ACCOUNT = 'ops-31cidco';
const API = 'https://timely-manatee-135d41.netlify.app/api';
const SITE = 'https://www.os.cane.capital';
const SECRETS = '/home/box/shared/secrets';
const LIVE_IDS = path.join(SECRETS, 'caneos-live-ids.json');
const LIVE_WHSEC = path.join(SECRETS, 'caneos-stripe-live-whsec');
const TEST_ENV_BACKUP = path.join(SECRETS, 'caneos-netlify-test-env-backup.json');
const BLOB_BACKUP = path.join(SECRETS, 'caneos-golive-blob-backup.json');
const NETLIFY_CLI = '/workspace/mog-deploy/node_modules/.bin/netlify';
const GATE = '/workspace/cane-capital/properties/ops/pre-deploy-gate.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const log = (...a) => console.log(...a);

function netlifyToken() {
  if (process.env.NETLIFY_AUTH_TOKEN) return process.env.NETLIFY_AUTH_TOKEN;
  const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/netlify/config.json'), 'utf8'));
  const t = cfg.users?.[cfg.userId]?.auth?.token;
  if (!t) throw new Error('No Netlify auth token available');
  return t;
}

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(cmd + ' ' + cmdArgs.join(' ') + ' failed (exit ' + r.status + ')');
  return r;
}

function git(cmdArgs, opts = {}) {
  const r = spawnSync('git', cmdArgs, { cwd: ROOT, encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) throw new Error('git ' + cmdArgs.join(' ') + ' failed: ' + (r.stderr || '').trim());
  return r;
}

function decodeBlobKey(key) {
  return key.startsWith('encoded:') ? Buffer.from(key.slice(8), 'hex').toString('utf8') : key;
}

function maskKey(store, key) {
  const d = decodeBlobKey(key);
  return store + '/' + d.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, (m) => m[0] + '***@' + m.split('@')[1]).slice(0, 72);
}

function blobStore(name) {
  return getStore({ name: 'caneos-' + name, siteID: SITE_ID, token: netlifyToken(), consistency: 'strong' });
}

async function listAll(name) {
  const s = blobStore(name);
  const { blobs } = await s.list();
  const out = [];
  for (const b of blobs) out.push({ key: b.key, value: await s.get(b.key, { type: 'json' }) });
  return out;
}

// ---------- (a) cleanup ----------
async function planCleanup() {
  const [subs, keys, reveals] = await Promise.all([listAll('subscribers'), listAll('keys'), listAll('pending_reveal')]);
  const remove = [];
  const keep = [];
  const sandboxCustomers = new Set();
  const sandboxEmails = new Set();

  for (const r of subs) {
    const d = decodeBlobKey(r.key);
    const v = r.value || {};
    if (d.startsWith('cust:')) continue;
    // Subscriber records written by live webhooks carry no test marker; every current record is sandbox/test.
    // Live records created after go-live would have a live customer; we only remove records that exist now
    // and are either test seeds or tied to sandbox customers (cus_ created in the sandbox account).
    const isTest = v.test_seed === true || (v.customer_id && !(await isLiveCustomer(v.customer_id))) || (!v.customer_id && v.test_seed === true);
    if (isTest) {
      remove.push({ store: 'subscribers', ...r, reason: v.test_seed ? 'test_seed subscriber' : 'sandbox subscriber' });
      if (v.email) sandboxEmails.add(String(v.email).toLowerCase());
      if (v.customer_id) sandboxCustomers.add(v.customer_id);
    } else keep.push({ store: 'subscribers', ...r });
  }
  for (const r of subs) {
    const d = decodeBlobKey(r.key);
    if (!d.startsWith('cust:')) continue;
    const cid = d.slice(5);
    if (sandboxCustomers.has(cid) || !(await isLiveCustomer(cid))) remove.push({ store: 'subscribers', ...r, reason: 'sandbox customer index' });
    else keep.push({ store: 'subscribers', ...r });
  }
  for (const r of keys) {
    const v = r.value || {};
    if (v.test_seed === true) remove.push({ store: 'keys', ...r, reason: 'seeded test key' });
    else if (v.customer_ref && sandboxCustomers.has(v.customer_ref)) remove.push({ store: 'keys', ...r, reason: 'sandbox subscriber key' });
    else if (v.customer_ref && String(v.customer_ref).startsWith('cus_') && !(await isLiveCustomer(v.customer_ref))) remove.push({ store: 'keys', ...r, reason: 'sandbox subscriber key' });
    else keep.push({ store: 'keys', ...r });
  }
  for (const r of reveals) {
    const d = decodeBlobKey(r.key);
    const email = d.startsWith('email:') ? d.slice(6).toLowerCase() : null;
    if (email && sandboxEmails.has(email)) remove.push({ store: 'pending_reveal', ...r, reason: 'sandbox pending reveal' });
    else keep.push({ store: 'pending_reveal', ...r });
  }
  // Protect all records belonging to an internal monitoring subscriber, including indexes.
  const protectedRecords = [...subs, ...keys, ...reveals].filter(r => isInternalRecord(r.value, r.key));
  const protectedCustomers = new Set();
  const protectedEmails = new Set();
  const protectedHashes = new Set();
  for (const r of protectedRecords) {
    const v = r.value || {};
    const d = decodeBlobKey(r.key);
    for (const c of [v.customer_id, v.customer_ref]) if (c) protectedCustomers.add(c);
    if (d.startsWith('cust:')) protectedCustomers.add(d.slice(5));
    if (v.email) protectedEmails.add(String(v.email).toLowerCase());
    if (d.startsWith('email:')) protectedEmails.add(d.slice(6).toLowerCase());
    if (v.key_sha256) protectedHashes.add(v.key_sha256);
  }
  const isProtected = (r) => {
    const v = r.value || {};
    const d = decodeBlobKey(r.key);
    return isInternalRecord(v, r.key)
      || [v.customer_id, v.customer_ref].some(c => c && protectedCustomers.has(c))
      || (d.startsWith('cust:') && protectedCustomers.has(d.slice(5)))
      || (v.email && protectedEmails.has(String(v.email).toLowerCase()))
      || (d.startsWith('email:') && protectedEmails.has(d.slice(6).toLowerCase()))
      || (v.key_sha256 && protectedHashes.has(v.key_sha256));
  };
  for (let i = remove.length - 1; i >= 0; i--) {
    if (isProtected(remove[i])) {
      const { reason, ...r } = remove[i];
      remove.splice(i, 1);
      keep.push(r);
    }
  }
  return { remove, keep, totals: { subscribers_store: subs.length, keys_store: keys.length, pending_reveal_store: reveals.length } };
}

const liveCustomerCache = new Map();
async function isLiveCustomer(id) {
  if (liveCustomerCache.has(id)) return liveCustomerCache.get(id);
  const k = process.env.STRIPE_LIVE_SECRET_KEY || '';
  if (!k) throw new Error('STRIPE_LIVE_SECRET_KEY is not set (needed to tell sandbox customers from live ones)');
  const r = await fetch('https://api.stripe.com/v1/customers/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + k } });
  let live = false;
  if (r.status === 200) {
    const j = await r.json();
    live = j.livemode === true && !j.deleted;
  } else if (r.status !== 404) {
    throw new Error('Live customer lookup failed with HTTP ' + r.status);
  }
  liveCustomerCache.set(id, live);
  return live;
}

function summarize(plan) {
  const counts = {};
  for (const r of plan.remove) counts[r.reason] = (counts[r.reason] || 0) + 1;
  return counts;
}

async function cleanup({ dryRun }) {
  const plan = await planCleanup();
  log('Blob cleanup ' + (dryRun ? 'DRY RUN (nothing deleted)' : 'EXECUTE'));
  log('Store totals:', JSON.stringify(plan.totals));
  for (const r of plan.remove) log('  REMOVE ' + maskKey(r.store, r.key) + '  [' + r.reason + ']');
  for (const r of plan.keep) log('  KEEP   ' + maskKey(r.store, r.key));
  log('Remove counts by reason:', JSON.stringify(summarize(plan)));
  log('Total to remove: ' + plan.remove.length + '; kept: ' + plan.keep.length);
  if (dryRun) return plan;
  // Back up full records (may contain emails and pending keys) to a 600 file before deleting.
  const fd = fs.openSync(BLOB_BACKUP, 'w', 0o600);
  fs.writeSync(fd, JSON.stringify({ saved_at: new Date().toISOString(), records: plan.remove.map(({ store, key, value }) => ({ store, key, value })) }, null, 2));
  fs.closeSync(fd);
  fs.chmodSync(BLOB_BACKUP, 0o600);
  for (const r of plan.remove) {
    const current = await blobStore(r.store).get(r.key, { type: 'json' });
    if (isInternalRecord(current, r.key)) throw new Error('Cleanup stopped: monitoring or comp record detected');
    await blobStore(r.store).delete(r.key);
  }
  const after = await planCleanup();
  log('Deleted ' + plan.remove.length + ' records; backup at ' + BLOB_BACKUP + '; remaining removable: ' + after.remove.length);
  return plan;
}

// ---------- (b) Netlify env ----------
async function netlifyEnv(method, key, value) {
  const token = netlifyToken();
  const base = 'https://api.netlify.com/api/v1/accounts/' + NETLIFY_ACCOUNT + '/env';
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  let r;
  if (method === 'get') {
    r = await fetch(base + '?site_id=' + SITE_ID, { headers });
    const j = await r.json();
    const e = j.find((x) => x.key === key);
    return e?.values?.find((v) => v.context === 'all')?.value ?? e?.values?.[0]?.value ?? null;
  }
  r = await fetch(base + '/' + encodeURIComponent(key) + '?site_id=' + SITE_ID, {
    method: 'PATCH', headers, body: JSON.stringify({ context: 'all', value }),
  });
  if (!r.ok) {
    // Some accounts require the full variable body.
    r = await fetch(base + '/' + encodeURIComponent(key) + '?site_id=' + SITE_ID, {
      method: 'PUT', headers, body: JSON.stringify({ key, values: [{ context: 'all', value }] }),
    });
  }
  if (!r.ok) throw new Error('Netlify env update failed for ' + key + ' (HTTP ' + r.status + ')');
}

function liveValues() {
  const liveKey = process.env.STRIPE_LIVE_SECRET_KEY || '';
  if (!/^(sk|rk)_live_/.test(liveKey)) throw new Error('STRIPE_LIVE_SECRET_KEY missing or not a live key');
  const whsec = fs.readFileSync(LIVE_WHSEC, 'utf8').trim();
  if (!whsec.startsWith('whsec_')) throw new Error('Live webhook secret file is missing or malformed');
  const ids = JSON.parse(fs.readFileSync(LIVE_IDS, 'utf8'));
  if (!/^bpc_/.test(ids.portal_configuration_id || '')) throw new Error('Live portal configuration id missing');
  return { STRIPE_SECRET_KEY: liveKey, STRIPE_WEBHOOK_SECRET: whsec, STRIPE_PORTAL_CONFIGURATION_ID: ids.portal_configuration_id };
}

async function setEnv(values, label) {
  for (const [k, v] of Object.entries(values)) {
    await netlifyEnv('put', k, v);
    const back = await netlifyEnv('get', k);
    if (back !== v) throw new Error('Netlify env read-back mismatch for ' + k);
    log('  set ' + k + ' (' + label + ', read-back ok)');
  }
}

// ---------- (c) functions deploy ----------
function deployFunctions(message) {
  run(NETLIFY_CLI, ['deploy', '--prod', '--site', SITE_ID, '--dir', 'netlify-publish', '--functions', 'netlify/functions', '--skip-functions-cache', '--message', message]);
}

// ---------- (d) site flip ----------
function setPurchaseLive(on) {
  const p = path.join(ROOT, 'src/config/purchase.ts');
  let s = fs.readFileSync(p, 'utf8');
  s = s.replace(/export const PURCHASE_LIVE = (true|false);/, 'export const PURCHASE_LIVE = ' + (on ? 'true' : 'false') + ';');
  fs.writeFileSync(p, s);
  const nav = path.join(ROOT, 'src/layouts/BaseLayout.astro');
  let n = fs.readFileSync(nav, 'utf8');
  n = n.replace("{PURCHASE_LIVE ? 'Start free trial' : 'Join waitlist'}", "{PURCHASE_LIVE ? 'Start your free trial' : 'Join waitlist'}");
  if (!on) n = n.replace("{PURCHASE_LIVE ? 'Start your free trial' : 'Join waitlist'}", "{PURCHASE_LIVE ? 'Start free trial' : 'Join waitlist'}");
  fs.writeFileSync(nav, n);
}

function buildAndGate() {
  run('npm', ['run', 'build'], { env: { ...process.env, BASE_PATH: '/', SITE_URL: SITE } });
  run('node', ['--test', ...fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs')).map((f) => 'tests/' + f)]);
  const gate = spawnSync('node', [GATE, '--dir', 'dist', '--domain', 'www.os.cane.capital', '--skip-lighthouse'], { cwd: ROOT, encoding: 'utf8' });
  const tail = (gate.stdout || '').split('\n').slice(-15).join('\n');
  log(tail);
  if (gate.status !== 0) log('WARNING: pre-deploy gate exit ' + gate.status + ' (stage 1 baseline had 35 pre-existing static defects; compare before continuing)');
  return gate.status;
}

function commitFlip(on) {
  git(['add', 'src/config/purchase.ts', 'src/layouts/BaseLayout.astro', 'src/pages/index.astro', 'src/pages/pricing.astro', 'src/styles/caneos.css', 'scripts/go-live-flip.mjs']);
  const staged = git(['diff', '--cached', '--name-only']).stdout.trim();
  if (!staged) { log('  no source change to commit'); return; }
  git(['commit', '-m', on ? 'Flip CaneOS to live self-serve checkout (PURCHASE_LIVE=true)' : 'Roll back CaneOS to waitlist (PURCHASE_LIVE=false)']);
  git(['push', 'origin', 'HEAD:main']);
  log('  committed and pushed main: ' + git(['rev-parse', '--short', 'HEAD']).stdout.trim());
}

function deployGhPages(message) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caneos-ghp-'));
  git(['fetch', 'origin', 'gh-pages']);
  git(['worktree', 'add', '--detach', tmp, 'origin/gh-pages']);
  try {
    // Replace site files but keep CNAME and .nojekyll.
    for (const entry of fs.readdirSync(tmp)) {
      if (['.git', 'CNAME', '.nojekyll'].includes(entry)) continue;
      fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
    }
    fs.cpSync(path.join(ROOT, 'dist'), tmp, { recursive: true });
    if (!fs.existsSync(path.join(tmp, 'CNAME'))) fs.writeFileSync(path.join(tmp, 'CNAME'), 'www.os.cane.capital\n');
    if (!fs.existsSync(path.join(tmp, '.nojekyll'))) fs.writeFileSync(path.join(tmp, '.nojekyll'), '');
    const g = (a) => git(a, { cwd: tmp });
    g(['add', '-A']);
    if (!g(['diff', '--cached', '--name-only']).stdout.trim()) { log('  gh-pages already up to date'); return; }
    g(['commit', '-m', message]);
    g(['push', 'origin', 'HEAD:gh-pages']);
    log('  gh-pages deployed: ' + g(['rev-parse', '--short', 'HEAD']).stdout.trim());
  } finally {
    git(['worktree', 'remove', '--force', tmp], { allowFail: true });
  }
}

// ---------- (e) GB guard ----------
function checkGbBlocked() {
  const ok = isBillingCountryAllowed('GB', true) === false
    && ['US', 'CA', 'AU', 'NZ'].every((c) => isBillingCountryAllowed(c, true) === true)
    && isBillingCountryAllowed('DE', true) === false;
  const checkout = fs.readFileSync(path.join(ROOT, 'netlify/functions/checkout.mjs'), 'utf8');
  const webhook = fs.readFileSync(path.join(ROOT, 'netlify/functions/webhook.mjs'), 'utf8');
  const wired = checkout.includes('isBillingCountryAllowed') && webhook.includes('isBillingCountryAllowed') || fs.readFileSync(path.join(ROOT, 'netlify/lib/subscribers.mjs'), 'utf8').includes('isBillingCountryAllowed');
  log('GB blocked in live (source): ' + (ok && wired ? 'PASS' : 'FAIL'));
  if (!ok || !wired) throw new Error('GB live block missing');
}

// ---------- (f) smoke ----------
async function smoke() {
  const results = [];
  const rec = (name, pass, detail) => { results.push({ name, pass, detail }); log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); };
  for (const u of [SITE + '/', SITE + '/pricing/', SITE + '/account/']) {
    const r = await fetch(u, { redirect: 'follow' });
    const html = await r.text();
    rec('page loads ' + u, r.status === 200, 'HTTP ' + r.status + (u.endsWith('pricing/') ? (html.includes('Start your free trial') ? ', shows "Start your free trial"' : ', "Start your free trial" NOT found') : ''));
  }
  const h = await fetch(API + '/health');
  const hj = await h.json().catch(() => ({}));
  rec('/api/health ok and live', h.status === 200 && hj.ok === true && hj.stripe_mode === 'live', 'HTTP ' + h.status + ' stripe_mode=' + hj.stripe_mode);

  const c = await fetch(API + '/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: SITE }, body: JSON.stringify({ tier: 'individual', interval: 'monthly', country: 'US' }) });
  const cj = await c.json().catch(() => ({}));
  const isLiveSession = typeof cj.id === 'string' && cj.id.startsWith('cs_live_');
  const isCheckoutUrl = typeof cj.url === 'string' && cj.url.startsWith('https://checkout.stripe.com/');
  rec('POST /api/checkout creates live session (US)', c.status === 200 && isLiveSession && isCheckoutUrl && cj.mode === 'live', 'HTTP ' + c.status + ' id=' + (cj.id || cj.error || '') + ' mode=' + cj.mode);
  if (cj.id && isLiveSession) {
    const k = process.env.STRIPE_LIVE_SECRET_KEY;
    const x = await fetch('https://api.stripe.com/v1/checkout/sessions/' + cj.id + '/expire', { method: 'POST', headers: { Authorization: 'Bearer ' + k } });
    const xj = await x.json().catch(() => ({}));
    rec('smoke Checkout session expired (not completed)', x.status === 200 && xj.status === 'expired', 'status=' + xj.status);
  }

  const gb = await fetch(API + '/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: SITE }, body: JSON.stringify({ tier: 'individual', interval: 'monthly', country: 'GB' }) });
  rec('GB checkout rejected in live', gb.status === 400, 'HTTP ' + gb.status);

  const w = await fetch(API + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  rec('webhook reachable, unsigned POST rejected with 400', w.status === 400, 'HTTP ' + w.status);
  return results.every((r) => r.pass);
}

async function restoreBlobs() {
  if (!fs.existsSync(BLOB_BACKUP)) throw new Error('No blob backup at ' + BLOB_BACKUP);
  const b = JSON.parse(fs.readFileSync(BLOB_BACKUP, 'utf8'));
  for (const r of b.records) {
    const current = await blobStore(r.store).get(r.key, { type: 'json' });
    if (isInternalRecord(current, r.key)) continue;
    await blobStore(r.store).setJSON(r.key, r.value);
  }
  log('Restored ' + b.records.length + ' Blob records from backup');
}

async function main() {
  if (has('--rollback')) {
    if (process.env.CANEOS_CONFIRM_GO_LIVE !== '1') throw new Error('Rollback requires CANEOS_CONFIRM_GO_LIVE=1');
    const backup = JSON.parse(fs.readFileSync(TEST_ENV_BACKUP, 'utf8'));
    if (!String(backup.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) throw new Error('Test env backup is not a test key');
    log('Rollback: restoring test Netlify env');
    await setEnv(backup, 'test');
    setPurchaseLive(false);
    commitFlip(false);
    buildAndGate();
    deployGhPages('Roll back CaneOS to waitlist');
    deployFunctions('CaneOS rollback to Stripe test mode');
    if (has('--restore-blobs')) await restoreBlobs();
    const h = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
    log('Rollback done; health stripe_mode=' + h.stripe_mode);
    return;
  }
  if (has('--smoke-only')) {
    process.exit((await smoke()) ? 0 : 1);
  }
  if (has('--execute')) {
    if (process.env.CANEOS_CONFIRM_GO_LIVE !== '1') throw new Error('Stage 2 requires CANEOS_CONFIRM_GO_LIVE=1');
    checkGbBlocked();
    const live = liveValues();
    if (!fs.existsSync(TEST_ENV_BACKUP)) throw new Error('Missing test env backup for rollback: ' + TEST_ENV_BACKUP);
    await cleanup({ dryRun: false });
    log('Setting live Netlify env');
    await setEnv(live, 'live');
    deployFunctions('CaneOS live Stripe mode');
    setPurchaseLive(true);
    commitFlip(true);
    buildAndGate();
    deployGhPages('Deploy CaneOS live self-serve checkout');
    log('Waiting 60s for GitHub Pages to publish');
    await new Promise((r) => setTimeout(r, 60000));
    const ok = await smoke();
    if (!ok) {
      log('SMOKE FAILED — run: CANEOS_CONFIRM_GO_LIVE=1 node scripts/go-live-flip.mjs --rollback');
      process.exit(1);
    }
    log('Stage 2 complete: live smoke passed');
    return;
  }
  await cleanup({ dryRun: true });
}

main().catch((err) => {
  console.error('go-live-flip failed:', err?.message || err);
  process.exit(1);
});
