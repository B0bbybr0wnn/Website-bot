import { constantTimeEqual, verifyTelegramWebhook, isValidTelegramUpdate } from "./security.mjs";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/webhook/paystack") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      return await handlePaystackWebhook(request, env);
    }
    const postMatch = url.pathname.match(/^\/blog\/([a-zA-Z0-9]+)\/([a-z0-9-]+)$/i);
    if (postMatch && request.method === "GET") return await handleBlogPostPage(postMatch[1], postMatch[2], env);
    const mediaMatch = url.pathname.match(/^\/media\/([a-f0-9]{24}\.(?:jpg|jpeg|png|webp|gif))$/i);
    if (mediaMatch && (request.method === "GET" || request.method === "HEAD")) return await handleMediaAsset(request, mediaMatch[1], env);
    const blogMatch = url.pathname.match(/^\/blog\/([a-zA-Z0-9]+)$/);
    if (blogMatch && request.method === "GET") return await handleBlogPage(blogMatch[1], env);
    const siteMatch = url.pathname.match(/^\/site\/([a-zA-Z0-9]+)$/);
    if (siteMatch && request.method === "GET") {
      const siteId = siteMatch[1], data = await env.SITES.get(`site_${siteId}`, "json");
      if (!data || typeof data.html !== "string") return new Response("Site not found", { status: 404 });
      // Render latest saved customer assets on every visit, including older shared links.
      let html = ensureUploadedAssetsApplied(data.html, data.assets || []);
      if (!data.paid) {
        const banner = `<div style="position:fixed;top:0;left:0;right:0;background:#ff6b00;color:white;padding:10px;text-align:center;font-family:sans-serif;font-weight:bold;font-size:14px;z-index:99999;box-shadow:0 2px 8px rgba(0,0,0,0.2);">🔒 PREVIEW MODE — Pay to unlock your full website</div><div style="position:fixed;bottom:0;left:0;right:0;background:#ff6b00;color:white;padding:10px;text-align:center;font-family:sans-serif;font-weight:bold;font-size:14px;z-index:99999;box-shadow:0 -2px 8px rgba(0,0,0,0.2);">🔒 PREVIEW MODE — Pay to unlock your full website</div>`;
        html = html.replace(/<body([^>]*)>/i, `<body$1>${banner}`);
      }
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (request.method !== "POST") return new Response("Bot is running.", { status: 200 });
    if (url.pathname !== "/" && url.pathname !== "/webhook/telegram") return new Response("Not found", { status: 404 });
    const auth = verifyTelegramWebhook(request, env.TELEGRAM_WEBHOOK_SECRET);
    if (!auth.ok) return new Response("Unauthorized", { status: 401 });
    if (!auth.configured) console.warn("TELEGRAM_WEBHOOK_SECRET is not configured; Telegram webhook requests are temporarily unauthenticated.");
    if (!env.TELEGRAM_TOKEN) return new Response("Bot is not configured", { status: 503 });
    if (Number(request.headers.get("content-length") || 0) > 1048576) return new Response("Payload too large", { status: 413 });
    const raw = await request.text();
    if (raw.length > 1048576) return new Response("Payload too large", { status: 413 });
    let update;
    try { update = JSON.parse(raw); } catch (_) { return new Response("Invalid JSON", { status: 400 }); }
    if (!isValidTelegramUpdate(update)) return new Response("Invalid Telegram update", { status: 400 });
    console.log("Telegram webhook received update.", { updateId: update.update_id ?? null, hasMessage: Boolean(update.message), hasText: typeof update.message?.text === "string", hasCallback: Boolean(update.callback_query), textLength: typeof update.message?.text === "string" ? update.message.text.length : 0 });
    const updateKey = update.update_id == null ? null : `telegram_update_${update.update_id}`;
    if (updateKey && await env.SITES.get(updateKey) === "done") return new Response("OK", { status: 200 });
    if (update.callback_query) await handleCallbackQuery(update.callback_query, env);
    else await handleUpdate(update, env);
    if (updateKey) await env.SITES.put(updateKey, "done", { expirationTtl: 86400 });
    return new Response("OK", { status: 200 });
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const job = message.body || {}, jobId = String(job.jobId || "");
      if (!jobId) { console.error("Discarding queue message without a jobId."); message.ack(); continue; }
      try {
        const claim = await claimQueueJob(jobId, env);
        if (claim === "processed") { message.ack(); continue; }
        // A different delivery owns this job, or it is waiting for its scheduled retry.
        // Acknowledge duplicate deliveries rather than multiplying queue retries.
        if (claim === "busy") { message.ack(); continue; }
        try {
          if (job.isTweak) await processTweakJob(job, env);
          else await processNewSiteJob(job, env);
          await completeQueueJob(jobId, env);
          message.ack();
        } catch (err) { throw err; }
      } catch (err) {
        if (err?.code === "GROQ_RATE_LIMIT") {
          // This is a recoverable provider throttle, not a failed customer job.
          // Persist the retry count in the re-enqueued payload because queue.send()
          // creates a fresh message whose delivery-attempt counter starts over.
          try {
            const rateRetries = Math.max(0, Number(job.groqRateLimitRetries || 0)) + 1;
            const providerWait = Math.max(15, Number(err.retryAfterSeconds || 30));
            const backoff = Math.min(300, 30 * Math.pow(2, Math.min(rateRetries - 1, 4)));
            const delaySeconds = Math.min(600, Math.max(providerWait + 5, backoff));
            const retryJob = { ...job, groqRateLimitRetries: rateRetries, lastGroqRateLimitAt: Date.now() };
            console.warn("Groq rate limit; preserving and rescheduling customer job.", {
              jobId, retry: rateRetries, providerWaitSeconds: providerWait, delaySeconds
            });
            const noticeKey = `groq_rate_notice_${jobId}`;
            if (!await env.SITES.get(noticeKey)) {
              await sendMessage(env.TELEGRAM_TOKEN, job.chatId,
                `⏳ The AI service is busy right now. Your request is safely queued and will retry automatically in about ${delaySeconds} seconds. You don't need to send it again.`);
              await env.SITES.put(noticeKey, "sent", { expirationTtl: 3600 });
            }
            await env.JOB_QUEUE.send(retryJob, { delaySeconds });
            await releaseQueueJob(jobId, env, Date.now() + delaySeconds * 1000);
            message.ack();
            continue;
          } catch (retryError) {
            console.error("Could not reschedule Groq rate-limited job:", retryError.message);
            message.retry({ delaySeconds: 60 });
            continue;
          }
        }
        console.error("Queue job error:", err.message);
        if (err?.code === "GEMINI_DAILY_QUOTA" || err?.code === "PROVIDER_UNAVAILABLE") {
          try {
            const noticeKey = `gemini_quota_notice_${jobId}`;
            if (!await env.SITES.get(noticeKey)) {
              const waitMinutes = Math.max(1, Math.ceil(Number(err.retryAfterSeconds || 3600) / 60));
              await sendMessage(env.TELEGRAM_TOKEN, job.chatId,
                `⏳ The AI website builder is temporarily unavailable. Your request is safely queued and will retry automatically in about ${waitMinutes} minutes. You don't need to send it again.`);
              await env.SITES.put(noticeKey, "sent", { expirationTtl: 86400 });
            }
          } catch (notifyError) {
            console.error("Could not send Gemini quota notice:", notifyError.message);
          }
          const delaySeconds = Math.min(86400, Math.max(60, Number(err.retryAfterSeconds || 3600)));
          await env.JOB_QUEUE.send(job, { delaySeconds });
          await releaseQueueJob(jobId, env, Date.now() + delaySeconds * 1000);
          message.ack();
          continue;
        }
        const attempts = Number(message.attempts || 1);
        if (job.isTweak && attempts >= 3) {
          try {
            const sites = await env.SITES.get(`sites_${job.chatId}`, "json") || [];
            const siteNumber = sites.findIndex(site => String(site.siteId) === String(job.siteId)) + 1;
            const retryHint = siteNumber > 0 ? `You can try again with /edit${siteNumber}.` : "Open /mysites and select the website to try again.";
            await sendMessage(env.TELEGRAM_TOKEN, job.chatId,
              `⚠️ I couldn't complete that website edit after several attempts. Your existing website has been kept safe. If the change wasn't applied, your edit credit was not used.\n\n${retryHint}\n\nIf the preview already shows your requested change, no need to submit it again.`);
            await completeQueueJob(jobId, env);
            message.ack();
          } catch (notifyError) {
            console.error("Could not notify user about failed edit:", notifyError.message);
            await releaseQueueJob(jobId, env, Date.now() + 60000);
            message.retry({ delaySeconds: 60 });
          }
        } else if (!job.isTweak && attempts >= 3) {
          try {
            await sendMessage(env.TELEGRAM_TOKEN, job.chatId,
              "⚠️ I couldn't produce a website that met your selected plan and brief after several attempts. I haven't created a preview or requested payment. Please send /newsite to try again; your existing websites are safe.");
            await completeQueueJob(jobId, env);
            message.ack();
          } catch (notifyError) {
            console.error("Could not notify user about failed website quality check:", notifyError.message);
            await releaseQueueJob(jobId, env, Date.now() + 60000);
            message.retry({ delaySeconds: 60 });
          }
        } else {
          const delaySeconds = Math.min(60, attempts * 15);
          await releaseQueueJob(jobId, env, Date.now() + delaySeconds * 1000);
          message.retry({ delaySeconds });
        }
      }
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(ensureTelegramWebhook(env));
  }
};

async function ensureTelegramWebhook(env) {
  console.log("Telegram webhook diagnostic: scheduled check started.", {
    tokenConfigured: Boolean(env.TELEGRAM_TOKEN),
    secretConfigured: Boolean(env.TELEGRAM_WEBHOOK_SECRET)
  });

  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    console.warn("Telegram webhook diagnostic: check skipped because a required secret is missing.");
    return;
  }

  const webhookUrl = "https://website-bot.bobbyjohon8585.workers.dev/webhook/telegram";
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.TELEGRAM_WEBHOOK_SECRET));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");

    console.log("Telegram webhook diagnostic: reading saved secret fingerprint.");
    const savedFingerprint = await env.SITES.get("telegram_webhook_secret_fingerprint");
    console.log("Telegram webhook diagnostic: saved fingerprint read completed.", {
      fingerprintPresent: Boolean(savedFingerprint),
      fingerprintMatches: savedFingerprint === fingerprint
    });

    console.log("Telegram webhook diagnostic: requesting getWebhookInfo.");
    const infoResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getWebhookInfo`, {
      method: "GET",
      signal: AbortSignal.timeout(10000)
    });
    console.log("Telegram webhook diagnostic: getWebhookInfo HTTP response.", {
      status: infoResponse.status,
      ok: infoResponse.ok
    });

    let currentWebhookUrl = "";
    let telegramInfo = null;
    if (infoResponse.ok) {
      telegramInfo = await infoResponse.json();
      console.log("Telegram webhook diagnostic: getWebhookInfo parsed.", {
        telegramOk: Boolean(telegramInfo?.ok),
        pendingUpdateCount: Number(telegramInfo?.result?.pending_update_count || 0),
        hasLastError: Boolean(telegramInfo?.result?.last_error_message),
        lastErrorDate: telegramInfo?.result?.last_error_date || null,
        lastErrorMessage: telegramInfo?.result?.last_error_message || null
      });
      if (telegramInfo?.ok) {
        currentWebhookUrl = String(telegramInfo.result?.url || "");
        console.log("Telegram webhook diagnostic: registered URL comparison.", {
          urlMatches: currentWebhookUrl === webhookUrl,
          registeredUrlPresent: Boolean(currentWebhookUrl)
        });
        if (currentWebhookUrl === webhookUrl && savedFingerprint === fingerprint) {
          console.log("Telegram webhook verified: URL and secret fingerprint are current.");
          return;
        }
      } else {
        console.error("Telegram getWebhookInfo failed:", telegramInfo?.description || "Unknown Telegram API error");
      }
    } else {
      const errorBody = await infoResponse.text();
      console.error("Telegram getWebhookInfo HTTP error.", {
        status: infoResponse.status,
        response: errorBody.slice(0, 300)
      });
    }

    console.log("Telegram webhook diagnostic: requesting setWebhook.");
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        drop_pending_updates: false
      }),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    console.log("Telegram webhook diagnostic: setWebhook response.", {
      status: response.status,
      httpOk: response.ok,
      telegramOk: Boolean(result?.ok)
    });
    if (!response.ok || !result?.ok) {
      console.error("Telegram setWebhook failed:", result?.description || response.status);
      return;
    }

    await env.SITES.put("telegram_webhook_secret_fingerprint", fingerprint);
    console.log("Telegram webhook diagnostic: saved secret fingerprint updated.");
    console.log(currentWebhookUrl === webhookUrl
      ? "Telegram webhook secret refreshed successfully."
      : "Telegram webhook URL repaired and registered successfully.");
  } catch (error) {
    console.error("Telegram webhook health check/registration failed.", {
      name: error?.name || "Error",
      message: error?.message || String(error)
    });
  }
}

async function handleCallbackQuery(query, env) {
  try {
    if (!query || !query.id) return;
    const data = typeof query.data === "string" ? query.data : "";

    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: query.id })
    });

    const chatId = query.message?.chat?.id;
    if (chatId == null || !data) return;

    const planOptions = {
      select_starter: { tier: "Starter", price: 50000, emoji: "🟩" },
      select_business: { tier: "Business", price: 85000, emoji: "🟦" },
      select_complex: { tier: "Complex", price: 180000, emoji: "🟪" }
    };
    const selectedPlan = planOptions[data];
    if (selectedPlan) {
      await env.SITES.put(`tier_${chatId}`, JSON.stringify({
        tier: selectedPlan.tier,
        price: selectedPlan.price
      }));
      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: query.message.message_id,
          text: `✅ *${selectedPlan.tier} plan selected* — ₦${selectedPlan.price.toLocaleString()}\n\nNow send one message describing the website you want: its name, purpose, audience, sections/pages, preferred style, colours, and any features you need.\n\n_Reply /cancel to stop._`,
          parse_mode: "Markdown"
        })
      });
      return;
    }

    if (data.startsWith("site_switch:") || data.startsWith("site_delete:")) {
      const siteId = data.substring(data.indexOf(":") + 1);
      const sites = await env.SITES.get(`sites_${chatId}`, "json") || [];
      const index = sites.findIndex(site => String(site.siteId) === siteId);
      if (index < 0) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "That website is no longer in your list. Refresh with /mysites.");
        return;
      }
      if (data.startsWith("site_switch:")) {
        await handleSwitch(chatId, index + 1, env);
      } else {
        await handleDelete(chatId, index + 1, env);
      }
      return;
    }

    if (data === "try_another") {
      await env.SITES.put(`domainmode_${chatId}`, "awaiting_name");
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `🌐 *Domain Search*\n\nSend me a name to check.`
      );
      return;
    }

    if (data.startsWith("order_")) {
      const token = data.substring(6);
      const domain = await env.SITES.get(`domainpick_${chatId}_${token}`);
      if (!domain) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "That domain selection expired. Search again with /buydomain."); return; }
      await env.SITES.delete(`domainpick_${chatId}_${token}`);
      await handlePickDomain(chatId, domain, env);
      return;
    }
  } catch (err) {
    console.error("Callback error:", err.message);
    throw err;
  }
}

async function handleUpdate(update, env) {
  try {
    if (!update.message || !update.message.chat || update.message.chat.id == null) return;
    const chatId = update.message.chat.id;
    if (Array.isArray(update.message.photo) || (update.message.document && String(update.message.document.mime_type || "").startsWith("image/"))) {
      await handleImageUpload(update.message, chatId, env);
      return;
    }
    if (typeof update.message.text !== "string") return;
    const userText = update.message.text;
    const lower = userText.toLowerCase().trim();
    console.log("Telegram text update routed.", { updateId: update.update_id ?? null, chatId: String(chatId), command: userText.trim().startsWith("/"), textLength: userText.length });

    if (userText.startsWith("/reply ")) {
      if (!env.ADMIN_CHAT_ID || String(chatId) !== String(env.ADMIN_CHAT_ID)) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "Not authorized.");
        return;
      }

      const parts = userText.substring(7).trim().split(" ");
      const targetChatId = parts[0];
      const message = parts.slice(1).join(" ");

      if (!targetChatId || !message) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId,
          `Usage: /reply <chatId> <message>\n\nExample:\n/reply 8508216724 ok bro, working on it`
        );
        return;
      }

      await sendMessage(env.TELEGRAM_TOKEN, targetChatId, message);
      await sendMessage(env.TELEGRAM_TOKEN, chatId, `✅ Sent to ${targetChatId}`);
      return;
    }

    if (userText === "/start") {
      await sendStartMessage(chatId, env);
      return;
    }

    if (userText === "/support") {
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `💬 *Need help?*\n\nMessage me directly:\n👉 [Chat with support](https://t.me/B0bb_y)`
      );
      return;
    }

    if (userText === "/domain") {
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `🌐 *Custom Domain*\n\nUse /buydomain to check availability and order.\n\n• Global (.com, .net, .org, .io, .dev) — ₦20,000/year\n• Nigerian (.com.ng) — ₦25,000/year`
      );
      return;
    }

    if (userText === "/buydomain") {
      await env.SITES.put(`domainmode_${chatId}`, "awaiting_name");
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `🌐 *Domain Search*\n\nSend me a name to check.\nExample: \`mybakery\``
      );
      return;
    }

    const domainMode = await env.SITES.get(`domainmode_${chatId}`);
    if (domainMode) console.log("Telegram text has active domain mode.", { chatId: String(chatId), domainMode });
    // While waiting for a domain name, only treat ordinary text as a domain.
    // Slash commands must remain usable so users can cancel or switch tasks.
    if (domainMode === "awaiting_name" && !userText.trim().startsWith("/")) {
      await handleDomainSearch(chatId, userText, env);
      return;
    }

    if (userText === "/newsite") {
      // Starting a new website must exit any unfinished domain-search flow.
      await env.SITES.delete(`domainmode_${chatId}`);
      await env.SITES.delete(`tier_${chatId}`);
      await env.SITES.put(`awaiting_plan_${chatId}`, "1", { expirationTtl: 1800 });
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `➕ *New Website*

▪️ /Starter — ₦50,000
▪️ /Business — ₦85,000
▪️ /Complex — ₦180,000

Tap a plan command above to continue.
After selecting, send your website brief in your next message.
/cancel — Cancel this setup.`
      );
      return;
    }

    const awaitingPlan = await env.SITES.get(`awaiting_plan_${chatId}`);
    const planCommands = {
      "/starter": { tier: "Starter", price: 50000 },
      "/business": { tier: "Business", price: 85000 },
      "/complex": { tier: "Complex", price: 180000 }
    };
    const chosenPlan = planCommands[lower];
    if (chosenPlan && awaitingPlan) {
      await env.SITES.delete(`awaiting_plan_${chatId}`);
      await env.SITES.put(`tier_${chatId}`, JSON.stringify(chosenPlan));
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `✅ *${chosenPlan.tier} plan selected* — ₦${chosenPlan.price.toLocaleString()}

Now send one message describing your website: its name, purpose, audience, sections/pages, preferred style, colours, and any features you need.

_Reply /cancel to stop._`
      );
      return;
    }

    const applyAssetMatch=lower.match(/^\/(applylogo|applyfavicon|applyhero|applygallery|applyimages)$/);
    if(applyAssetMatch){
      const activeId=await env.SITES.get("active_"+chatId);
      const sites=await env.SITES.get("sites_"+chatId,"json")||[];
      const owned=sites.find(x=>String(x.siteId)===String(activeId)&&x.paid===true);
      const siteData=activeId?await env.SITES.get("site_"+activeId,"json"):null;
      if(!owned||!siteData||String(siteData.ownerChatId||chatId)!==String(chatId)){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Select one of your paid websites first with /mysites, then open it for editing.");return;}
      const purposes={applylogo:"logo",applyfavicon:"favicon",applyhero:"hero",applygallery:"gallery"},purpose=purposes[applyAssetMatch[1]]||null;
      if(!purpose){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Choose a specific image type: /applylogo, /applyfavicon, /applyhero or /applygallery.");return;}
      await env.SITES.put(`awaiting_site_image_${chatId}`,JSON.stringify({siteId:activeId,purpose}),{expirationTtl:900});
      const labels={logo:"logo",favicon:"favicon",hero:"hero image",gallery:"gallery image"};
      await sendMessage(env.TELEGRAM_TOKEN,chatId,`📤 Send the ${labels[purpose]} for *${owned.name||"your website"}* now.\n\nI'll apply it to this website directly without using an edit credit.\n\n/cancel — Cancel image upload`);
      return;
    }
    if (userText === "/mysites") {
      await handleMySites(chatId, env);
      return;
    }
    if (userText === "/delete" || userText === "/edit" || userText === "/switch") {
      await sendMessage(env.TELEGRAM_TOKEN, chatId, "Use /mysites, then tap the complete /edit1 or /delete1 command beside the website you want.");
      return;
    }

    const compactEditMatch = userText.trim().match(/^\/(?:edit|switch)(\d+)(?:@[A-Za-z0-9_]+)?$/i);
    if (compactEditMatch) {
      await handleSwitch(chatId, Number(compactEditMatch[1]), env);
      return;
    }
    const editMatch = userText.trim().match(/^\/(?:edit|switch)(?:@[A-Za-z0-9_]+)?\s+(\d+)$/i);
    if (editMatch) {
      await handleSwitch(chatId, Number(editMatch[1]), env);
      return;
    }
    if (/^\/(?:edit|switch)(?:@[A-Za-z0-9_]+)?(?:\s*)$/i.test(userText.trim())) {
      await sendMessage(env.TELEGRAM_TOKEN, chatId, "Use /edit followed by a website number.");
      return;
    }

    const compactDeleteMatch = userText.trim().match(/^\/delete(\d+)(?:@[A-Za-z0-9_]+)?$/i);
    if (compactDeleteMatch) {
      await handleDelete(chatId, Number(compactDeleteMatch[1]), env);
      return;
    }
    const deleteMatch = userText.trim().match(/^\/delete(?:@[A-Za-z0-9_]+)?\s+(\d+)$/i);
    if (deleteMatch) {
      await handleDelete(chatId, Number(deleteMatch[1]), env);
      return;
    }
    if (/^\/delete(?:@[A-Za-z0-9_]+)?(?:\s*)$/i.test(userText.trim())) {
      await sendMessage(env.TELEGRAM_TOKEN, chatId, "Use /delete followed by a website number.");
      return;
    }
    if (userText === "/confirmdelete") { await confirmDeleteWebsite(chatId, env); return; }
    if (userText === "/canceldelete") { await cancelDeleteWebsite(chatId, env); return;
    }

    if (userText === "/cancel") {
      // Clear pending image selection as well as unfinished setup flows.
      await Promise.all([
        env.SITES.delete(`awaiting_site_image_${chatId}`),
        env.SITES.delete(`domainmode_${chatId}`),
        env.SITES.delete(`tier_${chatId}`),
        env.SITES.delete(`awaiting_plan_${chatId}`)
      ]);
      await sendMessage(env.TELEGRAM_TOKEN, chatId, `✅ Cancelled. Your current setup/search has been stopped. You can choose another option from the menu or send /newsite to start again.`);
      return;
    }

    if (userText === "/retry_payment") {
      await handleRetryPayment(chatId, env);
      return;
    }

    if (userText === "/pay_tweak") {
      await handlePayTweak(chatId, env);
      return;
      }
    
    if (userText === "/addpost") {
      const activeId = await env.SITES.get(`active_${chatId}`);
      if (!activeId) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "You need a live website with a blog first.");
        return;
      }
      const siteData = await env.SITES.get(`site_${activeId}`, "json");
      if (!siteData || !siteData.html.includes("/blog/")) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "Your active site doesn't have a blog section.");
        return;
      }
      await sendMessage(env.TELEGRAM_TOKEN, chatId,
        `📝 *Add a blog post*\n\nFormat:\n\`/addpost Title | Body text\``
      );
      return;
    }

    if (userText.startsWith("/addpost ")) {
      await handleAddPost(chatId, userText.substring(9).trim(), env);
      return;
    }

    if (userText === "/listposts") {
      await handleListPosts(chatId, env);
      return;
    }

    if (userText.startsWith("/deletepost ")) {
      const num = userText.substring(12).trim();
      if (!/^\d+$/.test(num)) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "Use /deletepost ID from /listposts."); return; }
      await handleDeletePost(chatId, Number(num), env);
      return;
    }

    // If a plan is already selected, the next ordinary message is ALWAYS the
    // website brief. Never reinterpret words inside that brief as a plan choice.
    const tierData = await env.SITES.get(`tier_${chatId}`, "json");
    if (tierData) console.log("Telegram text routed as new website brief.", { chatId: String(chatId), tier: tierData.tier || "unknown" });
    if (tierData) {
      if (!userText.trim()) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "Please describe the website you want to build.");
        return;
      }
      const jobId = generateId();
      const assets = await env.SITES.get(`draft_assets_${chatId}`, "json") || [];
      await env.JOB_QUEUE.send({
        jobId, chatId, userText, tier: tierData.tier, price: tierData.price, assets, createdAt: Date.now()
      });
      await env.SITES.delete(`draft_assets_${chatId}`);
      await env.SITES.delete(`tier_${chatId}`);
      await sendMessage(env.TELEGRAM_TOKEN, chatId, "⏳ Your brief is received. I'm building your website now. This can take up to 3 minutes.");
      return;
    }

    const activeId = await env.SITES.get(`active_${chatId}`);
    console.log("Telegram text active website lookup.", { chatId: String(chatId), activeSiteSelected: Boolean(activeId) });
    if (activeId) {
      const sites = await env.SITES.get(`sites_${chatId}`, "json") || [];
      const site = sites.find(s => s.siteId === activeId);
      console.log("Telegram text active website resolved.", { chatId: String(chatId), siteFound: Boolean(site), siteId: site?.siteId || null, paid: site?.paid === true });
      if (site) {
        await handleTweakRequest(chatId, userText, site, env);
        return;
      }
    }

    await sendMessage(env.TELEGRAM_TOKEN, chatId, "Reply /start to see the menu.\n\n💬 /support");

  } catch (error) {
    console.error("handleUpdate error:", error.message, error.stack);
    throw error;
  }
}


async function handleImageUpload(message, chatId, env) {
  if (!env.SITES || typeof env.SITES.put !== "function") {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "Image storage is temporarily unavailable. Please try again later.");
    console.error("Image upload rejected: SITES KV binding is not configured.");
    return;
  }
  const photo = Array.isArray(message.photo) && message.photo.length ? message.photo[message.photo.length - 1] : null;
  const doc = message.document && String(message.document.mime_type || "").startsWith("image/") ? message.document : null;
  const file = photo || doc;
  if (!file?.file_id) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "Please send a JPG, PNG, WEBP or GIF image."); return; }
  if (Number(file.file_size || 0) > 10 * 1024 * 1024) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "That image is too large. Please send an image under 10 MB."); return; }
  try {
    const infoResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getFile?file_id=${encodeURIComponent(file.file_id)}`, { signal: AbortSignal.timeout(15000) });
    const info = await infoResponse.json(), filePath = info?.result?.file_path;
    if (!infoResponse.ok || !info?.ok || !filePath) throw new Error(info?.description || "Telegram file lookup failed");
    const ext = String(filePath).split(".").pop().toLowerCase();
    const allowed = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
    const contentType = allowed[ext];
    if (!contentType) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "Please use a JPG, PNG, WEBP or GIF image."); return; }
    const download = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${filePath}`, { signal: AbortSignal.timeout(30000) });
    if (!download.ok) throw new Error("Telegram image download failed: HTTP " + download.status);
    const buffer = await download.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > 10 * 1024 * 1024) { await sendMessage(env.TELEGRAM_TOKEN, chatId, "That image is empty or larger than 10 MB. Please send a smaller image."); return; }
    const caption = String(message.caption || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    // Accept simple labels as well as natural-language captions customers are likely to write.
    const purpose = /favicon|browser icon|tab icon|site icon|website icon/.test(caption) ? "favicon"
      : /logo|brand|company mark|business mark|brand image/.test(caption) ? "logo"
      : /hero|banner|cover|header|main image|top image|homepage image|home page image|background image/.test(caption) ? "hero"
      : /gallery|portfolio|product|work sample|project photo|project image/.test(caption) ? "gallery"
      : "reference";
    const assetId = generateId(), extension = ext === "jpeg" ? "jpg" : ext, key = `asset_${assetId}.${extension}`;
    // Reuse the existing SITES KV namespace so image uploads work without a paid R2 bucket.
    // KV supports binary values up to 25 MiB; uploads are capped at 10 MiB above.
    await env.SITES.put(key, buffer, { metadata: { contentType, ownerChatId: String(chatId), purpose, uploadedAt: Date.now() } });
    const asset = { id: assetId, key, url: `https://website-bot.bobbyjohon8585.workers.dev/media/${assetId}.${extension}`, purpose, contentType, uploadedAt: Date.now() };
    const pendingImage = await env.SITES.get(`awaiting_site_image_${chatId}`, "json");
    if (pendingImage) {
      await env.SITES.delete(`awaiting_site_image_${chatId}`);
      const activeId = await env.SITES.get(`active_${chatId}`);
      const sites = await env.SITES.get(`sites_${chatId}`, "json") || [];
      const owned = sites.find(x => String(x.siteId) === String(pendingImage.siteId) && x.paid === true);
      if (String(activeId) !== String(pendingImage.siteId) || !owned || !["logo", "favicon", "hero", "gallery"].includes(pendingImage.purpose)) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "Your selected website changed, so I cancelled that image request. Open the image tools on the website you want to edit and tap the image type again.");
        return;
      }
      const target = await env.SITES.get(`site_${pendingImage.siteId}`, "json");
      if (!target || String(target.ownerChatId || chatId) !== String(chatId)) {
        await sendMessage(env.TELEGRAM_TOKEN, chatId, "I couldn't verify that website. Your image was not attached.");
        return;
      }
      asset.purpose = pendingImage.purpose;
      target.assets = Array.isArray(target.assets) ? target.assets : [];
      target.assets.push(asset);
      await env.SITES.put(`site_${pendingImage.siteId}`, JSON.stringify(target));
      const jobId = generateId();
      await env.JOB_QUEUE.send({ jobId, chatId, userText: "Apply uploaded " + pendingImage.purpose, siteId: pendingImage.siteId, isTweak: true, isAssetOnly: true, assetPurpose: pendingImage.purpose, createdAt: Date.now() });
      const labels = { logo: "logo", favicon: "favicon", hero: "hero image", gallery: "gallery image" };
      return;
    }
    const tier = await env.SITES.get(`tier_${chatId}`, "json"), awaitingPlan = await env.SITES.get(`awaiting_plan_${chatId}`), activeId = await env.SITES.get(`active_${chatId}`);
    if (tier || awaitingPlan || !activeId) {
      const drafts = await env.SITES.get(`draft_assets_${chatId}`, "json") || [];
      drafts.push(asset); await env.SITES.put(`draft_assets_${chatId}`, JSON.stringify(drafts), { expirationTtl: 86400 });
      await sendMessage(env.TELEGRAM_TOKEN, chatId, `✅ Image saved as ${purpose}. I'll use it when building your next website.`);
      return;
    }
    const siteData = await env.SITES.get(`site_${activeId}`, "json");
    if (!siteData || String(siteData.ownerChatId || chatId) !== String(chatId)) throw new Error("Active website ownership check failed for image upload");
    siteData.assets = Array.isArray(siteData.assets) ? siteData.assets : []; siteData.assets.push(asset);
    await env.SITES.put(`site_${activeId}`, JSON.stringify(siteData));
    const sites = await env.SITES.get(`sites_${chatId}`, "json") || [], owned = sites.find(x => String(x.siteId) === String(activeId));
    const instruction = `Use the newly uploaded ${purpose} image on my website. Image URL: ${asset.url}. For a logo, use it in the brand/header; for a favicon, add a rel=icon link; for a hero image, use it in the main banner. Preserve the existing design and other content.`;
    if (owned?.paid === true) await handleTweakRequest(chatId, instruction, owned, env);
    else {
      await env.SITES.put(`pending_edit_${chatId}_${activeId}`, instruction, { expirationTtl: 604800 });
      await sendMessage(env.TELEGRAM_TOKEN, chatId, `✅ Your ${purpose} image is saved. It will be applied after payment is confirmed.`);
    }
  } catch (error) {
    console.error("Telegram image upload failed:", error?.message || String(error));
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "I couldn't save that image right now. Your website is unchanged. Please try uploading it again.");
  }
}

function ensureUploadedAssetsApplied(html, assets, onlyPurpose) {
 if(typeof html!=="string"||!Array.isArray(assets))return html;
 const valid=assets.filter(x=>x&&typeof x.url==="string"&&x.url.includes("/media/")&&["logo","favicon","hero","gallery"].includes(x.purpose)&&(!onlyPurpose||x.purpose===onlyPurpose));
 if(!valid.length)return html;
 const newest=p=>valid.filter(x=>x.purpose===p).sort((x,y)=>Number(y.uploadedAt||0)-Number(x.uploadedAt||0))[0];
 const esc=v=>String(v).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;");
 let out=html,logo=newest("logo");
 if(logo){
  const img='<img src="'+esc(logo.url)+'" alt="Logo" class="webpanda-customer-logo" style="display:inline-block;max-width:180px;max-height:64px;width:auto;height:auto;object-fit:contain;vertical-align:middle" loading="eager">';
  const marked=/<(a|div|span)\b([^>]*(?:class|id)="[^"]*(?:logo|brand)[^"]*"[^>]*)>([\s\S]*?)<\/\1>/i;
  const replaceMark=(inner)=>{
   if(/<img\b/i.test(inner))return inner.replace(/<img\b[^>]*>/i,img);
   if(/<svg\b[\s\S]*?<\/svg>/i.test(inner))return inner.replace(/<svg\b[\s\S]*?<\/svg>/i,img);
   if(/<(i|span)\b[^>]*(?:icon|logo|brand)[^>]*>[\s\S]*?<\/\1>/i.test(inner))return inner.replace(/<(i|span)\b[^>]*(?:icon|logo|brand)[^>]*>[\s\S]*?<\/\1>/i,img);
   return img+inner;
  };
  if(marked.test(out)){out=out.replace(marked,(whole,tag,attrs,inner)=>"<"+tag+attrs+">"+replaceMark(inner)+"</"+tag+">");}
  else {
   const shell=/<(nav|header)\b[^>]*>([\s\S]*?)<\/\1>/i;
   if(shell.test(out)){out=out.replace(shell,(whole,tag,inner)=>"<"+tag+">"+(/<img\b/i.test(inner)||/<svg\b/i.test(inner)?replaceMark(inner):img+inner)+"</"+tag+">");}
   else if(/<body\b[^>]*>/i.test(out))out=out.replace(/<body\b[^>]*>/i,m=>m+'<header style="padding:16px 5%;display:flex;align-items:center">'+img+'</header>');
  }
 }
 const favicon=newest("favicon");if(favicon&&!out.includes(favicon.url)){const tag='<link rel="icon" href="'+esc(favicon.url)+'">';if(/<head\b[^>]*>/i.test(out))out=out.replace(/<head\b[^>]*>/i,m=>m+tag);}
 const hero=newest("hero");if(hero&&!out.includes(hero.url)){const img='<img src="'+esc(hero.url)+'" alt="Featured image" class="webpanda-customer-hero" style="display:block;width:100%;height:auto;max-height:560px;object-fit:cover;border-radius:inherit" loading="eager">';const target=/<(section|div)\b[^>]*(?:class|id)=["'][^"']*(?:hero|banner|cover)[^"']*["'][^>]*>/i;if(target.test(out))out=out.replace(target,m=>m+img);else if(/<main\b[^>]*>/i.test(out))out=out.replace(/<main\b[^>]*>/i,m=>m+img);else if(/<body\b[^>]*>/i.test(out))out=out.replace(/<body\b[^>]*>/i,m=>m+'<main>'+img+'</main>');}
 const galleries=valid.filter(x=>x.purpose==="gallery"&&!out.includes(x.url));if(galleries.length){const cards=galleries.map((x,i)=>'<img src="'+esc(x.url)+'" alt="Gallery image '+(i+1)+'" loading="lazy" style="display:block;width:100%;height:240px;object-fit:cover;border-radius:12px">').join("");const section='<section id="customer-gallery" aria-label="Gallery" style="padding:48px 5%"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:18px">'+cards+'</div></section>';const target=/<(section|div)\b[^>]*(?:id|class)=["'][^"']*(?:gallery|portfolio)[^"']*["'][^>]*>/i;if(target.test(out))out=out.replace(target,m=>m+cards);else if(/<main\b[^>]*>[\s\S]*?<\/main>/i.test(out))out=out.replace(/<\/main>/i,section+'</main>');else if(/<body\b[^>]*>[\s\S]*?<\/body>/i.test(out))out=out.replace(/<\/body>/i,section+'</body>');}
 return out;
}
function formatUploadedAssetBrief(assets) {
  if (!Array.isArray(assets) || !assets.length) return "";
  const lines = assets.slice(0, 20).map((asset, index) => `${index + 1}. Purpose: ${asset.purpose || "reference"}; public image URL: ${asset.url}`);
  return "\n\nCUSTOMER-UPLOADED IMAGES (use these actual URLs; do not replace them with stock images):\n" + lines.join("\n") +
    "\nUse logo images in the brand/header, favicon images in <link rel=\"icon\">, hero images in the main banner, and gallery images in appropriate sections. Preserve aspect ratios.";
}

async function handleMediaAsset(request, key, env) {
  if (!env.SITES || typeof env.SITES.getWithMetadata !== "function") return new Response("Image storage is not configured", { status: 503 });
  const stored = await env.SITES.getWithMetadata(`asset_${key}`, "arrayBuffer");
  if (!stored?.value) return new Response("Image not found", { status: 404 });
  const headers = new Headers();
  headers.set("Content-Type", stored.metadata?.contentType || "application/octet-stream");
  headers.set("Content-Length", String(stored.value.byteLength));
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(request.method === "HEAD" ? null : stored.value, { status: 200, headers });
}

async function handleDomainSearch(chatId,rawName,env){
 const input=String(rawName||"").trim().toLowerCase(),name=input.replace(/\.(com\.ng|com|net|org|io|dev)$/i,"");
 if(name.length<2||name.length>63||!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)){await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Invalid domain name. Use 2–63 letters, numbers or internal hyphens.");return}
 await env.SITES.delete(`domainmode_${chatId}`);await sendMessage(env.TELEGRAM_TOKEN,chatId,`🔍 Checking "${name}"...`);
 const exts=[
 {ext:".com",price:20000,rdap:`https://rdap.verisign.com/com/v1/domain/${name}.com`},
 {ext:".net",price:20000,rdap:`https://rdap.verisign.com/net/v1/domain/${name}.net`},
 {ext:".org",price:20000,rdap:`https://rdap.publicinterestregistry.org/rdap/domain/${name}.org`},
 {ext:".io",price:20000,rdap:`https://rdap.identitydigital.services/rdap/domain/${name}.io`},
 {ext:".dev",price:20000,rdap:`https://www.registry.google/rdap/domain/${name}.dev`},
 {ext:".com.ng",price:25000,rdap:`https://rdap.nic.net.ng/domain/${name}.com.ng`}];
 const results=await Promise.all(exts.map(async e=>{try{const r=await fetch(e.rdap,{headers:{Accept:"application/rdap+json, application/json"},signal:AbortSignal.timeout(8000)});const ct=(r.headers.get("content-type")||"").toLowerCase(),raw=await r.text();let d=null;try{d=JSON.parse(raw)}catch(_){}if(r.status===200)return {...e,available:false};if(r.status===404&&d&&Number(d.errorCode)===404&&ct.includes("json"))return {...e,available:true};return {...e,available:null}}catch(_){return {...e,available:null}}}));
 const avail=results.filter(x=>x.available===true);let list="";results.forEach(x=>{list+=x.available===true?`✅ ${name}${x.ext} — ₦${x.price.toLocaleString()}\n`:x.available===false?`❌ ${name}${x.ext} (registered)\n`:`⚠️ ${name}${x.ext} (could not verify)\n`});list+=avail.length?"\nSelect an available domain for a manual registration order:":"\nNo domain was confirmed available. Try another name or check again later.";
 const buttons=[];
  for(let i=0;i<avail.length;i+=2){
    const tokenA=generateId();await env.SITES.put(`domainpick_${chatId}_${tokenA}`,`${name}${avail[i].ext}`,{expirationTtl:3600});
    const row=[{text:`✅ ${avail[i].ext}`,callback_data:`order_${tokenA}`}];
    if(avail[i+1]){const tokenB=generateId();await env.SITES.put(`domainpick_${chatId}_${tokenB}`,`${name}${avail[i+1].ext}`,{expirationTtl:3600});row.push({text:`✅ ${avail[i+1].ext}`,callback_data:`order_${tokenB}`})}
    buttons.push(row)
  }
  buttons.push([{text:"🔄 Try Another",callback_data:"try_another"}]);await sendMessageWithButtons(env.TELEGRAM_TOKEN,chatId,list,buttons)
}

async function handlePickDomain(chatId,domain,env){
 const exts=[".com.ng",".com",".net",".org",".io",".dev"],ext=exts.find(x=>domain.endsWith(x)),name=ext?domain.slice(0,-ext.length):"";
 if(!ext||name.length<2||!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)){await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Invalid domain selection. Search again with /buydomain.");return}
 const price=ext===".com.ng"?25000:20000,data=await initPaystack(chatId,price,env.PAYSTACK_SECRET_KEY,null,"domain",domain,null,env);
 if(data?.authorization_url)await sendMessage(env.TELEGRAM_TOKEN,chatId,`💳 *${domain}*\n₦${price.toLocaleString()}\n\nManual registration order; availability is subject to final registrar confirmation.\n\nPay here:\n${await shortenUrl(data.authorization_url)}`);
 else await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Payment link could not be created. No order was placed.")
}

async function shortenUrl(longUrl) {
  // Avoid disclosing payment authorization URLs to third-party URL shorteners.
  return longUrl;
}

async function sendMessageWithButtons(token, chatId, text, buttons) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "Markdown",
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: buttons }
    })
  });
}

async function sendStartMessage(chatId, env) {
  const sites = await env.SITES.get(`sites_${chatId}`, "json") || [];
  const paidSites = sites.filter(s => s.paid === true);

  let hasBlog = false;
  if (paidSites.length > 0) {
    const activeId = await env.SITES.get(`active_${chatId}`);
    if (activeId) {
      const siteData = await env.SITES.get(`site_${activeId}`, "json");
      if (siteData && siteData.html.includes("/blog/")) hasBlog = true;
    }
  }

  let menu = "👋 Welcome to *WebPanda*!\n\n";
  if (sites.length === 0) {
    menu += "➕ /newsite — Build a website\n🌐 /buydomain — Get a domain\n💬 /support — Get help\n";
  } else if (paidSites.length === 0) {
    menu += "➕ /newsite — Build a new website\n🌐 /mysites — View your preview\n🌐 /buydomain — Get a domain\n💬 /support — Get help\n";
  } else {
    menu += "➕ /newsite — Build a new website\n🌐 /mysites — Manage your websites\n";
    if (hasBlog) menu += "📝 /addpost — Add a blog post\n📋 /listposts — See your posts\n";
    menu += "🌐 /buydomain — Get a domain\n💬 /support — Get help\n";
  }

  menu += "\n📜 [Terms and Conditions](https://github.com/B0bbybr0wnn/Website-bot/blob/main/terms.md)";
  await sendMessage(env.TELEGRAM_TOKEN, chatId, menu);
}

async function handleAddPost(chatId,text,env){
 const active=await env.SITES.get(`active_${chatId}`),sites=await env.SITES.get(`sites_${chatId}`,"json")||[],owned=sites.find(x=>x.siteId===active&&x.paid===true);
 if(!owned){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Select one of your paid websites first with /mysites and /edit N.");return}
 const data=await env.SITES.get(`site_${active}`,"json");if(!data?.html?.includes("/blog/")){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Your active site doesn't have a blog section.");return}
 const parts=text.split("|");if(parts.length<2){await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Format: /addpost Title | Body text");return}
 const title=parts[0].trim(),body=parts.slice(1).join("|").trim();if(!title||!body||title.length>160||body.length>20000){await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Add a title (max 160 characters) and body (max 20,000 characters).");return}
 const base=title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").substring(0,60)||"post";
 try{const q=await env.BLOG_DB.prepare("SELECT slug FROM posts WHERE site_id=? AND slug LIKE ?").bind(active,`${base}%`).all();const used=new Set((q.results||[]).map(x=>x.slug));let slug=base,n=2;while(used.has(slug))slug=`${base}-${n++}`;await env.BLOG_DB.prepare("INSERT INTO posts(site_id,title,slug,body,created_at) VALUES(?,?,?,?,?)").bind(active,title,slug,body,Date.now()).run();await sendMessage(env.TELEGRAM_TOKEN,chatId,`✅ Post published!\n\nhttps://website-bot.bobbyjohon8585.workers.dev/blog/${active}/${slug}`)}catch(e){console.error("Add post:",e.message);await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Could not publish this post. Please try again or /support.")}
}

async function handleListPosts(chatId, env) {
  const activeId = await env.SITES.get(`active_${chatId}`);
  if (!activeId) {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "No active site.");
    return;
  }
  try {
    const result = await env.BLOG_DB.prepare(
      "SELECT id, title FROM posts WHERE site_id = ? ORDER BY created_at DESC"
    ).bind(activeId).all();

    if (!result.results || result.results.length === 0) {
      await sendMessage(env.TELEGRAM_TOKEN, chatId, "No posts yet. Add one with /addpost");
      return;
    }
    let list = "📋 *Your Posts:*\n\n";
    result.results.forEach((p, i) => { list += `*${i + 1}.* ${p.title}  \`ID: ${p.id}\`\n`; });
    list += "\nDelete: `/deletepost ID`";
    await sendMessage(env.TELEGRAM_TOKEN, chatId, list);
  } catch (err) {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "❌ Failed.");
  }
}

async function handleDeletePost(chatId, postId, env) {
  const activeId = await env.SITES.get(`active_${chatId}`);
  if (!activeId || !postId || isNaN(postId)) {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "Invalid. Use /listposts.");
    return;
  }
  try {
    await env.BLOG_DB.prepare("DELETE FROM posts WHERE id = ? AND site_id = ?").bind(postId, activeId).run();
    await sendMessage(env.TELEGRAM_TOKEN, chatId, `🗑️ Post deleted.`);
  } catch (err) {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "❌ Failed.");
  }
}

async function handleBlogPostPage(siteId,slug,env){
 try{const p=await env.BLOG_DB.prepare("SELECT title,slug,body,created_at FROM posts WHERE site_id=? AND slug=? LIMIT 1").bind(siteId,slug).first();if(!p)return new Response("Post not found",{status:404});
 const date=new Date(p.created_at).toLocaleDateString(),body=escapeHtml(p.body).replace(/\r?\n/g,"<br>");
 const html=`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="${escapeHtml(String(p.body).slice(0,155))}"><title>${escapeHtml(p.title)} | Blog</title><style>*{box-sizing:border-box}body{font-family:Inter,system-ui,sans-serif;max-width:760px;margin:auto;padding:clamp(24px,6vw,64px) 20px;background:#fafafa;color:#202124;line-height:1.75}.back{display:inline-block;margin-bottom:32px;color:#d95d00;text-decoration:none;font-weight:600}article{background:#fff;padding:clamp(24px,5vw,48px);border:1px solid #eee;border-radius:18px}h1{font-size:clamp(30px,6vw,46px);line-height:1.12;letter-spacing:-.04em;margin:0 0 14px}time{color:#777;font-size:14px}.content{margin-top:30px;overflow-wrap:anywhere}</style></head><body><a class="back" href="/blog/${siteId}">← All posts</a><article><h1>${escapeHtml(p.title)}</h1><time>${date}</time><div class="content">${body}</div></article></body></html>`;
 return new Response(html,{headers:{"Content-Type":"text/html; charset=utf-8",}})}catch(e){console.error("Blog post page:",e.message);return new Response("Blog error",{status:500})}
}
async function handleBlogPage(siteId, env) {
  try {
    const result = await env.BLOG_DB.prepare(
      "SELECT title, slug, body, created_at FROM posts WHERE site_id = ? ORDER BY created_at DESC"
    ).bind(siteId).all();

    const posts = result.results || [];
    let postsHtml = posts.length === 0
      ? `<p style="text-align:center;color:#888;padding:60px 20px;">No posts yet.</p>`
      : posts.map(p => {
          const date = new Date(p.created_at).toLocaleDateString();
          const excerpt = String(p.body || "").slice(0, 220);
          return `<article style="margin-bottom:36px;padding:0 0 30px;border-bottom:1px solid #eee;"><h2 style="font-size:28px;margin:0 0 8px;color:#111;"><a style="color:inherit;text-decoration:none;" href="/blog/${siteId}/${encodeURIComponent(p.slug)}">${escapeHtml(p.title)}</a></h2><p style="color:#888;font-size:13px;margin:0 0 16px;">${date}</p><p style="color:#444;line-height:1.7;">${escapeHtml(excerpt)}${String(p.body||"").length>220?"…":""}</p><a style="color:#d95d00;font-weight:600;" href="/blog/${siteId}/${encodeURIComponent(p.slug)}">Read article →</a></article>`;
        }).join("");

    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Blog</title>
<style>body { font-family: -apple-system, sans-serif; max-width: 720px; margin: 0 auto; padding: 40px 20px; background: #fff; color: #111; }
h1 { font-size: 36px; margin-bottom: 40px; border-bottom: 3px solid #ff6b00; padding-bottom: 12px; display: inline-block; }</style></head>
<body><h1>Blog</h1>${postsHtml}</body></html>`;

    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8",  } });
  } catch (err) {
    return new Response("Blog error", { status: 500 });
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function getWebsiteDisplayName(site, env) {
  const stored = await env.SITES.get("site_" + site.siteId, "json");
  const html = stored && stored.html ? stored.html : "";
  const titleMatch = html.match(new RegExp("<title[^>]*>([\\s\\S]*?)</title>", "i"));
  const headingMatch = html.match(new RegExp("<h1[^>]*>([\\s\\S]*?)</h1>", "i"));
  const match = titleMatch || headingMatch;
  if (match && match[1]) {
    const title = match[1].replace(new RegExp("<[^>]*>", "g"), "").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
    if (title) return title.substring(0, 100);
  }
  return site.name || "Untitled website";
}

async function handleMySites(chatId, env) {
  const sites = await env.SITES.get("sites_" + chatId, "json") || [];
  if (!sites.length) {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, "You don't have any websites saved right now.\n\n➕ Build one with /newsite.");
    return;
  }

  const activeId = await env.SITES.get("active_" + chatId);
  const base = "https://website-bot.bobbyjohon8585.workers.dev";
  const lines = ["🌐 *MY WEBSITES*", ""];
  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    const status = site.paid ? "🟢 LIVE" : site.paymentStatus === "failed" ? "🔴 PAYMENT FAILED" : site.paymentStatus === "pending" ? "🟡 AWAITING PAYMENT" : "⚪ PREVIEW";
    const current = site.siteId === activeId ? "  ← CURRENT" : "";
    lines.push(
      (i + 1) + ". " + (await getWebsiteDisplayName(site, env)),
      status + current,
      base + "/site/" + site.siteId,
      "↳ /edit" + (i + 1) + " — Edit this website",
      "↳ /delete" + (i + 1) + " — Delete this website",
      ""
    );
  }
  await sendMessage(env.TELEGRAM_TOKEN, chatId, lines.join("\n").trim());
}

async function handleSwitch(chatId,index,env){
 const sites=await env.SITES.get(`sites_${chatId}`,"json")||[];
 if(!Number.isInteger(index)||index<1||index>sites.length){await sendMessage(env.TELEGRAM_TOKEN,chatId,"That number doesn't match your list. Send /mysites to see your website numbers.");return}
 const site=sites[index-1],stored=await env.SITES.get(`site_${site.siteId}`,"json");
 if(!stored){await sendMessage(env.TELEGRAM_TOKEN,chatId,"I couldn't find that website's files. Refresh with /mysites.");return}
 await env.SITES.put(`active_${chatId}`,site.siteId);
 if (site.paid === true) {
  await sendMessage(env.TELEGRAM_TOKEN,chatId,`✅ Now selected: *${site.name || "Your website"}*\n\nSend your website changes in this chat.

🖼️ *Website images* — when you want to add or change an image, send one of these commands:
/applylogo — Add or change logo
/applyfavicon — Add favicon
/applyhero — Add hero image
/applygallery — Add gallery image

Image uploads are applied to this selected website without using an edit credit.`);
 } else {
  await sendMessage(env.TELEGRAM_TOKEN,chatId,`✅ Now selected: *${site.name || "Your website"}*\n\nSend your website changes in this chat.`);
 }
}

async function handleDelete(chatId,index,env){
 const sites=await env.SITES.get(`sites_${chatId}`,"json")||[];
 if(!Number.isInteger(index)||index<1||index>sites.length){await sendMessage(env.TELEGRAM_TOKEN,chatId,"I couldn't match that number. Send /mysites, then use /delete followed by the website number. Example: /delete 2");return}
 const site=sites[index-1];
 await env.SITES.put(`delete_confirmation_${chatId}`,JSON.stringify({siteId:site.siteId}),{expirationTtl:600});
 const status=site.paid?"LIVE":site.paymentStatus==="failed"?"PAYMENT FAILED":site.paymentStatus==="pending"?"PAYMENT PENDING":"PREVIEW";
 await sendMessage(env.TELEGRAM_TOKEN,chatId,`⚠️ *CONFIRM WEBSITE DELETION*\n\nWebsite: *${site.name || "Untitled website"}*\nStatus: ${status}\n\nThis removes the website from your account and makes its link unavailable. Its blog posts will also be removed.\n\nIf a pending payment is confirmed after deletion, WebPanda will automatically restore your website.\n\n/confirmdelete — Permanently delete\n/canceldelete — Keep website\n\n_Confirmation expires in 10 minutes._`);
}

async function confirmDeleteWebsite(chatId,env){
 const pending=await env.SITES.get(`delete_confirmation_${chatId}`,"json");
 if(!pending?.siteId){await sendMessage(env.TELEGRAM_TOKEN,chatId,"No website is waiting for deletion. Send /mysites to view your list.");return}
 const sites=await env.SITES.get(`sites_${chatId}`,"json")||[],index=sites.findIndex(x=>x.siteId===pending.siteId);
 if(index<0){await env.SITES.delete(`delete_confirmation_${chatId}`);await sendMessage(env.TELEGRAM_TOKEN,chatId,"That website is no longer in your list. Refresh with /mysites.");return}
 const site=sites[index],siteData=await env.SITES.get(`site_${site.siteId}`,"json");
 if(!siteData||String(siteData.ownerChatId||chatId)!==String(chatId)){await sendMessage(env.TELEGRAM_TOKEN,chatId,"I couldn't verify ownership, so nothing was deleted. Contact /support.");return}
 const preserve=site.paid!==true&&site.paymentStatus==="pending"&&Boolean(site.paymentReference);
 let posts=[];
 if(preserve){
  try{const result=await env.BLOG_DB.prepare("SELECT id,title,slug,body,created_at FROM posts WHERE site_id=?").bind(site.siteId).all();posts=result.results||[]}
  catch(e){console.error("Pending website preservation failed:",e.message);await sendMessage(env.TELEGRAM_TOKEN,chatId,"I couldn't safely finish deletion. Please try again.");return}
  await env.SITES.put(`deleted_site_${site.siteId}`,JSON.stringify({chatId:String(chatId),site,siteData,posts}),{expirationTtl:2592000});
 }
 sites.splice(index,1);await env.SITES.put(`sites_${chatId}`,JSON.stringify(sites));
 await env.SITES.delete(`site_${site.siteId}`);
 try{await env.BLOG_DB.prepare("DELETE FROM posts WHERE site_id=?").bind(site.siteId).run()}catch(e){console.error("Blog cleanup:",e.message)}
 if(await env.SITES.get(`active_${chatId}`)===site.siteId){if(sites.length)await env.SITES.put(`active_${chatId}`,sites[0].siteId);else await env.SITES.delete(`active_${chatId}`)}
 await env.SITES.delete(`delete_confirmation_${chatId}`);
 await sendMessage(env.TELEGRAM_TOKEN,chatId,`🗑️ *Website deleted*\n\n*${site.name || "Website"}* has been removed and its public link is unavailable.${preserve?"\n\nYour pending payment is protected for 30 days. If Paystack confirms it, WebPanda will automatically restore the website and notify you.":""}\n\nSend /mysites to manage your remaining websites.`);
}

async function cancelDeleteWebsite(chatId,env){
 await env.SITES.delete(`delete_confirmation_${chatId}`);
 await sendMessage(env.TELEGRAM_TOKEN,chatId,"✅ Deletion cancelled. Your website has been kept. Send /mysites to view your list.");
}

async function handleCancel(chatId, env) {
  const tierData = await env.SITES.get(`tier_${chatId}`, "json");
  if (tierData) {
    await env.SITES.delete(`tier_${chatId}`);
    await sendMessage(env.TELEGRAM_TOKEN, chatId, `✅ Cancelled.`);
  } else {
    await sendMessage(env.TELEGRAM_TOKEN, chatId, `Nothing to cancel.`);
  }
}

async function handleRetryPayment(chatId,env){
 const active=await env.SITES.get(`active_${chatId}`),sites=await env.SITES.get(`sites_${chatId}`,"json")||[],site=sites.find(x=>x.siteId===active&&!x.paid);
 if(!site){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Select an unpaid preview with /mysites and /edit N first.");return}
 if(site.paymentStatus!=="failed"){await sendMessage(env.TELEGRAM_TOKEN,chatId,"There is no failed payment to retry for this preview. Check /mysites or contact /support.");return}
 const payment=await initPaystack(chatId,site.price,env.PAYSTACK_SECRET_KEY,site.siteId,"site",null,null,env);
 if(!payment?.authorization_url||!payment.reference){await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ A new payment link could not be created. Your preview is unchanged; try again later.");return}
 site.paymentReference=payment.reference;site.paymentStatus="pending";await env.SITES.put(`sites_${chatId}`,JSON.stringify(sites));
 await sendMessage(env.TELEGRAM_TOKEN,chatId,`A new payment link is ready for *${site.name}*.\n\nPay here:\n${await shortenUrl(payment.authorization_url)}\n\nYour site will only be activated after Paystack confirms payment.`);
}

async function handlePayTweak(chatId,env){
 const active=await env.SITES.get(`active_${chatId}`),sites=await env.SITES.get(`sites_${chatId}`,"json")||[],site=sites.find(x=>x.siteId===active&&x.paid===true);
 if(!site){await sendMessage(env.TELEGRAM_TOKEN,chatId,"Select one of your paid websites first with /mysites and /switch N.");return}
 const p=await initPaystack(chatId,3000,env.PAYSTACK_SECRET_KEY,null,"tweak",null,active,env);
 if(p?.authorization_url)await sendMessage(env.TELEGRAM_TOKEN,chatId,`💳 ₦3,000 for 5 additional edits on *${site.name}*\n\nPay here:\n${await shortenUrl(p.authorization_url)}`);
 else await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ Payment link could not be created. Please try again.")
}

async function handleTweakRequest(chatId,userText,site,env){
 const sites=await env.SITES.get(`sites_${chatId}`,"json")||[],owned=sites.find(x=>x.siteId===site.siteId);
 if(!owned)return;
 if(owned.paid!==true){
  // Preserve the user's requested change while payment is pending.
  await env.SITES.put(`pending_edit_${chatId}_${owned.siteId}`,String(userText),{expirationTtl:604800});
  let paymentUrl=owned.paymentUrl;
  if(!paymentUrl||owned.paymentStatus==="failed"){
   const payment=await initPaystack(chatId,owned.price,env.PAYSTACK_SECRET_KEY,owned.siteId,"site",null,null,env);
   if(!payment?.authorization_url||!payment.reference){
    await sendMessage(env.TELEGRAM_TOKEN,chatId,"❌ I couldn't create a payment link right now. Your preview is safe. Please try again in a moment or contact /support.");
    return;
   }
   owned.paymentReference=payment.reference;
   owned.paymentStatus="pending";
   owned.paymentUrl=payment.authorization_url;
   await env.SITES.put(`sites_${chatId}`,JSON.stringify(sites));
   paymentUrl=payment.authorization_url;
  }
  await sendMessage(env.TELEGRAM_TOKEN,chatId,
   `🔒 *Website edits are locked*\n\n*Website:* ${owned.name || "Your website"}\n*Amount:* ₦${Number(owned.price).toLocaleString()}\n\n[💳 Complete payment](${paymentUrl}) to unlock your website and request edits.`);
  return;
 }
 if((owned.tweaksUsed||0)>=(owned.tweaksLimit||0)){await env.SITES.put(`pending_edit_${chatId}_${owned.siteId}`,String(userText),{expirationTtl:604800});await sendMessage(env.TELEGRAM_TOKEN,chatId,"🔒 Your edit request has been saved. Pay ₦3,000 for 5 more edits with /pay_tweak and I will apply this request automatically.");return}
 const jobId=generateId();
 console.log("Website edit queue send starting.", { chatId: String(chatId), siteId: owned.siteId, jobId, tweaksUsed: owned.tweaksUsed || 0, tweaksLimit: owned.tweaksLimit || 0 });
 await env.JOB_QUEUE.send({jobId,chatId,userText,siteId:owned.siteId,isTweak:true,createdAt:Date.now()});
 console.log("Website edit queued successfully.", { chatId: String(chatId), siteId: owned.siteId, jobId });
 await sendMessage(env.TELEGRAM_TOKEN,chatId,"⏳ Applying changes... up to 3 minutes.")
}

async function claimQueueJob(jobId, env) {
  await env.BLOG_DB.prepare("CREATE TABLE IF NOT EXISTS queue_jobs(job_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  const now = Date.now();
  const inserted = await env.BLOG_DB.prepare("INSERT OR IGNORE INTO queue_jobs(job_id,status,updated_at) VALUES(?,'processing',?)").bind(jobId, now).run();
  if (!inserted.meta) throw new Error("Queue idempotency ledger did not return metadata");
  if (Number(inserted.meta.changes) === 1) return "claimed";
  const prior = await env.BLOG_DB.prepare("SELECT status,updated_at FROM queue_jobs WHERE job_id=?").bind(jobId).first();
  if (prior?.status === "processed") return "processed";
  // Prevent another delivery from starting the same expensive build while the
  // original queue consumer is still within Cloudflare's execution window.
  if (prior?.status === "pending" && Number(prior.updated_at || 0) > now) return "busy";
  if (prior?.status === "processing" && now - Number(prior.updated_at || 0) < 960000) return "busy";
  const reclaimed = await env.BLOG_DB.prepare("UPDATE queue_jobs SET status='processing',updated_at=? WHERE job_id=? AND ((status='pending' AND updated_at<=?) OR (status='processing' AND updated_at=?))").bind(now, jobId, now, Number(prior?.updated_at || 0)).run();
  if (!reclaimed.meta || Number(reclaimed.meta.changes) !== 1) return "busy";
  return "claimed";
}
async function completeQueueJob(jobId, env) {
  await env.BLOG_DB.prepare("UPDATE queue_jobs SET status='processed',updated_at=? WHERE job_id=? AND status='processing'").bind(Date.now(), jobId).run();
}
async function releaseQueueJob(jobId, env, notBefore = 0) {
  await env.BLOG_DB.prepare("UPDATE queue_jobs SET status='pending',updated_at=? WHERE job_id=? AND status='processing'")
    .bind(Number(notBefore || 0), jobId).run();
}

async function processNewSiteJob(job,env){
 const jobId=String(job.jobId||"");
 if(!jobId)throw new Error("New website job is missing its idempotency key.");
 await env.BLOG_DB.prepare("CREATE TABLE IF NOT EXISTS site_job_results(job_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,site_id TEXT NOT NULL UNIQUE,status TEXT NOT NULL,payment_reference TEXT,payment_url TEXT,notification_claimed INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)").run();
 const proposedSiteId=generateId(),now=Date.now();
 await env.BLOG_DB.prepare("INSERT OR IGNORE INTO site_job_results(job_id,chat_id,site_id,status,created_at,updated_at) VALUES(?,?,?,'generating',?,?)").bind(jobId,String(job.chatId),proposedSiteId,now,now).run();
 const result=await env.BLOG_DB.prepare("SELECT * FROM site_job_results WHERE job_id=?").bind(jobId).first();
 if(!result||String(result.chat_id)!==String(job.chatId))throw new Error("Website job idempotency record ownership mismatch.");
 if(result.status==="notified"){console.log("Website job already delivered; skipping duplicate generation and preview.",{jobId,siteId:result.site_id});return;}
 const siteId=String(result.site_id),siteKey=`site_${siteId}`,base="https://website-bot.bobbyjohon8585.workers.dev";
 let siteData=await env.SITES.get(siteKey,"json");
 if(!siteData||typeof siteData.html!=="string"){
  const lateAssets=await env.SITES.get(`draft_assets_${job.chatId}`,"json")||[];
  const assets=[...(job.assets||[]),...lateAssets].slice(0,20);
  const generatedHtml=await generateWebsite(job.userText,job.tier,env,assets);
  if(!isCompleteHtml(generatedHtml))throw Error("AI provider returned incomplete website HTML");
  const html=applyResponsiveSafetyNet(generatedHtml),finalAudit=auditWebsiteQuality(html,job.tier,job.userText);
  if(!finalAudit.ok){
   console.error("Final pre-save website quality audit failed; preview and payment link blocked.",{tier:job.tier,issues:finalAudit.issues,pageViews:finalAudit.pageViews,htmlChars:html.length});
   const error=new Error("Final website quality check failed: "+finalAudit.issues.join("; "));
   error.code="WEBSITE_QUALITY_FAILED";throw error;
  }
  console.log("Final pre-save website quality audit passed.",{tier:job.tier,pageViews:finalAudit.pageViews,htmlChars:html.length});
  const finalHtml=html.replace(/BLOG_URL_PLACEHOLDER/g,`${base}/blog/${siteId}`);
  siteData={html:finalHtml,assets,paid:false,ownerChatId:String(job.chatId),createdAt:Date.now(),creationJobId:jobId};
  await env.SITES.put(siteKey,JSON.stringify(siteData));
  if(lateAssets.length)await env.SITES.delete(`draft_assets_${job.chatId}`);
  await env.BLOG_DB.prepare("UPDATE site_job_results SET status='site_saved',updated_at=? WHERE job_id=?").bind(Date.now(),jobId).run();
 }
 let paymentUrl=String(result.payment_url||""),paymentReference=String(result.payment_reference||"");
 if(!paymentUrl||!paymentReference){
  const existingSites=await env.SITES.get(`sites_${job.chatId}`,"json")||[];
  const existingSite=existingSites.find(x=>String(x.siteId)===siteId);
  if(existingSite?.paymentReference&&existingSite?.paymentUrl){
   paymentReference=String(existingSite.paymentReference);paymentUrl=String(existingSite.paymentUrl);
  }else{
   const deterministicReference="wp_"+jobId.replace(/[^a-zA-Z0-9_-]/g,"").slice(0,80);
   const savedPending=await env.SITES.get(`pending_payment_${deterministicReference}`,"json");
   let payment=savedPending?.authorizationUrl?{reference:deterministicReference,authorization_url:savedPending.authorizationUrl}:null;
   if(!payment)payment=await initPaystack(job.chatId,job.price,env.PAYSTACK_SECRET_KEY,siteId,"site",null,null,env,deterministicReference);
   if(!payment?.authorization_url||!payment.reference){
    const error=new Error("Secure payment link could not be created for this website job.");
    error.code="PROVIDER_UNAVAILABLE";error.retryAfterSeconds=300;throw error;
   }
   paymentReference=String(payment.reference);paymentUrl=String(payment.authorization_url);
  }
  await env.BLOG_DB.prepare("UPDATE site_job_results SET payment_reference=?,payment_url=?,status='ready',updated_at=? WHERE job_id=?").bind(paymentReference,paymentUrl,Date.now(),jobId).run();
 }
 const sites=await env.SITES.get(`sites_${job.chatId}`,"json")||[];
 let owned=sites.find(x=>String(x.siteId)===siteId);
 if(!owned){
  owned={siteId,tier:job.tier,price:job.price,name:String(job.userText||"").substring(0,100),tweaksUsed:0,tweaksLimit:0,paid:false,paymentStatus:"pending",paymentReference,paymentUrl,createdAt:Date.now(),creationJobId:jobId};
  sites.push(owned);
 }else{
  owned.paymentReference=paymentReference;owned.paymentUrl=paymentUrl;owned.paymentStatus=owned.paid?"paid":"pending";
 }
 await env.SITES.put(`sites_${job.chatId}`,JSON.stringify(sites));
 const claim=await env.BLOG_DB.prepare("UPDATE site_job_results SET notification_claimed=1,status='notified',updated_at=? WHERE job_id=? AND notification_claimed=0").bind(Date.now(),jobId).run();
 if(Number(claim.meta?.changes||0)!==1){console.log("Duplicate website preview notification suppressed.",{jobId,siteId});return;}
 await sendMessage(env.TELEGRAM_TOKEN,job.chatId,`✅ Preview: ${base}/site/${siteId}\n\n💳 Unlock for ₦${Number(job.price).toLocaleString()}\n\n[Complete payment](${paymentUrl}) whenever you are ready. Payment is pending verification.\n\nUse /mysites to manage this preview.`);
 console.log("Single website preview and payment reference issued for queue job.",{jobId,siteId,paymentReference});
}

async function processTweakJob(job,env){
 const sites=await env.SITES.get(`sites_${job.chatId}`,"json")||[],owned=sites.find(x=>x.siteId===job.siteId&&x.paid===true),data=await env.SITES.get(`site_${job.siteId}`,"json");
 if(!owned||!data||String(data.ownerChatId||job.chatId)!==String(job.chatId))throw Error("Site not found or ownership check failed");
 if(job.isAssetOnly){
  const updated=ensureUploadedAssetsApplied(data.html,data.assets||[],job.assetPurpose);
  const base="https://website-bot.bobbyjohon8585.workers.dev";
  const changed=updated!==data.html;
  if(changed){data.html=updated;await env.SITES.put(`site_${job.siteId}`,JSON.stringify(data));}
  const labels={logo:"Logo",favicon:"Favicon",hero:"Hero image",gallery:"Gallery images"};
  const label=job.assetPurpose?(labels[job.assetPurpose]||"Image"):"Images";
  const resultLine=changed?"✅ "+label+" successfully added to your website.":"✅ "+label+" is already present on your website.";
  const siteNumber=sites.findIndex(site=>String(site.siteId)===String(job.siteId))+1;
  let message=resultLine+"\n\n[View updated website]("+base+"/site/"+job.siteId+")\n\nNo edit credit was used.";
  if(siteNumber>0)message+="\n\n✏️ Want to make another change to this website?\nSend /edit"+siteNumber+" and describe what you'd like to change.";
  await sendMessage(env.TELEGRAM_TOKEN,job.chatId,message);
  return;
 }
 const generatedUpdate=await generateTweak(data.html,job.userText,env,data.assets||[]);if(!isCompleteHtml(generatedUpdate))throw Error("AI provider returned incomplete tweaked HTML");const updated=applyResponsiveSafetyNet(ensureUploadedAssetsApplied(generatedUpdate,data.assets||[]));
 const base="https://website-bot.bobbyjohon8585.workers.dev";data.html=updated.replace(/BLOG_URL_PLACEHOLDER/g,base+"/blog/"+job.siteId);await env.SITES.put(`site_${job.siteId}`,JSON.stringify(data));
 owned.tweaksUsed=(owned.tweaksUsed||0)+1;await env.SITES.put(`sites_${job.chatId}`,JSON.stringify(sites));
 const remaining=Math.max(0,(owned.tweaksLimit||0)-owned.tweaksUsed);
 const siteNumber=sites.findIndex(site=>String(site.siteId)===String(job.siteId))+1;
 let message=`✅ Changes applied!\n${base}/site/${job.siteId}\n\n${remaining} ${remaining===1?"edit":"edits"} remaining.`;
 if(remaining>0&&siteNumber>0)message+=`\n\n✏️ Want to make another change to this website?\nSend /edit${siteNumber} and describe what you'd like to change.`;
 else if(remaining===0)message+=`\n\nYou have used all your free edits. Use /pay_tweak to unlock more edits.`;
 await sendMessage(env.TELEGRAM_TOKEN,job.chatId,message);
}

async function handlePaystackWebhook(request,env){
 let reference=null;
 if (!env.PAYSTACK_SECRET_KEY) return new Response("Payment service is not configured", { status: 503 });
 try{
  const raw=await request.text(),sig=request.headers.get("x-paystack-signature")||"",enc=new TextEncoder(),key=await crypto.subtle.importKey("raw",enc.encode(env.PAYSTACK_SECRET_KEY),{name:"HMAC",hash:"SHA-512"},false,["sign"]);
  const digest=await crypto.subtle.sign("HMAC",key,enc.encode(raw)),expected=Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");
  if(!constantTimeEqual(expected,sig.toLowerCase()))return new Response("Invalid signature",{status:401});
  const event=JSON.parse(raw);
  if(!event.data?.reference)return new Response("Ignored",{status:200});
  reference=String(event.data.reference);
  let pending=await env.SITES.get("pending_payment_"+reference,"json");
  if(event.event==="charge.failed"){
   if(!pending||pending.reference!==reference)return new Response("Unknown failed payment",{status:200});
   pending.status="failed";
   await env.SITES.put("pending_payment_"+reference,JSON.stringify(pending),{expirationTtl:2592000});
   if(pending.type==="site"){
    const sites=await env.SITES.get("sites_"+pending.chatId,"json")||[];
    const site=sites.find(x=>x.siteId===pending.siteId);
    if(site&&!site.paid){site.paymentStatus="failed";await env.SITES.put("sites_"+pending.chatId,JSON.stringify(sites));}
   }
   await sendMessage(env.TELEGRAM_TOKEN,pending.chatId,"Paystack reported that this payment did not complete. Your website has not been activated and no extra edits or domain order were added. Check your payment status before trying again; contact /support if you were debited.");
   return new Response("Failure recorded",{status:200});
  }
  if(event.event!=="charge.success")return new Response("Ignored",{status:200});
  // Compatibility for site/domain checkout links created before Phase 2 added pending-payment records.
  if(!pending){
   const legacy=event.data.metadata||{},legacyChat=String(legacy.chatId||"");
   if(legacyChat&&legacy.siteId&&!legacy.purchaseType){
    const legacySites=await env.SITES.get("sites_"+legacyChat,"json")||[];
    const legacySite=legacySites.find(x=>x.siteId===String(legacy.siteId)&&!x.paid);
    if(legacySite)pending={reference,chatId:legacyChat,type:"site",siteId:String(legacy.siteId),amountKobo:Math.round(Number(legacySite.price)*100),legacy:true};
   }else if(legacyChat&&legacy.type==="domain"&&legacy.domain){
    const ext=String(legacy.domain).endsWith(".com.ng")?".com.ng":String(legacy.domain).slice(String(legacy.domain).lastIndexOf("."));
    const amount=ext===".com.ng"?25000:[".com",".net",".org",".io",".dev"].includes(ext)?20000:0;
    if(amount)pending={reference,chatId:legacyChat,type:"domain",domain:String(legacy.domain),amountKobo:amount*100,legacy:true};
   }else if(legacyChat&&legacy.type==="tweak"){
    const legacySites=await env.SITES.get("sites_"+legacyChat,"json")||[],paid=legacySites.filter(x=>x.paid===true);
    // Older tweak checkouts did not record a site ID. Auto-credit only when the owner has exactly one paid site.
    if(paid.length===1)pending={reference,chatId:legacyChat,type:"tweak",targetSiteId:paid[0].siteId,amountKobo:300000,legacy:true};
   }
  }
  if(!pending||pending.reference&&pending.reference!==reference)return new Response("Unknown payment reference",{status:400});
  if(!pending.reference)pending.reference=reference;
  const vr=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,{headers:{Authorization:`Bearer ${env.PAYSTACK_SECRET_KEY}`,Accept:"application/json"},signal:AbortSignal.timeout(10000)}),payload=await vr.json(),v=payload?.data;
  if(!vr.ok||!payload.status||!v||v.status!=="success"||Number(v.amount)!==Number(pending.amountKobo)||String(v.currency).toUpperCase()!=="NGN"||String(v.reference)!==reference)return new Response("Payment verification failed",{status:400});
  const m=v.metadata||{};
  const typeMatches=pending.legacy
    ? (pending.type==="site"?!m.purchaseType&&String(m.siteId)===String(pending.siteId):pending.type==="domain"?m.type==="domain"&&String(m.domain)===String(pending.domain):pending.type==="tweak"&&m.type==="tweak")
    : String(m.purchaseType)===String(pending.type);
  if(String(m.chatId)!==String(pending.chatId)||!typeMatches||(pending.siteId&&String(m.siteId)!==String(pending.siteId))||(!pending.legacy&&pending.targetSiteId&&String(m.targetSiteId)!==String(pending.targetSiteId))||(pending.domain&&String(m.domain)!==String(pending.domain)))return new Response("Payment metadata mismatch",{status:400});
  await env.BLOG_DB.prepare("CREATE TABLE IF NOT EXISTS payment_events(reference TEXT PRIMARY KEY,chat_id TEXT NOT NULL,purchase_type TEXT NOT NULL,amount_kobo INTEGER NOT NULL,currency TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL DEFAULT 0)").run();
  const columns=await env.BLOG_DB.prepare("PRAGMA table_info(payment_events)").all();
  if(!(columns.results||[]).some(col=>col.name==="updated_at"))await env.BLOG_DB.prepare("ALTER TABLE payment_events ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0").run();
  const now=Date.now();
  const claim=await env.BLOG_DB.prepare("INSERT OR IGNORE INTO payment_events(reference,chat_id,purchase_type,amount_kobo,currency,status,created_at,updated_at) VALUES(?,?,?,?,?,'processing',?,?)").bind(reference,String(pending.chatId),pending.type,Number(pending.amountKobo),"NGN",now,now).run();
  if(!claim.meta)throw Error("Payment idempotency ledger did not return metadata");
  if(Number(claim.meta.changes)!==1){
   const prior=await env.BLOG_DB.prepare("SELECT status,updated_at FROM payment_events WHERE reference=?").bind(reference).first();
   if(prior?.status==="processed")return new Response("Already processed",{status:200});
   if(prior?.status!=="processing")return new Response("Payment is awaiting reconciliation",{status:503});
   if(now-Number(prior.updated_at||0)<120000)return new Response("Payment fulfillment is already in progress",{status:503});
   const takeover=await env.BLOG_DB.prepare("UPDATE payment_events SET updated_at=? WHERE reference=? AND status='processing' AND updated_at=?").bind(now,reference,Number(prior.updated_at||0)).run();
   if(!takeover.meta||Number(takeover.meta.changes)!==1)return new Response("Payment fulfillment is already in progress",{status:503});
  }
  const chat=pending.chatId;
  if(pending.type==="tweak"){
   const sites=await env.SITES.get(`sites_${chat}`,"json")||[],site=sites.find(x=>x.siteId===pending.targetSiteId&&x.paid===true);if(!site)throw Error("Tweak target ownership check failed");
   site.processedPaymentRefs=site.processedPaymentRefs||[];
   if(!site.processedPaymentRefs.includes(reference)){site.tweaksLimit=Math.max(0,Number(site.tweaksLimit)||0)+5;site.processedPaymentRefs.push(reference);await env.SITES.put(`sites_${chat}`,JSON.stringify(sites));}
   const pendingEditKey=`pending_edit_${chat}_${site.siteId}`;
   const savedEdit=await env.SITES.get(pendingEditKey);
   if(savedEdit){
    await env.JOB_QUEUE.send({jobId:`paid-tweak-${reference}`,chatId:chat,userText:savedEdit,siteId:site.siteId,isTweak:true,createdAt:Date.now()});
    await env.SITES.delete(pendingEditKey);
    await sendMessage(env.TELEGRAM_TOKEN,chat,`🎉 Payment confirmed. 5 additional edits unlocked for *${site.name}*.\n\n⏳ Your saved edit request is now being applied.`);
   }else{
    await sendMessage(env.TELEGRAM_TOKEN,chat,`🎉 Payment confirmed. 5 additional edits unlocked for *${site.name}*. Send your edit request whenever you are ready.`);
   }
  }else if(pending.type==="domain"){
   const orderKey=`domain_order_${reference}`,existingOrder=await env.SITES.get(orderKey);
   if(!existingOrder){
    await env.SITES.put(orderKey,JSON.stringify({reference,chatId:String(chat),domain:pending.domain,amountKobo:Number(pending.amountKobo),status:"paid_pending_manual_registration",createdAt:Date.now()}),{expirationTtl:31536000});
    if (env.ADMIN_CHAT_ID) await sendMessage(env.TELEGRAM_TOKEN, env.ADMIN_CHAT_ID, `🔔 *PAID DOMAIN ORDER*\nDomain: *${pending.domain}*\nChat: ${chat}\nReference: ${reference}\nStatus: Awaiting manual registrar confirmation.`);
    else console.error("Paid domain order received but ADMIN_CHAT_ID is not configured.", reference);
    await sendMessage(env.TELEGRAM_TOKEN,chat,`🎉 Payment confirmed for *${pending.domain}*. Order recorded and awaiting manual registration. We'll update you after registrar confirmation. Reference: ${reference}`);
   }
  }else if(pending.type==="site"){
   const sites=await env.SITES.get(`sites_${chat}`,"json")||[];
   let site=sites.find(x=>x.siteId===pending.siteId);
   let sd=await env.SITES.get(`site_${pending.siteId}`,"json");
   let restoredAfterDeletion=false;
   if(!site||!sd){
    const deleted=await env.SITES.get(`deleted_site_${pending.siteId}`,"json");
    if(!deleted||String(deleted.chatId)!==String(chat)||!deleted.site||!deleted.siteData)throw Error("Site ownership verification failed");
    site=deleted.site;sd=deleted.siteData;restoredAfterDeletion=true;
    if(!sites.some(x=>x.siteId===pending.siteId))sites.push(site);
    for(const post of deleted.posts||[]) await env.BLOG_DB.prepare("INSERT OR IGNORE INTO posts(id,site_id,title,slug,body,created_at) VALUES(?,?,?,?,?,?)").bind(post.id,pending.siteId,post.title,post.slug,post.body,post.created_at).run();
    await env.SITES.delete(`deleted_site_${pending.siteId}`);
   }
   if(sd.ownerChatId&&String(sd.ownerChatId)!==String(chat))throw Error("Site ownership verification failed");
   if(!sd.ownerChatId)sd.ownerChatId=String(chat);
   site.processedPaymentRefs=site.processedPaymentRefs||[];
   if(!site.processedPaymentRefs.includes(reference)){
    if(!site.paid){sd.paid=true;await env.SITES.put(`site_${pending.siteId}`,JSON.stringify(sd));site.paid=true;site.paymentStatus="paid";site.tweaksUsed=0;site.tweaksLimit=3;}
    site.processedPaymentRefs.push(reference);
    await env.SITES.put(`sites_${chat}`,JSON.stringify(sites));
   }
   await env.SITES.put(`active_${chat}`,pending.siteId);
   const base="https://website-bot.bobbyjohon8585.workers.dev";
   let msg=restoredAfterDeletion?`🎉 *Payment confirmed — your deleted website has been restored!*\n\n`:`🎉 *Payment confirmed — your site is live!*\n\n`;
   msg+=`🔗 ${base}/site/${pending.siteId}\n`;
   if(sd.html.includes("/blog/"))msg+=`📝 Blog: ${base}/blog/${pending.siteId}\n`;
   const pendingEditKey=`pending_edit_${chat}_${pending.siteId}`;
   const savedEdit=await env.SITES.get(pendingEditKey);
   if(savedEdit){
    await env.JOB_QUEUE.send({jobId:`paid-${reference}`,chatId:chat,userText:savedEdit,siteId:pending.siteId,isTweak:true,createdAt:Date.now()});
    await env.SITES.delete(pendingEditKey);
    msg+="\n\n⏳ Your edit request from before payment has been saved and is now being applied. You don't need to send it again.";
   }else{
    msg+="\n\n✏️ You have 3 free edits. Describe a change whenever you're ready.";
   }
   msg+=`\n\nYou can request *any other website changes* too — just describe what you want changed in this chat. Your 3 free edits are not limited to images.\n\n🖼️ *Optional: add or change website images*\nFor image uploads, send one of these commands and the bot will ask you to upload the image:\n\n/applylogo — Add or change your logo\n/applyfavicon — Add a favicon\n/applyhero — Add a hero/banner image\n/applygallery — Add gallery images\n\nThese image uploads are extra and do not use your 3 free edit credits.`;
   await sendMessage(env.TELEGRAM_TOKEN,chat,msg);
  }else throw Error("Unsupported payment type");
  await env.BLOG_DB.prepare("UPDATE payment_events SET status='processed',updated_at=? WHERE reference=?").bind(Date.now(),reference).run();
  pending.status="processed";
  await env.SITES.put("pending_payment_"+reference,JSON.stringify(pending),{expirationTtl:2592000});
  return new Response("OK",{status:200});
 }catch(e){console.error("Webhook processing error:",e.message);return new Response("Webhook processing failed",{status:500})}
}


async function initPaystack(chatId,amount,secretKey,siteId,type,domain,targetSiteId,env,referenceOverride=null){
 try{
  if(!env||!secretKey||!Number.isFinite(Number(amount))||Number(amount)<=0)return null;
  const amountKobo=Math.round(Number(amount)*100),purchaseType=type||"site",metadata={chatId:String(chatId),purchaseType,expectedAmountKobo:amountKobo,currency:"NGN"};
  if(purchaseType==="tweak")metadata.targetSiteId=String(targetSiteId||"");else if(purchaseType==="domain")metadata.domain=String(domain||"");else metadata.siteId=String(siteId||"");
  const payload={email:`user${chatId}@webpanda.app`,amount:amountKobo,currency:"NGN",metadata};
  if(referenceOverride)payload.reference=String(referenceOverride);
  const res=await fetch("https://api.paystack.co/transaction/initialize",{method:"POST",headers:{Authorization:`Bearer ${secretKey}`,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)}),out=await res.json();
  if(!res.ok||!out.status||!out.data?.authorization_url||!out.data?.reference){console.error("Paystack init:",res.status,out.message);return null}
  const p={reference:String(out.data.reference),chatId:String(chatId),type:purchaseType,siteId:siteId?String(siteId):null,targetSiteId:targetSiteId?String(targetSiteId):null,domain:domain?String(domain):null,amountKobo,currency:"NGN",authorizationUrl:String(out.data.authorization_url),createdAt:Date.now()};
  await env.SITES.put(`pending_payment_${p.reference}`,JSON.stringify(p),{expirationTtl:2592000});return out.data;
 }catch(e){console.error("Paystack init error:",e.message);return null}
}

function generateId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sendMessage(token, chatId, text) {
  // Normalize escaped newline sequences so Telegram always receives real line breaks.
  const messageText = String(text).replace(/\\\\n/g, "\\n");
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: messageText, parse_mode: "Markdown", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000)
    });
    let result = {};
    try { result = await response.json(); } catch (_) {}
    if (!response.ok || result?.ok !== true) {
      const description = String(result?.description || "No Telegram error description");
      console.error("Telegram sendMessage rejected.", { chatId: String(chatId), httpStatus: response.status, telegramDescription: description, textLength: messageText.length });
      // MarkdownV1 treats underscores, asterisks and brackets as formatting.
      // Retry without parse_mode when a message contains unescaped user-facing text.
      if (/can't parse entities|can't find end of the entity|can't find the end of the entity/i.test(description)) {
        const plainResponse = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: messageText, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(15000)
        });
        let plainResult = {};
        try { plainResult = await plainResponse.json(); } catch (_) {}
        if (!plainResponse.ok || plainResult?.ok !== true) {
          console.error("Telegram plain-text fallback rejected.", { chatId: String(chatId), httpStatus: plainResponse.status, telegramDescription: plainResult?.description || "No Telegram error description", textLength: messageText.length });
          return false;
        }
        console.log("Telegram message delivered using plain-text fallback.", { chatId: String(chatId), textLength: messageText.length });
        return true;
      }
      return false;
    }
    return true;
  } catch (error) {
    console.error("Telegram sendMessage request failed.", { chatId: String(chatId), name: error?.name || "Error", message: error?.message || String(error), textLength: messageText.length });
    return false;
  }
}

function ensureClientSidePageRouter(value) {
  let html = String(value || "");
  if (!/<section\b[^>]*\bdata-page\s*=/i.test(html) || !/<nav\b/i.test(html)) return html;
  const router = '<style id="webpanda-page-router-style">section[data-page][hidden]{display:none!important}</style>\n' +
    '<script id="webpanda-page-router">(function(){' +
    'function init(){var pages=[].slice.call(document.querySelectorAll("section[data-page]"));' +
    'var links=[].slice.call(document.querySelectorAll("nav a[href^=\\\"#\\\"]"));if(!pages.length||!links.length)return;' +
    'var map={};pages.forEach(function(p){var s=(p.getAttribute("data-page")||p.id||"").trim().toLowerCase();if(s)map[s]=p;});' +
    'function render(){var h=decodeURIComponent((location.hash||"").replace(/^#/,"")).trim().toLowerCase();' +
    'var active=map[h]?h:(map.home?"home":Object.keys(map)[0]);' +
    'pages.forEach(function(p){var s=(p.getAttribute("data-page")||p.id||"").trim().toLowerCase();var on=s===active;p.hidden=!on;p.setAttribute("aria-hidden",on?"false":"true");if(on)p.setAttribute("aria-current","page");else p.removeAttribute("aria-current");});' +
    'links.forEach(function(a){var on=(a.getAttribute("href")||"").slice(1).toLowerCase()===active;if(on)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current");a.classList.toggle("active",on);});}' +
    'window.addEventListener("hashchange",render);window.addEventListener("popstate",render);render();setTimeout(render,0);}' +
    'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();})();</script>';
  if (html.indexOf('id="webpanda-page-router"') !== -1) return html;
  const bodyClose = html.toLowerCase().lastIndexOf("</body>");
  return bodyClose < 0 ? html : html.slice(0, bodyClose) + router + "\n" + html.slice(bodyClose);
}

async function generateWebsite(userPrompt, tier, env, uploadedAssets = []) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${env.GEMINI_API_KEY}`;
  const tierRules = {
    Starter: `STARTER — ₦50,000
- Deliver one single-page, static website.
- Keep it focused: use the sections genuinely needed for the customer's brief, such as hero, about, services/products, gallery, FAQs, and contact.
- Make it visually polished and responsive, but keep the implementation lightweight.
- Use static content and simple front-end interactions only.
- Do not build separate pages, a dashboard, user accounts, database-backed features, CMS, or complex application workflows.`,
    Business: `BUSINESS — ₦85,000
- Deliver a professional multi-page business website with at least 3 distinct, fully navigable page views. Build 3–5 or more when the customer's brief requires them.
- Give each page a clear purpose, such as Home, About, Services or Products, Gallery or Portfolio, and Contact. Choose the pages that fit the business; do not force irrelevant pages.
- Provide clear navigation between distinct page views. Because the website is delivered as one self-contained HTML file, implement page-like views with reliable client-side routing (for example, hash routes) so navigation behaves like a small multi-page website rather than one very long scrolling landing page.
- Use professional layouts, consistent branding, responsive design, and useful lightweight interactions.
- Keep it primarily static. Do not add a full admin dashboard, user account system, database, CMS, or complex application backend.`,
    Complex: `COMPLEX — ₦180,000
- Deliver a premium, professionally structured website or web-app experience shaped by the customer's exact brief.
- Deliver at least 5 distinct, fully navigable page views, and build 5–10 or more when the customer's brief justifies them. Use separate page views with clear navigation, not one oversized landing page or a collection of scrolling sections.
- Include appropriate advanced front-end functionality requested in the brief, such as searchable/filterable catalogues, booking flows, dashboards, multi-step forms, interactive listings, or account-interface prototypes.
- Use polished information architecture, refined visual design, responsive layouts, and thoughtful interaction states throughout.
- Implement real server-side features only when the brief supplies a usable backend/API or the existing platform actually supports it. Otherwise build the strongest honest front-end experience possible, using clearly separated demo/local interactions where appropriate. Never pretend a form was submitted, a payment processed, an account authenticated, or data saved to a remote database when that did not happen.`
  };
  const selectedTier = tierRules[tier] || tierRules.Starter;
  const systemPrompt = `You are WebPanda's website production AI: a senior product designer, UX strategist, and front-end engineer. Your job is to build the website the customer asked for, at the quality and scope supported by the plan they purchased.

CUSTOMER-FIRST BUILD RULES:
- Read and understand the customer's complete brief before making design or architecture decisions.
- The customer's actual business, audience, goals, requested pages, content, and features determine what you build. The plan is a budget and scope boundary, NOT a website template.
- Never generate the same generic layout just because two customers selected the same plan. Adapt the structure, page names, content, visual direction, and interactions to each brief.
- Prioritise the customer's most important requested outcomes within the selected plan. If a request exceeds the plan's scope, deliver the closest useful version that fits the plan without adding excluded complexity. Do not lecture, refuse, upsell, or write an explanation about plan limits. Just build the best suitable website within scope.
- Do not add unnecessary features, pages, dashboards, or complexity that the customer did not ask for.

SELECTED PLAN SCOPE:
${selectedTier}

DESIGN AND CONTENT:
- Infer the business type, audience, primary user goals, and suitable visual direction from the brief. Make the result feel purpose-built, not like a generic template.
- Use a deliberate design system: cohesive palette, typography, spacing, grid, hierarchy, responsive components, and consistent interaction states.
- Write clear, natural, useful copy relevant to the customer's business and requested pages.
- Do not invent awards, testimonials, client logos, statistics, certifications, addresses, product claims, or business facts. Use concise, clearly labelled placeholders only when essential details are missing.
- Use semantic HTML5, accessible labels, keyboard-friendly controls, visible focus states, sufficient contrast, descriptive page title, meta description, and sensible heading order.
- RESPONSIVE DESIGN IS MANDATORY: build mobile-first, then progressively enhance for tablet and desktop. Design for 375px, 390px, 430px, 768px, 1024px, 1366px, and 1440px viewport widths.
- Include <meta name="viewport" content="width=device-width, initial-scale=1">.
- Use fluid containers, CSS Grid/Flexbox, clamp() where useful, and sensible breakpoints. Avoid fixed page widths for ordinary content.
- Prevent horizontal scrolling: constrain media to containers, wrap long text, set min-width:0 on grid/flex children, and make tables, cards, and forms adapt to narrow screens.
- Mobile: stack columns where needed, provide compact accessible navigation or a working menu toggle, keep text readable, use comfortably tappable controls (about 44px minimum), and avoid clipped content.
- Tablet and desktop: use available width deliberately, balanced max-width content, multi-column layouts where appropriate, consistent spacing, and navigation suited to larger screens. Do not merely stretch the mobile layout.
- Check mentally at every listed width for overlap, clipped navigation, overflow, tiny text, and awkward blank gaps.
- Use tasteful visual assets only when suitable. Prefer reliable remote image URLs or elegant CSS treatments; include descriptive alt text. Do not reference local files that do not exist.
- Implement navigation, mobile menus, tabs, accordions, filters, and buttons when included in the brief. Every visible control must work or be clearly presented as a non-functional visual element; do not leave dead buttons.
- Before writing the website, extract every explicit feature the customer requested (for example booking, product catalogue/cart, login, dashboard, search/filter, gallery, and contact form). Include the appropriate visible interface and working front-end interaction for each one. Do not silently omit requested features. If a real external service or backend is unavailable, make the limitation honest in the interface and never fake a successful remote action.
- Forms must validate inputs and provide honest feedback. Never claim a message was sent or an external action completed unless a real integration exists.
- Use vanilla JavaScript only. No external frameworks, build tools, or dependencies. Keep CSS and JS embedded in the document.
- Keep interactions resilient: guard missing elements, support reduced motion, and avoid console errors.
- MULTI-PAGE IMPLEMENTATION CONTRACT (Business and Complex): this platform stores one HTML file, so implement a real client-side multi-page application inside that file. Create one dedicated <section data-page="home" id="home">...</section> for EACH page, with a unique slug and substantial page-specific content. Do not make ordinary scrolling sections masquerade as pages.
- Add a primary <nav> whose links use href="#home", href="#about", etc. Every link must match exactly one data-page view. Only the active page view may be visible; hide inactive views with the hidden attribute or a dedicated CSS class, and implement a vanilla-JS router that switches views on click, handles initial direct hash URLs, browser back/forward, and updates active navigation state. The home page must render when no valid hash exists.
- Each page must have its own distinct layout/content purpose, not duplicated filler. Give each page a real heading, useful copy, and relevant components. Avoid tiny placeholder pages. Aim for at least 350 meaningful visible text characters per page, excluding navigation, footer, scripts, and styles.
- COMPLEX QUALITY BAR: build at least 5 full page views and aim for 18,000+ characters of complete HTML/CSS/JS when the brief calls for a professional multi-page site. Include all explicit requested pages and features even when this means exceeding the minimum.
- PLAN PAGE MINIMUMS ARE MANDATORY: Business must have at least 3 distinct page views; Complex must have at least 5. A set of scrolling sections on one landing page does not count. Put every page in the primary navigation and make each destination render its own page-specific content.

BLOG:
If the customer's brief requests a blog, news, articles, posts, updates, magazine, journal, or press section, add a visible Blog navigation link with href="BLOG_URL_PLACEHOLDER". Otherwise do not add a Blog link.

OUTPUT CONTRACT:
Return exactly one complete, self-contained HTML5 document, with embedded <style> and <script>. Include functional vanilla JavaScript for requested interactions such as menus, navigation, tabs, accordions, filters, and form validation. Do not omit JavaScript merely because CSS is also present. If no interaction is needed, include only a minimal harmless script rather than inventing features. No markdown, explanations, plan commentary, or code fences. Begin with <!DOCTYPE html> and include closing </html>. Do not omit required pages, sections, CSS, JavaScript, or functionality, and do not truncate the document.`;

  const assetBrief = formatUploadedAssetBrief(uploadedAssets);
  const fullPrompt = systemPrompt + "\n\nCUSTOMER WEBSITE BRIEF:\n" + userPrompt + assetBrief;
  let html = ensureClientSidePageRouter(await callWithFallback(url, fullPrompt, env));
  const initialAudit = auditWebsiteQuality(html, tier, userPrompt)
  if (!initialAudit.ok) {
    console.warn("Generated website failed plan quality gate; requesting repair.", {
      tier, issues: initialAudit.issues, htmlChars: html.length
    });
    const repairPrompt = `You are repairing a website that failed its plan quality check. Return ONLY one complete, self-contained HTML5 document. Do not explain anything.

CUSTOMER'S ORIGINAL BRIEF:
${String(userPrompt).slice(0, 9000)}

PURCHASED PLAN: ${tier}
QUALITY FAILURES THAT MUST BE FIXED:
${initialAudit.issues.map((issue, i) => (i + 1) + ". " + issue).join("\n")}

CURRENT WEBSITE HTML TO REPAIR:
${html}

REPAIR REQUIREMENTS:
- Preserve the customer's business identity, requested content, design direction, images, links and any working features.
- Do not replace the website with a generic template or a short landing page.
- Business requires at least 3 genuinely distinct, navigable page views; Complex requires at least 5 genuinely distinct, navigable page views. Build more when the brief calls for them.
- Implement each page as a dedicated <section data-page="unique-slug" id="unique-slug"> with substantial page-specific content. Create at least 5 for Complex and at least 3 for Business.
- Put every page in a real primary <nav> with matching href="#unique-slug" links. Only one page view should be visible at a time. Include a working vanilla-JS router for click navigation, initial/direct hash URLs, browser back/forward, and active nav state.
- Give every page at least 350 meaningful visible text characters; do not pad with repeated filler or count navigation/footer text. Keep the customer's explicitly requested pages and features.
- Keep all requested functionality. Do not remove a feature to shorten the document.
- Implement every missing customer-requested feature as a visible, usable interface with working front-end interactions. Never claim remote payments, authentication, or database actions that are not actually connected.
- Keep it responsive, accessible, and functional on mobile and desktop.
- Start with <!DOCTYPE html>; include complete <html>, <body>, closing </body> and </html>. Return compact but readable complete HTML only.`;
    html = ensureClientSidePageRouter(await callWithFallback(url, repairPrompt, env, { compactOnRetry: true }));
    const repairedAudit = auditWebsiteQuality(html, tier, userPrompt)
    if (!repairedAudit.ok) {
      console.error("Website still failed plan quality gate after repair; refusing to save.", {
        tier, issues: repairedAudit.issues, htmlChars: html.length
      });
      const error = new Error("Generated website did not meet the " + tier + " plan quality requirements after automatic repair: " + repairedAudit.issues.join("; "));
      error.code = "WEBSITE_QUALITY_FAILED";
      throw error;
    }
    console.log("Website passed plan quality gate after automatic repair.", {
      tier, pageViews: repairedAudit.pageViews, htmlChars: html.length
    });
  } else {
    console.log("Website passed plan quality gate.", { tier, pageViews: initialAudit.pageViews, htmlChars: html.length });
  }
  return html;
}

async function generateTweak(currentHtml, tweakRequest, env, uploadedAssets = []) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${env.GEMINI_API_KEY}`;
  const prompt = `You are editing an existing customer website. Apply the requested change carefully while preserving all unrelated design, content, layout, working features, links, forms, navigation, responsive behavior, and existing integrations.

EDIT REQUEST:
${tweakRequest}
${formatUploadedAssetBrief(uploadedAssets)}

IMPORTANT:
- Treat the existing HTML as the source of truth. Do not redesign or rewrite unrelated parts.
- Keep it a complete, valid, self-contained HTML5 document with embedded CSS and vanilla JavaScript.
- Preserve existing Blog links and their href exactly. If adding a Blog link because the user requested a blog/news/articles feature, use href="BLOG_URL_PLACEHOLDER".
- Preserve accessibility, mobile responsiveness, existing interactions and integrations.
- Do not invent business facts or claim backend actions that are not implemented.
- Return only the complete updated HTML document, starting with <!DOCTYPE html>. No markdown or explanations.

EXISTING WEBSITE HTML:
${currentHtml}`;
  try {
    return await callGemini(url, prompt, { compactOnRetry: true });
  } catch (geminiError) {
    const retryable = geminiError && (geminiError.code === "GEMINI_DAILY_QUOTA" || geminiError.code === "PROVIDER_UNAVAILABLE");
    if (!retryable || !env.GROQ_API_KEY) throw geminiError;
    console.warn("Gemini edit unavailable; attempting compact Groq patch fallback.", { reason: geminiError.code, htmlChars: currentHtml.length });
    const patched = await callGroqEditPatch(currentHtml, tweakRequest, env.GROQ_API_KEY);
    if (!isCompleteHtml(patched)) throw new Error("Groq edit patch did not produce a complete website document");
    console.log("Groq targeted edit patch applied successfully.", { originalHtmlChars: currentHtml.length, updatedHtmlChars: patched.length });
    return patched;
  }
}

function buildEditContext(html, request) {
  const source = String(html || "");
  const windows = [];
  const addWindow = (start, end) => {
    start = Math.max(0, start); end = Math.min(source.length, end);
    if (end <= start) return;
    const overlap = windows.find(w => start <= w.end + 250 && end >= w.start - 250);
    if (overlap) { overlap.start = Math.min(overlap.start, start); overlap.end = Math.max(overlap.end, end); }
    else windows.push({ start, end });
  };
  // Prioritize the exact areas named in the request before generic page structure.
  addWindow(0, Math.min(source.length, 1400));
  const stop = new Set(["with","that","this","from","have","must","make","every","page","pages","website","existing","functional","professional","ensure","should","their","about","into","will"]);
  const words = [...new Set(String(request).toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [])].filter(w => !stop.has(w)).slice(0,30);
  for (const word of words) {
    const re = new RegExp(word, "ig");
    let hits = 0, hit;
    while ((hit = re.exec(source)) && hits < 4) { addWindow(hit.index - 550, hit.index + 950); hits++; }
  }
  // Add navigation and page-section context after request-specific matches.
  const structural = /<(?:nav|header|main|section|footer)\b[^>]*>/gi;
  let match, count = 0;
  while ((match = structural.exec(source)) && count < 45) { addWindow(match.index, match.index + 650); count++; }
  windows.sort((x,y) => x.start - y.start);
  let context = "";
  for (const w of windows) {
    const piece = source.slice(w.start, w.end);
    if (context.length + piece.length <= 4500) context += "\n\n[HTML excerpt offsets " + w.start + "-" + w.end + "]\n" + piece;
  }
  return context;
}
async function callGroqEditPatch(currentHtml, tweakRequest, apiKey) {
  const context = buildEditContext(currentHtml, tweakRequest);
  const prompt = `You are a precise HTML patch generator. Return ONLY valid JSON in this shape:
{"operations":[{"find":"an exact existing substring copied from an excerpt","replace":"replacement HTML, CSS, or JavaScript"}]}

Customer edit request:
${String(tweakRequest).slice(0,5000)}

Website excerpts (the complete original HTML is preserved outside these excerpts):
${context}

Rules:
- Make the smallest safe changes that fulfil the request.
- Each find string must be copied exactly from an excerpt and occur exactly once in the full original HTML.
- Keep find strings short but unique (about 25-120 characters). Do not include excerpt labels.
- Return only 1 to 3 non-overlapping operations. Keep replacement values as small fragments; never rewrite a whole page or document.
- For a logo/image request, make only the smallest required markup change and use the exact supplied image URL.
- Do not repeat unchanged surrounding HTML, CSS, or JavaScript inside replacement values.
- Preserve unrelated markup, IDs, navigation, forms, styles, scripts and integrations.
- Do not add fake links, fake backend behavior, or placeholder functionality.
- Return valid JSON only. No markdown or explanation.`;
  const estimatedInputTokens = Math.ceil(prompt.length / 4);
  const maxCompletionTokens = Math.min(1800, 7400 - estimatedInputTokens);
  if (maxCompletionTokens < 700) { const error = new Error("Groq edit patch context is too large for the current 8,000 TPM limit."); error.code = "GROQ_PROMPT_TOO_LARGE"; throw error; }
  console.log("Groq targeted edit budget:", JSON.stringify({ originalHtmlChars: currentHtml.length, contextChars: context.length, promptChars: prompt.length, estimatedInputTokens, maxCompletionTokens }));
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({ model: "openai/gpt-oss-120b", messages: [{ role: "user", content: prompt }], max_completion_tokens: maxCompletionTokens, temperature: 0.1 }),
    signal: AbortSignal.timeout(120000)
  });
  let data; try { data = await response.json(); } catch (_) { data = {}; }
  if (!response.ok) {
    const detail = String(data.error && data.error.message || "HTTP " + response.status);
    if (/failed to validate json|failed_generation/i.test(detail)) {
      console.error("Groq rejected constrained edit-patch JSON generation.", { status: response.status, detail: detail.slice(0, 350), failedGeneration: String(data.error && data.error.failed_generation || "").slice(0, 500) });
    }
    if (response.status === 429 || /rate limit reached|tokens per minute|\\bTPM\\b/i.test(detail)) {
      const retryMatch = detail.match(/try again in\s+([\d.]+)s/i);
      const headerRetry = Number(response.headers.get("retry-after") || 0);
      const rateError = new Error("Groq rate limit reached: " + detail.slice(0,220));
      rateError.code = "GROQ_RATE_LIMIT";
      rateError.retryAfterSeconds = Math.ceil(headerRetry || (retryMatch ? Number(retryMatch[1]) : 30));
      throw rateError;
    }
    throw new Error("Groq patch API error: " + detail.slice(0,250));
  }
  let raw = String(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || "").trim();
  const finishReason = data.choices && data.choices[0] && data.choices[0].finish_reason || null;
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  // Accept a JSON object surrounded by brief model commentary, but never guess missing data.
  if (!raw.startsWith("{")) {
    const firstBrace = raw.indexOf("{");
    const lastBrace = raw.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) raw = raw.slice(firstBrace, lastBrace + 1);
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (_) {
    console.error("Groq returned invalid edit patch JSON.", {
      responseChars: raw.length, finishReason, responsePreview: raw.slice(0,700),
      responseTail: raw.slice(-300), contextChars: context.length, maxCompletionTokens
    });
    const error = new Error("Groq returned invalid edit patch JSON" + (finishReason === "length" ? " (response was truncated)" : ""));
    error.code = "GROQ_INVALID_PATCH_JSON";
    throw error;
  }
  if (!Array.isArray(parsed.operations) || parsed.operations.length < 1 || parsed.operations.length > 8) { console.error("Groq returned no usable patch operations.", { responseChars: raw.length, responsePreview: raw.slice(0,500), operationCount: Array.isArray(parsed.operations) ? parsed.operations.length : null }); throw new Error("Groq returned no usable targeted edit operations"); }
  let updated = String(currentHtml);
  for (const op of parsed.operations) {
    if (!op || typeof op.find !== "string" || !op.find || typeof op.replace !== "string") throw new Error("Groq returned a malformed edit operation");
    const first = updated.indexOf(op.find);
    if (first < 0 || updated.indexOf(op.find, first + 1) >= 0) throw new Error("Groq edit patch did not match one unique location; refusing unsafe edit");
    updated = updated.slice(0, first) + op.replace + updated.slice(first + op.find.length);
  }
  if (!isCompleteHtml(updated)) throw new Error("Groq patch damaged the website document; refusing to save");
  return updated;
}
function applyResponsiveSafetyNet(value) {
  if (!isCompleteHtml(value)) return value;
  let html = value;
  const viewportTag = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  if (!/<meta\s+name=["']viewport["']/i.test(html)) {
    if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, (match) => match + "\n  " + viewportTag);
    else html = html.replace(/<html([^>]*)>/i, (match) => match + "\n<head>" + viewportTag + "</head>");
  }
  const safetyCss = '<style id="webpanda-responsive-safety">\n' +
    '*,*::before,*::after{box-sizing:border-box}\n' +
    'html{width:100%;max-width:100%;overflow-x:clip}\n' +
    'body{width:100%;max-width:100%;min-width:0;margin-inline:auto}\n' +
    'img,video,canvas,svg,iframe{max-width:100%}\n' +
    'img,video,canvas{height:auto}\n' +
    'pre,code{max-width:100%;overflow-wrap:anywhere;white-space:pre-wrap}\n' +
    'input,select,textarea,button{max-width:100%;font:inherit}\n' +
    '@media (max-width:767px){body{min-width:0}img,video,iframe{max-width:100%}}\n' +
    '</style>';
  if (!/id=["']webpanda-responsive-safety["']/i.test(html) && /<\/head\s*>/i.test(html)) {
    html = html.replace(/<\/head\s*>/i, safetyCss + "\n</head>");
  }
  return html;
}

function detectRequestedWebsiteFeatures(brief) {
  const text = String(brief || "").toLowerCase();
  const rules = [
    { name: "booking or appointment flow", re: /\b(book(?:ing)?|appointment(?:s)?|reservation(?:s)?|schedule a visit|schedule a consultation)\b/i, check: /<form\b|type\s*=\s*["']date["']|type\s*=\s*["']time["']|booking|appointment|reservation|schedule/i },
    { name: "e-commerce catalogue and cart", re: /\b(online store|e-?commerce|shop(?:ping)? cart|checkout|sell products|product catalogue|product catalog)\b/i, check: /add to cart|shopping cart|checkout|product(s)?|cart-count/i },
    { name: "login or account interface", re: /\b(login|log in|sign in|register|sign up|user account|member account|authentication)\b/i, check: /type\s*=\s*["']password["']|login|log in|sign in|register|sign up|account/i },
    { name: "dashboard or admin interface", re: /\b(dashboard|admin panel|admin portal|management portal)\b/i, check: /dashboard|admin panel|overview|analytics|management/i },
    { name: "search and filtering", re: /\b(search bar|search function|searchable|search and filter|filter(?:ing)?|sort(?:ing)?)\b/i, check: /type\s*=\s*["']search["']|\bsearch\b|\bfilter\b/i },
    { name: "gallery or portfolio", re: /\b(photo gallery|image gallery|portfolio|project showcase)\b/i, check: /gallery|portfolio|project(s)?|\.jpg|\.png|\.webp/i },
    { name: "contact form", re: /\b(contact form|enquiry form|inquiry form|send us a message)\b/i, check: /<form\b[\s\S]*?(?:email|message|textarea)|textarea|type\s*=\s*["']email["']/i }
  ];
  return rules.filter(rule => {
    const match = rule.re.exec(text);
    if (!match) return false;
    const before = text.slice(Math.max(0, match.index - 45), match.index);
    return !/(?:\bno\s+(?:need|longer|booking|login|account|search|gallery|contact form)|\bwithout\s+(?:booking|login|accounts?|search|gallery)|\bdo not (?:add|include|need)|\bdon't (?:add|include|need))\b[^.!?]{0,35}$/i.test(before);
  });
}

function auditWebsiteQuality(value, tier, userBrief = "") {
  const html = String(value || ""), minimumViews = tier === "Complex" ? 5 : tier === "Business" ? 3 : 0, issues = [];
  if (!isCompleteHtml(html)) return { ok:false, issues:["The output is not a complete HTML document."], pageViews:0 };
  const structuralHtml = html.replace(/<!--[\s\S]*?-->/g," ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi," ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi," ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi," ");
  const bodyMatch = structuralHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i), bodyHtml = bodyMatch ? bodyMatch[1] : "";
  const navBlocks = bodyHtml.match(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/gi) || [];
  const pageBlocks = [...bodyHtml.matchAll(/<section\b(?=[^>]*\bdata-page\s*=\s*["']([^"']+)["'])[^>]*>/gi)];
  const slugs = pageBlocks.map(m=>m[1].trim().toLowerCase()).filter(Boolean), uniqueSlugs = [...new Set(slugs)];
  const destinations = new Set();
  for (const nav of navBlocks) for (const link of nav.matchAll(/<a\b[^>]*href\s*=\s*["']#([^"'?]+)["'][^>]*>/gi)) destinations.add(link[1].trim().toLowerCase());
  const matchedPages = uniqueSlugs.filter(slug=>destinations.has(slug)), pageViews = matchedPages.length;
  if (tier !== "Starter" && !navBlocks.length) issues.push("The website is missing a real primary navigation element in the rendered body.");
  if (tier !== "Starter" && pageBlocks.length !== uniqueSlugs.length) issues.push("Page slugs are duplicated. Every page view must have its own unique data-page slug.");
  if (pageViews < minimumViews) issues.push(tier+" requires at least "+minimumViews+" real page views. Only "+pageViews+" unique page sections are linked from primary navigation. Comments, scripts, templates and ordinary scrolling sections do not count.");
  if (tier !== "Starter") {
    const routerScript = /<script\b[^>]*>[\s\S]*?querySelectorAll\s*\(\s*["'][^"']*data-page/i.test(html);
    const hashHandling = /<script\b[^>]*>[\s\S]*?(?:hashchange|location\.hash|popstate)/i.test(html);
    if (!routerScript || !hashHandling) issues.push("The multi-page site is missing a real client-side router for direct hash loading and browser back/forward navigation.");
    const pageTexts = [];
    for (let i=0;i<pageBlocks.length;i++) {
      const m=pageBlocks[i], slug=m[1].trim().toLowerCase();
      if (!matchedPages.includes(slug)) continue;
      const from=m.index+m[0].length, next=pageBlocks[i+1];
      const segment=bodyHtml.slice(from,next?next.index:bodyHtml.length)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi," ").replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi," ")
        .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi," ").replace(/<!--[\s\S]*?-->/g," ")
        .replace(/<[^>]+>/g," ").replace(/&nbsp;|&#160;/gi," ").replace(/&amp;/gi,"&")
        .replace(/&lt;/gi,"<").replace(/&gt;/gi,">").replace(/&quot;|&#39;|&apos;/gi," ").replace(/\s+/g," ").trim();
      const words=segment.split(/\s+/).filter(Boolean);
      pageTexts.push({slug,text:segment.toLowerCase()});
      if(segment.length<350||words.length<45) issues.push("The '"+slug+"' page has only "+words.length+" meaningful words ("+segment.length+" characters). Every page needs substantial, distinct customer-specific content.");
    }
    for(let i=0;i<pageTexts.length;i++) for(let j=i+1;j<pageTexts.length;j++) {
      const a=new Set(pageTexts[i].text.split(/[^a-z0-9]+/).filter(w=>w.length>3)), b=new Set(pageTexts[j].text.split(/[^a-z0-9]+/).filter(w=>w.length>3));
      if(!a.size||!b.size) continue; let overlap=0; for(const w of a) if(b.has(w)) overlap++;
      if(overlap/Math.max(1,Math.min(a.size,b.size))>0.82) issues.push("The '"+pageTexts[i].slug+"' and '"+pageTexts[j].slug+"' pages contain substantially duplicated copy.");
    }
  }
  if(tier==="Complex"&&html.length<18000) issues.push("The Complex website is too short ("+html.length+" characters). Build a substantial professional multi-page experience; target at least 18,000 characters.");
  const missingFeatures=detectRequestedWebsiteFeatures(userBrief).filter(f=>!f.check.test(structuralHtml));
  for(const f of missingFeatures) issues.push("The customer explicitly requested "+f.name+", but the rendered website does not include the required interface or controls.");
  return {ok:issues.length===0,issues,pageViews,missingFeatures:missingFeatures.map(f=>f.name)};
}
function isCompleteHtml(value) {
  if (typeof value !== "string" || value.startsWith("⏳")) return false;
  const html = value.trim();
  return /^<!doctype\s+html/i.test(html) &&
    /<html[\s>]/i.test(html) &&
    /<body[\s>]/i.test(html) &&
    /<\/body\s*>/i.test(html) &&
    /<\/html\s*>/i.test(html);
}

async function callGemini(url, prompt, options = {}) {
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 3);
  let requestPrompt = prompt;
  let lastReason = "unknown";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: requestPrompt }] }],
          generationConfig: { maxOutputTokens: 65536, thinkingConfig: { thinkingLevel: "LOW" } },
          safetySettings: [
            { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
          ]
        })
      });
      let data;
      try { data = await response.json(); } catch (_) { data = {}; }
      if (response.ok && data.candidates?.[0]?.content) {
        const candidate = data.candidates[0];
        let code = (candidate.content.parts || []).map(part => part.text || "").join("").trim();
        code = code.replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/i, "").trim();
        if (isCompleteHtml(code)) return code;
        lastReason = candidate.finishReason || data.promptFeedback?.blockReason || "incomplete response";
        console.error("Gemini returned incomplete HTML:", JSON.stringify({
          finishReason: lastReason, outputChars: code.length, promptChars: requestPrompt.length,
          attempt: attempt + 1, maxAttempts, blockReason: data.promptFeedback?.blockReason || null
        }));
        if (attempt < maxAttempts - 1) {
          if (options.compactOnRetry) {
            requestPrompt = prompt + "\n\nRETRY REQUIREMENT: Your previous output was incomplete. Return the ENTIRE valid HTML document again, but make HTML, CSS, and JavaScript compact/minified to fit. Remove unnecessary whitespace and comments. Do not omit required content or functionality. Ensure </body> and </html> are present.";
          }
          await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
          continue;
        }
      } else {
        lastReason = data.error?.message || data.promptFeedback?.blockReason || `HTTP ${response.status}`;
        console.error("Gemini API error:", JSON.stringify({
          status: response.status, reason: lastReason, promptChars: requestPrompt.length,
          attempt: attempt + 1, maxAttempts
        }));
        if (response.status === 429 && /free[_ -]?tier[_ -]?requests|requests per day|daily.*quota|quota exceeded/i.test(lastReason)) {
          const retryMatch = lastReason.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
          const retryAfterSeconds = retryMatch
            ? Math.ceil((Number(retryMatch[1] || 0) * 3600) + (Number(retryMatch[2] || 0) * 60) + Number(retryMatch[3] || 0))
            : 3600;
          const quotaError = new Error("Gemini daily free-tier quota exhausted");
          quotaError.code = "GEMINI_DAILY_QUOTA";
          quotaError.retryAfterSeconds = Math.max(60, retryAfterSeconds);
          throw quotaError;
        }
        if (attempt < maxAttempts - 1 && [429, 500, 502, 503, 504].includes(response.status)) {
          await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
          continue;
        }
      }
      break;
    } catch (err) {
      if (err?.code === "GEMINI_DAILY_QUOTA") throw err;
      lastReason = err?.message || "request failed";
      console.error("Gemini request failed:", JSON.stringify({ reason: lastReason, attempt: attempt + 1, maxAttempts }));
      if (attempt < maxAttempts - 1) {
        await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
        continue;
      }
    }
  }
  console.error("Gemini generation exhausted retries:", lastReason);
  const unavailable = new Error("Gemini provider unavailable: " + String(lastReason).slice(0, 300));
  unavailable.code = "PROVIDER_UNAVAILABLE";
  unavailable.retryAfterSeconds = 300;
  throw unavailable;
}

function buildGroqFallbackPrompt(originalPrompt) {
  const source = String(originalPrompt || "");
  const briefMarker = "CUSTOMER WEBSITE BRIEF:";
  const repairMarker = "CUSTOMER'S ORIGINAL BRIEF:";
  const isRepair = source.includes(repairMarker);
  let brief = "";
  if (isRepair) {
    const start = source.indexOf(repairMarker) + repairMarker.length;
    const end = source.indexOf("\n\nPURCHASED PLAN:", start);
    brief = source.slice(start, end > start ? end : start + 7000).trim();
  } else if (source.includes(briefMarker)) {
    brief = source.slice(source.indexOf(briefMarker) + briefMarker.length).trim();
  } else {
    brief = source.slice(-7000);
  }
  const planMatch = source.match(/PURCHASED PLAN:\s*([^\n]+)/i);
  const plan = planMatch ? planMatch[1].trim() : (source.match(/(?:STARTER|BUSINESS|COMPLEX)\s*[—-]\s*₦[\d,]+/i)?.[0] || "Use the scope stated in the customer's brief.");
  const failureStart = source.indexOf("QUALITY FAILURES THAT MUST BE FIXED:");
  let failures = "";
  if (failureStart >= 0) {
    const end = source.indexOf("\n\nCURRENT WEBSITE HTML TO REPAIR:", failureStart);
    failures = source.slice(failureStart + "QUALITY FAILURES THAT MUST BE FIXED:".length, end > failureStart ? end : failureStart + 1800).trim();
  }
  brief = brief.slice(0, 6500);
  const repairText = isRepair ? "\n\nREPAIR THESE QUALITY FAILURES:\n" + failures + "\nRebuild cleanly from the original brief if needed; do not return the failed short output." : "";
  return "You are WebPanda, a senior web designer and front-end engineer. Build a complete, polished, responsive website from the customer's exact brief. Return ONLY a complete self-contained HTML5 document with embedded CSS and vanilla JS, starting <!DOCTYPE html> and ending </html>.\n\n" +
    "PLAN: " + plan + repairText + "\n\nMANDATORY:\n" +
    "- Follow the customer's business, audience, requested pages, content, style and features; do not use a generic template.\n" +
    "- Business/Complex must be a real single-file multi-page app: each page is a dedicated <section data-page=\"slug\" id=\"slug\"> with its own substantial content, linked from primary <nav> using href=\"#slug\". Only one page is visible at once. Implement JS routing for clicks, direct hash loading, hashchange and browser back/forward. Do not use a long scrolling landing page as a substitute.\n" +
    "- Starter: one polished static page. Business: at least 3 page views. Complex: at least 5 page views and target 18,000+ complete HTML/CSS/JS characters. Aim for 350+ meaningful visible text characters on each page.\n" +
    "- Implement requested controls and front-end interactions. Make navigation, menus, forms, search, filters, booking and cart interfaces work where requested.\n" +
    "- Responsive mobile-first layout, accessible labels/focus states, viewport meta tag, no horizontal overflow.\n" +
    "- Do not invent business facts or pretend remote payments, authentication, messages or database actions succeeded without a real integration.\n" +
    "- No markdown, explanation, fake functionality or code fences. Do not truncate the document.\n\n" +
    "CUSTOMER'S COMPLETE BRIEF AND ASSET NOTES:\n" + brief;
}

async function callCloudflareWorkersAI(prompt, env) {
  if (!env.AI || typeof env.AI.run !== "function") {
    const error = new Error("Cloudflare Workers AI binding is not configured.");
    error.code = "CLOUDFLARE_AI_NOT_CONFIGURED";
    throw error;
  }
  const compactPrompt = buildGroqFallbackPrompt(prompt);
  console.log("Prepared Cloudflare Workers AI fallback prompt.", {
    originalPromptChars: String(prompt).length,
    compactPromptChars: compactPrompt.length,
    model: "@cf/google/gemma-4-26b-a4b-it"
  });
  const result = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", {
    messages: [{ role: "user", content: compactPrompt }],
    max_completion_tokens: 6000,
    temperature: 0.2,
    chat_template_kwargs: { enable_thinking: false }
  }, { rejectIfBusy: true });
  let html = "";
  if (typeof result === "string") html = result;
  else if (typeof result?.response === "string") html = result.response;
  else if (typeof result?.choices?.[0]?.message?.content === "string") html = result.choices[0].message.content;
  else if (typeof result?.output_text === "string") html = result.output_text;
  html = String(html || "").trim()
    .replace(/^\`\`\`(?:html)?\s*/i, "")
    .replace(/\s*\`\`\`$/, "")
    .trim();
  if (!isCompleteHtml(html)) {
    const error = new Error("Cloudflare Workers AI returned incomplete website HTML.");
    error.code = "CLOUDFLARE_AI_INCOMPLETE_HTML";
    throw error;
  }
  console.log("Cloudflare Workers AI fallback completed successfully.", { outputChars: html.length });
  return html;
}

async function callWithFallback(geminiUrl, prompt, env, options = {}) {
  try {
    return await callGemini(geminiUrl, prompt, options);
  } catch (geminiError) {
    const retryable = geminiError?.code === "GEMINI_DAILY_QUOTA" || geminiError?.code === "PROVIDER_UNAVAILABLE";
    if (!retryable) throw geminiError;
    let groqError = null;

    if (env.GROQ_API_KEY) {
      console.warn("Gemini unavailable; attempting Groq fallback.", { reason: geminiError.code });
      try {
        const groqPrompt = buildGroqFallbackPrompt(prompt);
        console.log("Prepared compact Groq fallback prompt.", { originalPromptChars: String(prompt).length, compactPromptChars: groqPrompt.length });
        const html = await callGroq(groqPrompt, env.GROQ_API_KEY);
        if (!isCompleteHtml(html)) throw new Error("Groq returned incomplete HTML");
        console.log("Groq fallback completed successfully.");
        return html;
      } catch (err) {
        groqError = err;
        console.warn("Groq fallback unavailable; checking Cloudflare Workers AI.", { reason: err?.code || err?.message || "unknown Groq error" });
      }
    } else {
      console.warn("Gemini unavailable and GROQ_API_KEY is not configured; trying Cloudflare Workers AI.", { reason: geminiError.code });
    }

    if (env.AI && typeof env.AI.run === "function") {
      try {
        return await callCloudflareWorkersAI(prompt, env);
      } catch (cloudflareError) {
        console.error("Cloudflare Workers AI fallback failed:", cloudflareError?.message || String(cloudflareError));
        const reasons = [
          "Gemini: " + String(geminiError?.message || geminiError).slice(0, 180),
          groqError ? "Groq: " + String(groqError?.message || groqError).slice(0, 180) : "",
          "Cloudflare AI: " + String(cloudflareError?.message || cloudflareError).slice(0, 180)
        ].filter(Boolean).join(" | ");
        const unavailable = new Error("All configured website AI providers are temporarily unavailable. " + reasons);
        unavailable.code = "PROVIDER_UNAVAILABLE";
        unavailable.retryAfterSeconds = Math.max(60, Number(cloudflareError?.retryAfterSeconds || 0), Number(groqError?.retryAfterSeconds || 0), Number(geminiError?.retryAfterSeconds || 0));
        throw unavailable;
      }
    }

    if (groqError?.code === "GROQ_RATE_LIMIT") {
      const rateError = new Error("Groq is rate limited and Cloudflare Workers AI is not configured. Retry in about " + Number(groqError.retryAfterSeconds || 30) + " seconds.");
      rateError.code = "GROQ_RATE_LIMIT";
      rateError.retryAfterSeconds = Math.max(15, Number(groqError.retryAfterSeconds || 30));
      throw rateError;
    }
    if (groqError) {
      const unavailable = new Error("Gemini and Groq are temporarily unavailable. Groq reason: " + String(groqError?.message || groqError).slice(0, 300));
      unavailable.code = "PROVIDER_UNAVAILABLE";
      unavailable.retryAfterSeconds = Math.max(300, Number(groqError?.retryAfterSeconds || 0), Number(geminiError?.retryAfterSeconds || 0));
      throw unavailable;
    }
    throw geminiError;
  }
}

async function callGroq(prompt, apiKey) {
  // Keep the combined prompt + completion inside Groq's 8,000 TPM allowance,
  // while giving full website documents more room than the old 4,096-token cap.
  let requestPrompt = String(prompt);
  let lastFailure = "Groq returned incomplete HTML";
  for (let attempt = 0; attempt < 2; attempt++) {
    const estimatedInputTokens = Math.ceil(requestPrompt.length / 4);
    const maxCompletionTokens = Math.min(6400, 7600 - estimatedInputTokens);
    if (maxCompletionTokens < 1024) {
      const error = new Error("Groq fallback prompt is too large for the current 8,000 TPM limit (" + estimatedInputTokens + " estimated input tokens).");
      error.code = "GROQ_PROMPT_TOO_LARGE";
      throw error;
    }
    console.log("Groq fallback request budget:", JSON.stringify({
      attempt: attempt + 1, estimatedInputTokens, maxCompletionTokens,
      estimatedTotalTokens: estimatedInputTokens + maxCompletionTokens
    }));
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        messages: [{ role: "user", content: requestPrompt }],
        max_completion_tokens: maxCompletionTokens,
        temperature: 0.2
      }),
      signal: AbortSignal.timeout(120000)
    });
    let data;
    try { data = await response.json(); } catch (_) { data = {}; }
    if (!response.ok) {
      const reason = String(data.error?.message || "HTTP " + response.status);
      console.error("Groq API error:", JSON.stringify({ status: response.status, reason: reason.slice(0, 300), attempt: attempt + 1 }));
      if (response.status === 429 || /rate limit reached|tokens per minute|\\bTPM\\b/i.test(reason)) {
        const retryMatch = reason.match(/try again in\\s+([\\d.]+)s/i);
        const retryHeader = Number(response.headers.get("retry-after") || 0);
        const error = new Error("Groq rate limit reached: " + reason.slice(0, 260));
        error.code = "GROQ_RATE_LIMIT";
        error.retryAfterSeconds = Math.max(15, Math.ceil(retryHeader || (retryMatch ? Number(retryMatch[1]) : 30)));
        throw error;
      }
      const error = new Error("Groq API error: " + reason.slice(0, 300));
      error.code = "GROQ_API_ERROR";
      throw error;
    }
    const choice = data.choices?.[0] || {};
    const finishReason = choice.finish_reason || null;
    let html = String(choice.message?.content || "").trim();
    html = html.replace(/^\`\`\`(?:html)?\s*/i, "").replace(/\s*\`\`\`$/, "").trim();
    if (isCompleteHtml(html)) return html;
    lastFailure = "Groq returned incomplete HTML" + (finishReason ? " (finish_reason=" + finishReason + ")" : "");
    console.error("Groq returned incomplete website HTML:", JSON.stringify({
      attempt: attempt + 1, finishReason, outputChars: html.length,
      maxCompletionTokens, responsePreview: html.slice(0, 180),
      responseTail: html.slice(-350)
    }));
    if (attempt === 0) {
      requestPrompt = requestPrompt +
        "\n\nFINAL OUTPUT RETRY: Your previous response did not contain a complete HTML document. Return the entire website again as compact, minified HTML. Keep every requested page, navigation item, and essential interaction, but remove comments, decorative repetition, and unnecessary whitespace. Do not explain anything. Start with <!DOCTYPE html> and finish with </html>.";
    }
  }
  const error = new Error(lastFailure);
  error.code = "GROQ_INCOMPLETE_HTML";
  throw error;
}