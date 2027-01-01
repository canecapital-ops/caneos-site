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
| 401 | Missing or incorrect bearer secret |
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
