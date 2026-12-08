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

The Worker accepts the existing root webhook path and explicit `/webhook/telegram`. When `TELEGRAM_WEBHOOK_SECRET` is configured, each update must carry the matching `X-Telegram-Bot-Api-Secret-Token` header.

Configure Telegram's webhook URL as `https://website-bot.bobbyjohon8585.workers.dev/webhook/telegram` and use the same secret in Telegram's `setWebhook.secret_token` parameter. Keep the secret out of shell history and logs. For backwards compatibility, requests are temporarily accepted without verification while the secret is absent, with a warning; configure it to activate verification.

CLI examples (run in a trusted terminal and enter values when prompted):

```sh
npx wrangler secret put TELEGRAM_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put PAYSTACK_SECRET_KEY
npx wrangler secret put ADMIN_CHAT_ID
```

## Generated website isolation

Generated customer HTML receives a restrictive Content Security Policy sandbox. Inline and HTTPS scripts, HTTPS forms, and popups are allowed, but same-origin privileges and top-level navigation are not. This reduces the ability of generated code to access Worker-origin cookies/storage or navigate bot/payment routes. Prefer HTTPS assets. Features relying on local storage, cookies, non-HTTPS assets, or top-level redirects may need adjustment. Generated websites remain public by design.

Blog pages escape user content and use a stricter script/form-blocking policy.

## Queue and payment reliability

Queue job IDs are recorded in a D1 idempotency ledger. Completed jobs are acknowledged without rerunning generation; failed jobs release their lease for retry, and stale leases can be reclaimed. Paystack still requires a valid HMAC signature and successful server-side verification. Payment authorization URLs are no longer sent to third-party URL shorteners.

## Verification

Run `npm test` and `node --check worker.js`. Before real payments, test a purchase, failed payment/retry, extra-edit purchase, and duplicate webhook in Paystack test mode. Verify that Telegram requests with a wrong webhook secret receive HTTP 401.
