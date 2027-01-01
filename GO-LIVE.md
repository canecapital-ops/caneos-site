# CaneOS Go-Live Runbook

Use this checklist when Alan approves flipping CaneOS from waitlist to live self-serve payments.

## Architecture
- **Static site:** `https://www.os.cane.capital/` (Astro static build on GitHub Pages `gh-pages` branch).
- **Serverless API + Forms:** `https://timely-manatee-135d41.netlify.app/api/*` (Netlify Functions + Netlify Blobs, free tier; preserves `caneos-waitlist` and `caneos-newsletter` Netlify Forms).
- **Update server verification:** Playbook's stateless update server calls `POST https://timely-manatee-135d41.netlify.app/api/key/verify`. Stripe webhooks store key state in persistent Netlify Blobs (`caneos-keys`). See [docs/key-verify.md](docs/key-verify.md). Legacy admin push and outbox are disabled.

## Step 1 — Complete Sandbox Verification First
1. Obtain sandbox `sk_test_...` and `whsec_...` from the "CaneOS Test" Stripe sandbox (created by the 7:30 AM CT Jan 1 routine).
2. Run `STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-setup.mjs` to create the 4 plans (8 prices), 2 add-ons (4 prices), and Customer Portal configuration.
3. Register the sandbox webhook endpoint `https://timely-manatee-135d41.netlify.app/api/webhook` for events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `customer.subscription.trial_will_end`
   - `invoice.upcoming`
   - `charge.refunded`
   - `radar.early_fraud_warning.created`
   - `charge.dispute.created`
4. Set Netlify env vars on `timely-manatee-135d41`:
   - `STRIPE_SECRET_KEY` (`sk_test_...`)
   - `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
   - `STRIPE_PORTAL_CONFIGURATION_ID` (from `stripe-setup.mjs` output)
   - `SESSION_SECRET` (32+ random bytes hex)
   - `CANEOS_KEY_VERIFY_SECRET` (already generated; stored on the box in `/home/box/shared/secrets/caneos-key-verify-secret`, and loaded into Playbook's server secrets)
   - `CANEOS_UPDATE_BASE=https://caneos-updates.apps.grok.bot` (health reports configuration only and does not require this server to be reachable)
   - `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM=CaneOS <hello@os.cane.capital>` and `EMAIL_REPLY_TO=support@cane.capital` (configured)
5. Run `node scripts/e2e-checklist.mjs` against the sandbox and confirm all checks pass (including US/CA/GB/AU/NZ Stripe Tax calculations).

## Step 2 — Switch to Live Stripe (Requires Alan's Explicit Approval)
1. Confirm UK VAT registration status if selling to GB (or keep GB restricted until approved). isBillingCountryAllowed() in netlify/lib/plans.mjs blocks live GB purchases; change it only after UK VAT registration is complete and approved.
2. Create live products, prices, and portal configuration:
   ```bash
   STRIPE_SECRET_KEY=<live key> CANEOS_ALLOW_LIVE=1 node scripts/stripe-setup.mjs --live
   (The legacy pair `--allow-live` + `CONFIRM_LIVE_STRIPE=YES` still works. Live keys are refused without both a flag and an env confirmation. Restricted `rk_live_` keys are accepted under the same rule.)
   In live mode the script applies the LIVE portal policy from launch-spec 1.4/2.2, not the sandbox portal: proration off, cancel at period end, and plan switching plus quantity changes OFF, because the portal API cannot limit switching to downgrades or quantity changes to decreases. Upgrades and seat additions go through our account API.
   ```
3. Using Stripe API version 2025-02-24.acacia, register the **live** Stripe webhook endpoint `https://timely-manatee-135d41.netlify.app/api/webhook` with the same 11 events above.
4. Update Netlify env vars on `timely-manatee-135d41` to live values:
   - `STRIPE_SECRET_KEY=sk_live_...`
   - `STRIPE_WEBHOOK_SECRET=whsec_...` (live endpoint secret)
   - `STRIPE_PORTAL_CONFIGURATION_ID=bpc_...` (live portal config id)
   - keep `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM=CaneOS <hello@os.cane.capital>` and `EMAIL_REPLY_TO=support@cane.capital`
   - Confirm `CANEOS_KEY_VERIFY_SECRET` matches the secret on Playbook's live update server, and confirm `CANEOS_UPDATE_BASE`. Ensure `CANEOS_LEGACY_PUSH_ENABLED` is unset or `false`. Replace the temporary test `CANEOS_UPDATE_PUBLIC_KEY` with Playbook's real update-server public key (or remove it to disable signed requests) and redeploy; see [docs/key-verify.md](docs/key-verify.md).
5. Remove the two generated test key records and the temporary Resend test subscriber for alanknit@cane.capital (all marked `test_seed: true`) and any sandbox subscriber and key records from Netlify Blobs before accepting live purchases. Sandbox and live currently share the same site-wide stores. Leave the legacy outbox disabled.

## Step 3 — Flip the Site Switch in One Commit
1. Edit `src/config/purchase.ts` and set:
   ```ts
   export const PURCHASE_LIVE = true;
   ```
2. Build and run the mandatory 6-point pre-deploy gate + 390x844 mobile audit:
   ```bash
   BASE_PATH=/ SITE_URL=https://www.os.cane.capital npm run build
   node /workspace/cane-capital/properties/ops/pre-deploy-gate.mjs --dir dist --domain www.os.cane.capital --skip-lighthouse
   ```
3. Deploy `dist/` to `gh-pages` and push `main`.
4. Run `node /workspace/cane-capital/properties/ops/prelaunch-check.mjs --urls https://www.os.cane.capital/,https://www.os.cane.capital/pricing/` and `node /workspace/cane-capital/properties/ops/revenue-health-check.mjs`.
5. Run one real $1/trial smoke check and verify key issuance, email delivery, `/account/`, and Customer Portal cancel.

## Billing reminder emails (Resend)

The hourly Netlify scheduled function billing-reminders sends a trial reminder 7 days before the trial ends and an annual renewal reminder 30 days before each annual renewal. customer.subscription.trial_will_end and invoice.upcoming are deduplicated fallbacks. Each invoice.payment_failed attempt sends a customer email; Stripe itself performs payment retries according to Dashboard Billing settings. Comp, monitoring and test-seed records are excluded, as are canceled subscriptions and subscriptions scheduled to cancel before the next charge. Delivery records are stored in the caneos-billing-reminders Blob store.

## Transactional email (Resend)

Resend (free): alanknit@cane.capital via Google SSO, domain os.cane.capital verified, API key caneos-netlify-test in Netlify env.

Resend delivery receipts (provider ID, email type and hashed recipient only) are stored in Netlify Blobs under `caneos-email-deliveries`.

Porkbun DNS records for Resend on cane.capital (preserve these existing records):

| Type | Host | Value |
|---|---|---|
| TXT | `resend._domainkey.os` | `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCcpHq3N0cZOyCLpQ6lQvLL+59fSkcpIKrI4+wsQx7jPb3D09z3AQndqXamISLutsvOsJJLNjxzHc6glDrsnGDaegYziAwyfC/a7ocioTr6O1NyZbfqy3sT5Sd/vaieAaC4wk0v1mTivIJHlUOIaibULvWY3s21apB61xI9aMPznQIDAQAB` |
| CNAME | `rsend.os` | `rsend.forge.rmta.net` |
| CNAME | `send.os` | `send.forge.rmta.net` |

## Stage 1 status (Jan 1, 2027, ~1:10 AM CT) — live objects prepared, site NOT flipped

- Live catalog created on acct_1UpwPxFRjauoVXJS (6 products, 12 USD tax-exclusive prices, same lookup keys as the sandbox). Ids: `/home/box/shared/secrets/caneos-live-ids.json`.
- Live portal `bpc_1Uszw7FRjauoVXJS6nLL401t`: plan switching off, quantity changes off, proration off, cancel at period end.
- Live webhook `we_1UszwRFRjauoVXJS2VUhzBPe` (API 2025-02-24.acacia, 9 events). Signing secret: `/home/box/shared/secrets/caneos-stripe-live-whsec` (mode 600).
- Live Stripe Tax active: head office Austin, TX, US 78703; default tax behavior exclusive; 0 registrations (UK VAT still needs Alan).
- Netlify env is still TEST. PURCHASE_LIVE is still false.
- Stage 2 (not run): `node scripts/go-live-flip.mjs --dry-run` lists the Blob cleanup. `CANEOS_CONFIRM_GO_LIVE=1 node scripts/go-live-flip.mjs --execute` runs the full flip and smoke check. Rollback: `CANEOS_CONFIRM_GO_LIVE=1 scripts/go-live-rollback.sh` (add `--restore-blobs` to restore removed Blob records). Test env backup for rollback: `/home/box/shared/secrets/caneos-netlify-test-env-backup.json` (mode 600).

## Grok Bot referral — no paid ads

Alan requested the disclosed Grok Bot referral on Jan 1, 2027 (1:23 AM CT).
No paid ads may point to these CaneOS pages while they carry the referral:

- https://www.os.cane.capital/
- https://www.os.cane.capital/help/
- https://www.os.cane.capital/account/

The install email also carries the referral. Each placement includes: "We earn a credit if you sign up through this link."
