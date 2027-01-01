#!/usr/bin/env bash
# Single-command rollback for the CaneOS go-live flip.
# Restores the test Netlify env (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PORTAL_CONFIGURATION_ID)
# from /home/box/shared/secrets/caneos-netlify-test-env-backup.json, sets PURCHASE_LIVE=false in one commit,
# rebuilds and redeploys gh-pages, and redeploys the Netlify functions.
# Add --restore-blobs to also restore the sandbox/test Blob records removed at go-live.
# Requires CANEOS_CONFIRM_GO_LIVE=1. Never prints secrets.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/go-live-flip.mjs --rollback "$@"
