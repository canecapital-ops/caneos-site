# CaneOS subscriber key verification API

Playbook's stateless update server calls this endpoint to check a subscriber key. Stripe webhooks keep the current subscription state in persistent Netlify Blobs, in the site-wide store `caneos-keys`, indexed by the SHA-256 hex of the subscriber key. Each record holds `tier`, `access`, `status`, `paid_through`, `addons` and `customer_ref`. The legacy admin push and outbox are disabled.

## Request

`POST https://timely-manatee-135d41.netlify.app/api/key/verify`

```http
POST /api/key/verify HTTP/1.1
Host: timely-manatee-135d41.netlify.app
Authorization: Bearer <CANEOS_KEY_VERIFY_SECRET>
Content-Type: application/json

{"key_sha256":"0000000000000000000000000000000000000000000000000000000000000000"}
```

`key_sha256` is the SHA-256 of the UTF-8 subscriber key, encoded as exactly 64 lowercase hexadecimal characters. Send only the hash, never the raw key.

## Alternative: Ed25519 signed requests

The endpoint accepts either a valid Bearer secret or a valid Ed25519 signature. A valid signature is sufficient on its own.

- `X-CaneOS-Timestamp`: current Unix time in whole seconds, as decimal digits (for example `String(Math.floor(Date.now() / 1000))`). The request is rejected if the absolute difference from server time is more than 300 seconds.
- `X-CaneOS-Request-Signature`: standard base64 encoding of the 64-byte Ed25519 signature over the UTF-8 timestamp, a literal period (`.`), and the exact raw request body bytes: `"<ts>.<raw request body>"`. Send exactly the bytes that were signed; do not parse and re-serialize the JSON between signing and sending.

Set the Netlify environment variable `CANEOS_UPDATE_PUBLIC_KEY` to the update server's **public** key and redeploy. Accepted formats:

- Raw 32-byte Ed25519 key as standard base64, base64url, or hexadecimal.
- PEM-encoded SPKI public key (`-----BEGIN PUBLIC KEY-----`), including PEM with escaped newline characters (`\n`).
- SPKI DER encoded as base64, base64url, or hexadecimal.

Base64 and base64url public keys may be padded or unpadded. Surrounding whitespace and one pair of surrounding quotes are ignored. If the variable is unset, empty, invalid, or not an Ed25519 public key, signed-request authentication is disabled and Bearer authentication still works.

Authentication failures return HTTP 401 with `{"error":"Unauthorized"}` and the same `WWW-Authenticate: Bearer` header for both methods. Failed signed requests count toward the same failed-authentication rate limit. Within the timestamp window, an identical signed request may be repeated; the caller should create a new signature for each request.

```js
import fs from 'node:fs';
import crypto from 'node:crypto';

const privateKey = crypto.createPrivateKey(fs.readFileSync('/path/to/update-server-ed25519.pem'));
const body = JSON.stringify({ key_sha256: '0'.repeat(64) });
const ts = String(Math.floor(Date.now() / 1000));
const signature = crypto.sign(
  null,
  Buffer.concat([Buffer.from(ts + '.', 'utf8'), Buffer.from(body, 'utf8')]),
  privateKey,
).toString('base64');

const response = await fetch('https://timely-manatee-135d41.netlify.app/api/key/verify', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-CaneOS-Timestamp': ts,
    'X-CaneOS-Request-Signature': signature,
  },
  body,
});
console.log(response.status, await response.json());
```

Keep the private key on the update server. Never send it to this endpoint.

### Replacing the public key

```bash
npx --offline --yes netlify-cli env:set CANEOS_UPDATE_PUBLIC_KEY '<REAL_PUBLIC_KEY>' \
  --site 9ce445b2-2a6c-4a4c-bb4c-06618d03d119 --force
npx --offline --yes netlify-cli deploy --prod --site 9ce445b2-2a6c-4a4c-bb4c-06618d03d119 \
  --dir netlify-publish --functions netlify/functions --skip-functions-cache \
  --message "Replace CaneOS update server public key"
```

Run the pre-deploy checks before redeploying. Replacing the public key and redeploying revokes the previous key.

## Example

```bash
secret="$(cat /home/box/shared/secrets/caneos-key-verify-secret)"
printf 'Authorization: Bearer %s\n' "$secret" | curl -sS -X POST \
  https://timely-manatee-135d41.netlify.app/api/key/verify \
  -H @- -H 'Content-Type: application/json' \
  --data '{"key_sha256":"0000000000000000000000000000000000000000000000000000000000000000"}'
```

## Responses

Successful lookups return HTTP 200 with `Cache-Control: private, max-age=300`.

Valid, paid subscription:

```json
{"valid":true,"plan":"entrepreneur","access":"full","status":"active","paid_through":"2027-12-31T00:00:00Z","addons":[]}
```

Valid trial:

```json
{"valid":true,"plan":"individual","access":"core","status":"trialing","paid_through":"2027-01-14T05:00:00.000Z","addons":[]}
```

Invalid subscription:

```json
{"valid":false,"plan":"individual","access":"core","status":"past_due","paid_through":"2026-12-15T00:00:00Z","addons":[],"last_paid_through":"2026-12-15T00:00:00Z"}
```

Unknown hash, including a key replaced by rotation:

```json
{"valid":false,"status":"unknown"}
```

| HTTP | Meaning |
|---|---|
| 200 | Lookup completed; use `valid` to decide access |
| 400 | Invalid JSON or malformed `key_sha256` |
| 401 | Missing or incorrect bearer secret or request signature |
| 405 | Method other than POST |
| 429 | Rate limited; see `Retry-After` |
| 503 | Storage unavailable; do not treat the key as verified |

## Validity rules

- `active` and `trialing`: valid while the current time is before `paid_through`. Otherwise `lapsed`.
- `canceled`: valid until `paid_through`, preserving the published policy that cancellation keeps access through the end of the paid period. After that, invalid.
- `past_due`, `revoked` and all other statuses: invalid.
- Refund or fraud revokes the key immediately. Rotating a key deletes the old hash and stores the new one.
- Each add-on is stored as `{"id":"family_addon","quantity":1}` or `{"id":"extra_seat","quantity":N}`.

The authenticated caller may cache responses privately for up to five minutes. Never cache beyond `paid_through`; a revocation can otherwise remain cached for up to five minutes.

Rate limiting is per function instance: 1,200 authenticated requests per IP per minute and 30 failed authentication attempts per IP per minute.

## Test records

`node scripts/seed-test-keys.mjs` writes two generated test keys only to `/home/box/shared/secrets/caneos-test-keys.txt` (mode 600) and stores their records in Netlify Blobs. The script prints only hashes and entitlement data. Re-running it reuses the same keys. Remove both seeded records from `caneos-keys` before the live launch.

## Live monitoring records

The daily live health check and Playbook's daily update-server check use the dedicated monitoring keys in `/home/box/shared/secrets/caneos-monitoring-keys.txt` (mode 600): `active_full` and `past_due`. These records have `monitoring: true` and `internal: true`, and use reserved `monitoring_` customer references. They have no Stripe customer or subscription. `netlify/lib/monitoring.mjs` excludes them from customer and revenue counts and from first-conversion detection. Go-live cleanup and rollback restoration preserve them. Do not mark these records as `test_seed`.

## Complimentary family (comp) records

Alan's approved family members (see `/workspace/playbook/caneos-comp-accounts.md`) get complimentary CaneOS access, issued directly by Cane Capital and never through Stripe Checkout. `node scripts/issue-comp-keys.mjs` writes one live key per person only to `/home/box/shared/secrets/caneos-comp-keys.txt` (mode 600), as `name=<key>`, and stores key records (`comp: true`, `internal: true`, `customer_ref: comp_<name>`, tier `executive`, access `full`, `paid_through: null`) plus subscriber records under `email:<name>@comp.caneos.invalid`. Comp keys verify `valid: true` with full Executive access and never expire; only `status: "revoked"` (set only if Alan removes the person) ends access. `saveSubscriber` never modifies an existing comp record, so Stripe webhooks, dunning, cancellation, refund and plan-change writes cannot change them, and self-serve key rotation refuses them. Comp records have no Stripe customer or subscription, are excluded from customer and revenue counts, and are preserved by go-live cleanup and rollback restoration. Do not mark them `test_seed` or `monitoring`.
