# WebPanda Phase 3 Security & Operations

## Cloudflare Worker configuration

Set these in Workers > website-bot > Settings > Variables and Secrets:

- `TELEGRAM_TOKEN` — Telegram bot token (secret).
- `TELEGRAM_WEBHOOK_SECRET` — random Telegram webhook secret, 1–256 characters using letters, numbers, underscores, or hyphens.
- `GEMINI_API_KEY` — Gemini API key (secret).
- `PAYSTACK_SECRET_KEY` — Paystack secret key.
- `ADMIN_CHAT_ID` — numeric Telegram chat ID allowed to use `/reply` and receive paid-domain alerts. Keep protected.

Do not commit credentials or paste them into chat, logs, or screenshots. Preserve existing secret values; rotate only when ready to update provider configuration too.

## Enable Telegram webhook verification

Add a random `TELEGRAM_WEBHOOK_SECRET` as a Cloudflare Worker secret. The Worker has a five-minute scheduled trigger and automatically registers `https://website-bot.bobbyjohon8585.workers.dev/webhook/telegram` with Telegram using `setWebhook.secret_token`. No terminal command or Telegram setup command is needed. Incoming updates are then checked against the configured secret.

The Worker stores only a SHA-256 fingerprint in KV to avoid repeating registration on every scheduled run. Changing the Cloudflare secret causes the next scheduled run to register the new value. If Telegram's API call fails, the Worker logs the failure and retries on a later scheduled run.

CLI examples (optional; not needed for the in-bot setup):

```sh
npx wrangler secret put TELEGRAM_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put PAYSTACK_SECRET_KEY
npx wrangler secret put ADMIN_CHAT_ID
```


## Queue and payment reliability

Queue job IDs are recorded in a D1 idempotency ledger. Completed jobs are acknowledged without rerunning generation; failed jobs release their lease for retry, and stale leases can be reclaimed. Paystack still requires a valid HMAC signature and successful server-side verification. Payment authorization URLs are no longer sent to third-party URL shorteners.

## Verification

Run `npm test` and `node --check worker.js`. Before real payments, test a purchase, failed payment/retry, extra-edit purchase, and duplicate webhook in Paystack test mode. Verify that Telegram requests with a wrong webhook secret receive HTTP 401.
