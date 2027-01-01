# CaneOS Go-Live Runbook

Use this checklist when Alan approves flipping CaneOS from waitlist to live self-serve payments.

## Architecture
- **Static site:** `https://www.os.cane.capital/` (Astro static build on GitHub Pages `gh-pages` branch).
- **Serverless API + Forms:** `https://timely-manatee-135d41.netlify.app/api/*` (Netlify Functions + Netlify Blobs, free tier; preserves `caneos-waitlist` and `caneos-newsletter` Netlify Forms).
- **Update server push:** `POST {CANEOS_UPDATE_BASE}/v1/admin/keys` and `DELETE {CANEOS_UPDATE_BASE}/v1/admin/keys/<key_sha256>`, signed with `X-CaneOS-Timestamp` and `X-CaneOS-Admin-Signature: sha256=<HMAC-SHA256>`.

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
   - `charge.refunded`
   - `radar.early_fraud_warning.created`
   - `charge.dispute.created`
4. Set Netlify env vars on `timely-manatee-135d41`:
   - `STRIPE_SECRET_KEY` (`sk_test_...`)
   - `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
   - `STRIPE_PORTAL_CONFIGURATION_ID` (from `stripe-setup.mjs` output)
   - `SESSION_SECRET` (32+ random bytes hex)
   - `CANEOS_UPDATE_BASE` and `CANEOS_ADMIN_SECRET` (from Playbook)
   - `EMAIL_PROVIDER` (`test` until transactional email provider is approved; then `resend` or `gmail`)
5. Run `node scripts/e2e-checklist.mjs` against the sandbox and confirm all 11 items pass (including US/CA/GB/AU/NZ Stripe Tax calculations).

## Step 2 — Switch to Live Stripe (Requires Alan's Explicit Approval)
1. Confirm UK VAT registration status if selling to GB (or keep GB restricted until approved).
2. Create live products, prices, and portal configuration:
   ```bash
   STRIPE_SECRET_KEY=sk_live_... CONFIRM_LIVE_STRIPE=YES node scripts/stripe-setup.mjs --allow-live
   ```
3. Register the **live** Stripe webhook endpoint `https://timely-manatee-135d41.netlify.app/api/webhook` with the same 9 events above.
4. Update Netlify env vars on `timely-manatee-135d41` to live values:
   - `STRIPE_SECRET_KEY=sk_live_...`
   - `STRIPE_WEBHOOK_SECRET=whsec_...` (live endpoint secret)
   - `STRIPE_PORTAL_CONFIGURATION_ID=bpc_...` (live portal config id)
   - `EMAIL_PROVIDER=resend` (or `gmail`) + provider credentials, `EMAIL_FROM=CaneOS <support@cane.capital>`
   - Live `CANEOS_UPDATE_BASE` and `CANEOS_ADMIN_SECRET`
5. Flush any queued outbox items if needed:
   ```bash
   curl -X POST https://timely-manatee-135d41.netlify.app/api/outbox/flush -H "Authorization: Bearer $CANEOS_ADMIN_SECRET"
   ```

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
