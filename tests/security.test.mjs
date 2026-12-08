import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { constantTimeEqual, verifyTelegramWebhook, isValidTelegramUpdate } from "../security.mjs";

class MemoryKV {
  constructor() { this.data = new Map(); }
  async get(key, type) {
    const value = this.data.get(key);
    if (value == null) return null;
    return type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) { this.data.set(key, String(value)); }
  async delete(key) { this.data.delete(key); }
}
function makeEnv(overrides = {}) {
  return {
    SITES: new MemoryKV(),
    TELEGRAM_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    ADMIN_CHAT_ID: "777",
    JOB_QUEUE: { sent: [], async send(job) { this.sent.push(job); } },
    ...overrides
  };
}
function telegramRequest(update, secret = "test-webhook-secret", path = "/webhook/telegram") {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
    body: JSON.stringify(update)
  });
}
let originalFetch;
test.beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
});
test.afterEach(() => { globalThis.fetch = originalFetch; });

test("constantTimeEqual compares values", () => {
  assert.equal(constantTimeEqual("secret-token", "secret-token"), true);
  assert.equal(constantTimeEqual("secret-token", "secret-tokeN"), false);
  assert.equal(constantTimeEqual("short", "longer"), false);
});
test("Telegram webhook secret is checked when configured", () => {
  const good = new Request("https://example.test", { headers: { "x-telegram-bot-api-secret-token": "expected-secret" } });
  const bad = new Request("https://example.test", { headers: { "x-telegram-bot-api-secret-token": "wrong-secret" } });
  assert.deepEqual(verifyTelegramWebhook(good, "expected-secret"), { ok: true, configured: true });
  assert.deepEqual(verifyTelegramWebhook(bad, "expected-secret"), { ok: false, configured: true });
  assert.deepEqual(verifyTelegramWebhook(bad, ""), { ok: true, configured: false });
});
test("Telegram update envelopes require a valid update ID and safely ignore unsupported event types", () => {
  assert.equal(isValidTelegramUpdate({ update_id: 1, message: { chat: { id: 42 }, text: "/start" } }), true);
  assert.equal(isValidTelegramUpdate({ update_id: 2, callback_query: { id: "q", data: "ok", message: { chat: { id: 42 } } } }), true);
  assert.equal(isValidTelegramUpdate({ update_id: 3, edited_message: { chat: { id: 42 }, text: "edited" } }), true);
  assert.equal(isValidTelegramUpdate({ update_id: -1, message: { chat: { id: 42 }, text: "/start" } }), false);
  assert.equal(isValidTelegramUpdate({ update_id: "1", message: { chat: { id: 42 }, text: "/start" } }), false);
  assert.equal(isValidTelegramUpdate({ message: { chat: { id: 42 } } }), false);
  assert.equal(isValidTelegramUpdate(null), false);
});
test("Telegram webhook rejects a wrong secret before handling an update", async () => {
  const env = makeEnv();
  const response = await worker.fetch(telegramRequest({ update_id: 10, message: { chat: { id: 42 }, text: "/start" } }, "wrong-secret"), env, {});
  assert.equal(response.status, 401);
});
test("admin can register a secure webhook without terminal commands", async () => {
  const env = makeEnv();
  let registration;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("/setWebhook")) registration = { url: String(url), body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const response = await worker.fetch(telegramRequest(
    { update_id: 101, message: { chat: { id: 777 }, text: "/securewebhook" } }
  ), env, {});
  assert.equal(response.status, 200);
  assert.match(registration.url, /\/setWebhook$/);
  assert.equal(registration.body.url, "https://website-bot.bobbyjohon8585.workers.dev/webhook/telegram");
  assert.match(registration.body.secret_token, /^[a-f0-9]{64}$/);
  assert.equal(await env.SITES.get("telegram_webhook_secret"), registration.body.secret_token);
  const protectedUpdate = await worker.fetch(telegramRequest(
    { update_id: 102, message: { chat: { id: 42 }, text: "/start" } },
    registration.body.secret_token
  ), env, {});
  assert.equal(protectedUpdate.status, 200);
});

test("non-admin cannot register or rotate the Telegram webhook secret", async () => {
  const env = makeEnv();
  await env.SITES.put("telegram_webhook_secret", "existing-secret");
  let setWebhookCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/setWebhook")) setWebhookCalls++;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const response = await worker.fetch(telegramRequest(
    { update_id: 103, message: { chat: { id: 123 }, text: "/securewebhook" } }
  ), env, {});
  assert.equal(response.status, 200);
  assert.equal(setWebhookCalls, 0);
  assert.equal(await env.SITES.get("telegram_webhook_secret"), "existing-secret");
});

test("Telegram update IDs are deduplicated", async () => {
  const env = makeEnv();
  let telegramCalls = 0;
  globalThis.fetch = async () => { telegramCalls++; return new Response("{}", { status: 200 }); };
  const update = { update_id: 11, message: { chat: { id: 42 }, text: "/start" } };
  const first = await worker.fetch(telegramRequest(update), env, {});
  const second = await worker.fetch(telegramRequest(update), env, {});
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(telegramCalls, 1);
});
test("a selected package consumes the next ordinary message as the website brief", async () => {
  const env = makeEnv();
  await worker.fetch(telegramRequest({ update_id: 20, message: { chat: { id: 42 }, text: "/newsite" } }), env, {});
  await worker.fetch(telegramRequest({ update_id: 21, message: { chat: { id: 42 }, text: "starter" } }), env, {});
  await worker.fetch(telegramRequest({ update_id: 22, message: { chat: { id: 42 }, text: "I need a business website for a bakery." } }), env, {});
  assert.equal(env.JOB_QUEUE.sent.length, 1);
  assert.equal(env.JOB_QUEUE.sent[0].tier, "Starter");
  assert.equal(env.JOB_QUEUE.sent[0].userText, "I need a business website for a bakery.");
  assert.equal(await env.SITES.get("tier_42"), null);
});
test("public site responses serve customer HTML without a restrictive CSP", async () => {
  const env = makeEnv();
  await env.SITES.put("site_abc123", JSON.stringify({ html: "<!doctype html><html><body>ok</body></html>", paid: true }));
  const response = await worker.fetch(new Request("https://worker.test/site/abc123"), env, {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), null);
  assert.match(response.headers.get("content-type"), /text\/html/);
});

test("admin command authorization uses the configured chat ID", async () => {
  const env = makeEnv();
  const sent = [];
  globalThis.fetch = async (url, options) => { sent.push(JSON.parse(options.body)); return new Response("{}", { status: 200 }); };
  const denied = await worker.fetch(telegramRequest({ update_id: 31, message: { chat: { id: 123 }, text: "/reply 42 hello" } }), env, {});
  assert.equal(denied.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, 123);
  assert.equal(sent[0].text, "Not authorized.");
  sent.length = 0;
  const allowed = await worker.fetch(telegramRequest({ update_id: 32, message: { chat: { id: 777 }, text: "/reply 42 hello there" } }), env, {});
  assert.equal(allowed.status, 200);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].chat_id, "42");
  assert.equal(sent[0].text, "hello there");
});
