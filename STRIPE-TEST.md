# CaneOS Stripe test mode

Status as of Jan 1, 2027, 12:55 AM CT: **sandbox purchase path deployed and tested.** Stripe sandbox "Cane OS Test": acct_1UszNVFVUzmO5W2H. No live objects were created. PURCHASE_LIVE remains false and public site buttons are unchanged.

Prices are looked up by Stripe lookup key; no price-ID environment variables are required. All 12 prices are USD and tax-exclusive.

| Product | Product ID | Monthly price | Annual price |
|---|---|---|---|
| CaneOS Individual | prod_Vup9NFHxvbWWiu | $29 — price_1UszVEFVUzmO5W2H4lDwe9Ce | $299 — price_1UszVFFVUzmO5W2HtGaFFATD |
| CaneOS Family | prod_Vup97ZTve8G2qH | $49 — price_1UszVHFVUzmO5W2HEmGxp7Ys | $499 — price_1UszVHFVUzmO5W2Hj4ThwKq8 |
| CaneOS Entrepreneur | prod_Vup9bK5m4EytuK | $99 — price_1UszVJFVUzmO5W2HfbeFdyWg | $999 — price_1UszVJFVUzmO5W2HgumHEKGp |
| CaneOS Executive | prod_Vup9g2mSr7ITUF | $999 — price_1UszVLFVUzmO5W2HknCQ9Uhi | $9999 — price_1UszVNFVUzmO5W2HHwDRETAk |
| CaneOS Family Add-on | prod_Vup9QO8IkbkYi9 | $29 — price_1UszVOFVUzmO5W2H3mpgP8OX | $299 — price_1UszVPFVUzmO5W2H792A88L5 |
| CaneOS Extra Executive Seat | prod_Vup97fwWu1g7cK | $99 — price_1UszVRFVUzmO5W2Hccs8rwi6 | $999 — price_1UszVRFVUzmO5W2HYkKh79tg |

- Customer Portal configuration: bpc_1UszVSFVUzmO5W2HU4H9n6vd
- Webhook: we_1UszW2FVUzmO5W2HJX5WxR42 — https://timely-manatee-135d41.netlify.app/api/webhook (9 events, API version 2025-02-24.acacia)
- Netlify deploy: 6b374c7f7b6bcea82a78d2c2 (https://6b374c7f7b6bcea82a78d2c2--timely-manatee-135d41.netlify.app)
- Netlify environment: STRIPE_SECRET_KEY (test), STRIPE_WEBHOOK_SECRET, STRIPE_PORTAL_CONFIGURATION_ID, SESSION_SECRET. Existing update-server and email variables were preserved.
- Stripe Tax: active; head office Austin, TX, US 78703; default tax behavior exclusive; 0 tax registrations.
- Portal: cancellation at period end; plan switching OFF, quantity changes OFF, proration OFF (updated Jan 1, 2027 ~1:20 AM CT). Stripe cannot limit portal switching to downgrades, so upgrades, downgrades and add-on changes go through `/api/plan-change`.
- Full audit: [audit/e2e-2027-01-01T06-55-26-182Z.md](audit/e2e-2027-01-01T06-55-26-182Z.md) and [audit/e2e-2027-01-01T06-55-26-182Z.json](audit/e2e-2027-01-01T06-55-26-182Z.json).

## Results

| Check | Status | Evidence |
|---|---|---|
| Purchase | PASS | Hosted Stripe sandbox Checkout completed in a separate headless browser with test card 4242. 14-day trial started with card collected; cs_test_a0XugNzKy6Hx2yOfzOflgJbXm6zPkCbJy7SM73dECO0CrnfYZoowoISHjJ, customer cus_VupFBxlbJjytgj, subscription sub_1UszbRFVUzmO5W2Hsr3dyVUi. |
| Webhook | PASS | 8 actual Stripe events were processed by the deployed backend; Stripe reports zero pending deliveries for each. Webhook endpoint returns 200 after processing. |
| Key issued and verified | PASS | Subscriber key revealed once through the account API; second reveal returned 409. POST /api/key/verify with Bearer authentication returned 200 and valid=true, trialing, core. |
| Install email | PASS | Resend accepted one setup email, id 01a2cfff-dca4-741b-8f2d-849db6eb9a49. Magic-link email id 01a2d003-4820-7c31-8d24-b3292c858abd. Resend key is send-only, so inbox delivery was not independently confirmed. |
| Account page and magic link | PARTIAL | The account page at https://www.os.cane.capital/account/ signed in through a one-time link, displayed the subscription, and set an HttpOnly Secure cookie. The emailed magic link was sent, but this run had no access to that mailbox; the browser test used a separate equivalent one-time token created in Netlify Blobs. |
| Customer Portal | PASS | Authenticated portal API created a billing.stripe.com session (opened with HTTP 200); unauthenticated request returned 401. Cancellation was completed in the portal UI. |
| Cancel and expiry | PASS | Portal cancellation set cancel_at_period_end=true; key remained valid until trial end. A separate test-clock subscription linked to the same test subscriber ended as canceled after advancing the clock. Deployed verification uses real time; a temporary canceled key record with a past end date returned valid=false and was deleted. |
| Declined card | PASS | Hosted Checkout with 4000 0000 0000 0002 showed "Your card was declined. Try another payment method or card." No subscription, subscriber, key, or email resulted. API decline also returned 402 card_declined with no key issued. |
| Billing countries | PASS | US, CA, GB, AU and NZ are supported in test mode. Stripe hosted Checkout still displays all countries; the webhook cancels unsupported-country subscriptions before issuing a key. A signed simulated DE checkout event canceled its sandbox subscription and issued no key. Live GB purchases are blocked until UK VAT registration; implemented and unit-tested only, with no live Stripe calls. |
| Tax US | PASS | automatic_tax enabled; Checkout and invoice preview completed. $29.00 subscription, tax $0.00 (not_collecting, no tax registrations). Calculation taxcalc_1UszivFVUzmO5W2HScPhf1zi. |
| Tax CA | PASS | automatic_tax enabled; Checkout and invoice preview completed. $29.00 subscription, tax $0.00 (not_collecting, no tax registrations). Calculation taxcalc_1UszivFVUzmO5W2HgDRMWLCz. |
| Tax GB | PASS | automatic_tax enabled; Checkout and invoice preview completed. $29.00 subscription, tax $0.00 (not_collecting, no tax registrations). Calculation taxcalc_1UszivFVUzmO5W2HscLVur87. |
| Tax AU | PASS | automatic_tax enabled; Checkout and invoice preview completed. $29.00 subscription, tax $0.00 (not_collecting, no tax registrations). Calculation taxcalc_1UszivFVUzmO5W2Hz4ZnCj7q. |
| Tax NZ | PASS | automatic_tax enabled; Checkout and invoice preview completed. $29.00 subscription, tax $0.00 (not_collecting, no tax registrations). Calculation taxcalc_1UszivFVUzmO5W2Hj5EfnTGy. |
| Checklist | PASS | scripts/e2e-checklist.mjs: 24 PASS, 0 FAIL, 0 SKIP (audit/e2e-2027-01-01T06-48-12-332Z.json). |
| Unit tests and build | PASS | 27 unit tests passed and the Astro build passed before the final deployment and after testing. |
| Prelaunch check | PASS | Prelaunch check passed before and after. |
| Static pre-deploy gate | FAIL | Same 35 pre-existing static-site defects before and after: missing disclosure/advertise pages, www canonical URLs, tracking tags, account-page noindex, and missing route baseline. Only the Netlify backend was deployed; the static site was not changed. |

## Issues and fixes

- The main checkout lacked the stripe dependency because its node_modules symlink points to another project. Ran commands in the current worktree /workspace/caneos-key-verify, which has the dependencies.
- Netlify rejected scoped environment variables on the free account (403). Created them with default scopes.
- The portal configuration initially had no rule to defer downgrades. Added decreasing_item_amount scheduling and made the setup script apply it to new and existing configurations.
- The first checklist run failed its account check because the portal used a synthetic customer. The checklist now creates and deletes a real sandbox customer; rerun passed.
- Netlify Blobs stored plus-addressed email records under a key with a space, so the subscriber could not sign in. Percent encoding worked through the external API but not in deployed Functions. Encoded unusual keys as hex and migrated the test records; normal existing keys are unchanged.
- Checkout only validated the optional country request field. The webhook now validates the actual billing address and cancels unsupported subscriptions without issuing a key. Live-mode GB is blocked until the code is deliberately changed after UK VAT registration.
- Default headless Chrome had HTTP/2 errors loading Stripe Checkout. Retrying with HTTP/2 disabled loaded the page.
- Webhook API version was pinned to 2025-02-24.acacia to match the backend; subscription handlers also accept the newer item-level current_period_end.

## Before live payments

- Remove sandbox subscriber, key, customer-index, and pending-reveal records from Netlify Blobs, including the two seeded test keys and the temporary seeded subscriber, per GO-LIVE.md. The sandbox purchase records were retained for audit.
- The original Checkout subscription sub_1UszbRFVUzmO5W2Hsr3dyVUi is set to cancel at the end of its trial. The test-clock subscription sub_1UsziKFVUzmO5W2H9JcwA64v is canceled.
- Pin live webhook endpoints to Stripe API version 2025-02-24.acacia.
- GB billing remains blocked in live mode in netlify/lib/plans.mjs until UK VAT registration is complete.

## Plan changes without proration (Jan 1, 2027, ~1:25 AM CT)

- `GET /api/plan-change` lists options; `GET /api/plan-change?tier=entrepreneur&interval=monthly` (or `?addon=family_addon&quantity=1`) previews the exact charge and new renewal date; `POST /api/plan-change` with the same JSON applies it; `POST` `{ "action": "cancel_scheduled" }` cancels a scheduled downgrade. Session cookie required.
- Upgrades: full new price now, billing period restarts today, `proration_behavior: none`, `billing_cycle_anchor: now`, `payment_behavior: pending_if_incomplete`.
- Downgrades: subscription schedule, new plan at period end, $0 now.
- Add-ons: item added with no proration, then one invoice at full add-on price.
- During trial: change applies now, trial end unchanged, nothing charged.
- Sandbox re-test: [audit/plan-change-2027-01-01T07-22-47-089Z.md](audit/plan-change-2027-01-01T07-22-47-089Z.md).
