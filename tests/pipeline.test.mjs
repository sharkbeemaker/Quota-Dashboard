import test from "node:test";
import assert from "node:assert/strict";
import { decryptJsonPayload, encryptJsonPayload } from "../scripts/lib/crypto.mjs";
import { sanitizeText } from "../scripts/lib/schema.mjs";
import {
  dispatchNotifications,
  evaluateNotificationEvents,
  formatQqNotificationMessage,
  sanitizeForQmsg,
} from "../scripts/notify.mjs";
import { decryptEnvelopeWeb } from "../web/crypto-web.js";

test("Encryption: Node AES-256-GCM payload decrypts identically in Node and browser WebCrypto", async () => {
  const payload = {
    schemaVersion: 1,
    providers: [{ id: "codex", remaining: 68.5 }],
    zh: "剩余额度与刷新距离",
  };
  const passphrase = "super-secret-quota-passphrase-2026";
  const envelope = encryptJsonPayload(payload, passphrase);

  assert.equal(envelope.encrypted, true);
  assert.equal(envelope.alg, "AES-256-GCM");

  // 1. Node decryption
  const nodeOut = decryptJsonPayload(envelope, passphrase);
  assert.deepEqual(nodeOut, payload);

  // 2. Browser WebCrypto decryption (simulate window.crypto = globalThis.crypto)
  globalThis.window = { crypto: globalThis.crypto };
  try {
    const webOut = await decryptEnvelopeWeb(envelope, passphrase);
    assert.deepEqual(webOut, payload);
  } finally {
    delete globalThis.window;
  }

  // Wrong passphrase must fail
  assert.throws(() => decryptJsonPayload(envelope, "wrong-passphrase"));
});

test("Sanitizer: redacts emails, Bearer tokens, cookies, and Google API keys", () => {
  const dirty =
    "Auth error for user@example.com with Bearer eyJhbGciOi.payload.sig and __Secure-1PSID=abcd1234; key AIzaSyB1234567890abcdefghijk";
  const clean = sanitizeText(dirty);
  assert.ok(!clean.includes("user@example.com"));
  assert.ok(!clean.includes("eyJhbGciOi"));
  assert.ok(!clean.includes("abcd1234"));
  assert.ok(!clean.includes("AIzaSyB"));
});

test("QQ Notifier: triggers low-quota, reset-imminent, and refreshed events once per cycle without spam", () => {
  const now = new Date("2026-12-27T13:00:00Z");
  const prevSnapshot = {
    generatedAt: "2026-12-27T12:45:00Z",
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        status: "ok",
        windows: [
          { id: "codex-primary", label: "5 小时窗口", remainingPercent: 25, resetsAt: "2026-12-27T13:20:00Z" },
        ],
      },
      {
        id: "gemini-web",
        name: "Gemini App 网页端",
        status: "ok",
        windows: [
          { id: "gemini-web-5h", label: "5 小时窗口", remainingPercent: 30, resetsAt: "2026-12-27T12:55:00Z" },
        ],
      },
    ],
  };

  const currentSnapshot = {
    generatedAt: now.toISOString(),
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        status: "ok",
        windows: [
          // 14% remaining (low!) AND resets in 20 min (reset_imminent!)
          { id: "codex-primary", label: "5 小时窗口", remainingPercent: 14, resetsAt: "2026-12-27T13:20:00Z" },
        ],
      },
      {
        id: "gemini-web",
        name: "Gemini App 网页端",
        status: "ok",
        windows: [
          // Jumped from 30% -> 100% (quota_refreshed!)
          { id: "gemini-web-5h", label: "5 小时窗口", remainingPercent: 100, resetsAt: "2026-12-27T18:00:00Z" },
        ],
      },
    ],
  };

  const first = evaluateNotificationEvents({
    snapshot: currentSnapshot,
    previousSnapshot: prevSnapshot,
    state: {},
    now,
  });

  const types = first.events.map((e) => e.type).sort();
  assert.deepEqual(types, ["low_quota", "quota_refreshed", "reset_imminent"]);

  // Second run 5 minutes later in same reset cycle must NOT repeat any alert
  const second = evaluateNotificationEvents({
    snapshot: currentSnapshot,
    previousSnapshot: currentSnapshot,
    state: first.nextState,
    now: new Date("2026-12-27T13:05:00Z"),
  });
  assert.equal(second.events.length, 0);
});

test("QQ Notifier: formats OneBot with link and strips URLs for Qmsg anti-spam", async () => {
  const snapshot = {
    generatedAt: "2026-12-27T13:00:00Z",
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        plan: "Plus",
        status: "ok",
        windows: [
          { id: "codex-primary", label: "5 小时窗口", remainingPercent: 48, resetsAt: "2026-12-27T15:30:00Z" },
        ],
      },
    ],
  };

  const events = [{ type: "test", title: "手动测试推送", detail: "测试 QQ 通道" }];
  const onebotText = formatQqNotificationMessage({
    snapshot,
    events,
    dashboardUrl: "https://sharkbeemaker.github.io/Quota-Dashboard/",
    now: new Date("2026-12-27T13:00:00Z"),
    forQmsg: false,
  });
  assert.ok(!onebotText.includes("┏━━"));
  assert.ok(!onebotText.includes("📌"));
  assert.ok(!onebotText.includes("┗━━"));
  assert.ok(onebotText.includes("🌐 网页查看：https://sharkbeemaker.github.io/Quota-Dashboard/"));
  assert.ok(onebotText.includes("█████░░░░░ 48%"));

  const qmsgText = formatQqNotificationMessage({
    snapshot,
    events,
    dashboardUrl: "https://sharkbeemaker.github.io/Quota-Dashboard/",
    now: new Date("2026-12-27T13:00:00Z"),
    forQmsg: true,
  });
  assert.ok(!qmsgText.includes("https://"));
  assert.ok(qmsgText.includes("sharkbeemaker . github . io/Quota-Dashboard/"));
  assert.ok(qmsgText.includes("█████░░░░░ 48%"));

  const qmsgRawUrlText = formatQqNotificationMessage({
    snapshot,
    events,
    dashboardUrl: "https://sharkbeemaker.github.io/Quota-Dashboard/",
    now: new Date("2026-12-27T13:00:00Z"),
    forQmsg: true,
    allowUrlForQmsg: true,
  });
  assert.ok(qmsgRawUrlText.includes("🌐 网页查看：https://sharkbeemaker.github.io/Quota-Dashboard/"));
  assert.equal(sanitizeForQmsg("visit https://example.com at 1.2.3.4:8080"), "visit [面板链接已省略] at [地址已省略]");

  // Daily 17:00 Asia/Shanghai digest fires once at 17:00 and stays quiet on 15-min polls when NOTIFY_THRESHOLD_ALERTS=false
  const envDaily17 = {
    NOTIFY_THRESHOLD_ALERTS: "false",
    NOTIFY_DIGEST_HOURS: "17",
    NOTIFY_TIMEZONE: "Asia/Shanghai",
  };
  // 2026-12-27T08:45:00Z = 16:45 CST -> quiet
  const at1645 = evaluateNotificationEvents({
    snapshot,
    state: {},
    env: envDaily17,
    now: new Date("2026-12-27T08:45:00Z"),
  });
  assert.equal(at1645.events.length, 0);

  // 2026-12-27T09:00:00Z = 17:00 CST -> fires daily digest
  const at1700 = evaluateNotificationEvents({
    snapshot,
    state: at1645.nextState,
    env: envDaily17,
    now: new Date("2026-12-27T09:00:00Z"),
  });
  assert.equal(at1700.events.length, 1);
  assert.equal(at1700.events[0].type, "digest");

  // 2026-12-27T09:15:00Z = 17:15 CST -> deduped, does not fire again
  const at1715 = evaluateNotificationEvents({
    snapshot,
    state: at1700.nextState,
    env: envDaily17,
    now: new Date("2026-12-27T09:15:00Z"),
  });
  assert.equal(at1715.events.length, 0);

  // Verify HTTP dispatch to both OneBot and Qmsg
  const sentRequests = [];
  const mockFetch = async (url, opts) => {
    sentRequests.push({ url, body: opts.body, auth: opts.headers?.Authorization });
    if (url.includes("send_private_msg")) {
      return new Response(JSON.stringify({ status: "ok", retcode: 0 }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, reason: "ok" }), { status: 200 });
  };

  const res = await dispatchNotifications({
    snapshot,
    mode: "test",
    env: {
      QQ_ONEBOT_URL: "https://bot.internal:3000",
      QQ_ONEBOT_TOKEN: "secret_tok",
      QQ_ONEBOT_USER_ID: "12345678",
      QQ_QMSG_KEY: "qmsg_fake_key",
      DASHBOARD_PUBLIC_URL: "https://sharkbeemaker.github.io/Quota-Dashboard/",
    },
    fetchImpl: mockFetch,
  });

  assert.equal(res.sent, true);
  assert.equal(res.deliveryResults.length, 2);
  assert.ok(res.deliveryResults.every((r) => r.ok));
  assert.equal(sentRequests[0].auth, "Bearer secret_tok");
  assert.ok(sentRequests[1].url.includes("/send/qmsg_fake_key"));
});

test("Local Antigravity sync: skips unchanged snapshots and dispatches on change or 6h heartbeat", async () => {
  const { shouldDispatchSnapshot } = await import("../scripts/local/sync-antigravity.mjs");
  const snapA = { status: "SUCCESS", command: { name: "usage", data: { groups: [{ remaining: 0.8 }] } } };
  const snapB = { status: "SUCCESS", command: { name: "usage", data: { groups: [{ remaining: 0.65 }] } } };

  const first = shouldDispatchSnapshot(snapA, null, { nowMs: 1_000_000 });
  assert.equal(first.dispatch, true);
  assert.equal(first.reason, "initial");

  const cache = { hash: first.hash, sentAtMs: 1_000_000 };
  const sameSoon = shouldDispatchSnapshot(snapA, cache, { nowMs: 1_000_000 + 15 * 60000 });
  assert.equal(sameSoon.dispatch, false);
  assert.equal(sameSoon.reason, "unchanged");

  const changed = shouldDispatchSnapshot(snapB, cache, { nowMs: 1_000_000 + 15 * 60000 });
  assert.equal(changed.dispatch, true);
  assert.equal(changed.reason, "changed");

  const heartbeat = shouldDispatchSnapshot(snapA, cache, { nowMs: 1_000_000 + 6 * 3600000 });
  assert.equal(heartbeat.dispatch, true);
  assert.equal(heartbeat.reason, "heartbeat");
});

test("Local Antigravity sync: Windows invocation uses cmd.exe /d /c to avoid spawn EINVAL and parses BOM stdout", async () => {
  const { buildAgyInvocation, parseAgyStdout } = await import("../scripts/local/sync-antigravity.mjs");

  const winDefault = buildAgyInvocation("", "win32", "C:\\Windows\\System32\\cmd.exe");
  assert.equal(winDefault.file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(winDefault.args, ["/d", "/c", "agy", "usage", "--json"]);

  const winExe = buildAgyInvocation("C:\\Program Files\\Antigravity\\agy.exe", "win32");
  assert.equal(winExe.file, "C:\\Program Files\\Antigravity\\agy.exe");
  assert.deepEqual(winExe.args, ["usage", "--json"]);

  const linuxDefault = buildAgyInvocation("", "linux");
  assert.equal(linuxDefault.file, "agy");
  assert.deepEqual(linuxDefault.args, ["usage", "--json"]);

  const parsed = parseAgyStdout("\uFEFFWarning: check update\n{\"status\":\"SUCCESS\",\"groups\":[]}\n");
  assert.equal(parsed.status, "SUCCESS");

  const { resolveAgyBinary } = await import("../scripts/local/sync-antigravity.mjs");
  const expectedPath = "C:\\Users\\demo\\AppData\\Local/agy/bin/agy.exe".replace(/\//g, process.platform === "win32" ? "\\" : "/");
  const found = resolveAgyBinary("", {
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local", PATH: "" },
    homedir: "C:\\Users\\demo",
    existsSync: (p) => p === expectedPath,
  });
  assert.equal(found, expectedPath);
});

test("QQ Auto-Reply Bot: matches '查'/'查询' keywords, enforces allowlist, and replies with quota card + URL", async () => {
  const { matchQuotaCommand, handleOneBotEvent } = await import("../scripts/qq-bot/server.mjs");

  assert.deepEqual(
    matchQuotaCommand({ post_type: "message", message_type: "private", user_id: 10001, raw_message: "查" }, { allowUsers: ["10001"] }),
    { matched: true, action: "query" },
  );
  assert.deepEqual(
    matchQuotaCommand({ post_type: "message", message_type: "private", user_id: 10001, raw_message: "帮我查询额度" }, { allowUsers: ["10001"] }),
    { matched: true, action: "query" },
  );
  assert.deepEqual(
    matchQuotaCommand({ post_type: "message", message_type: "private", user_id: 99999, raw_message: "查" }, { allowUsers: ["10001"] }),
    { matched: false },
  );
  assert.deepEqual(
    matchQuotaCommand({ post_type: "message", message_type: "private", user_id: 10001, raw_message: "刷新" }, { allowUsers: ["10001"] }),
    { matched: true, action: "refresh" },
  );

  const mockSnapshot = {
    generatedAt: "2026-12-27T14:00:00Z",
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        plan: "Plus",
        status: "ok",
        windows: [{ id: "codex-primary", label: "5 小时窗口", remainingPercent: 80, resetsAt: "2026-12-27T18:00:00Z" }],
      },
    ],
  };

  let sentReply = null;
  const fakePngBytes = Buffer.from("89504e470d0a1a0a", "hex");
  const mockFetch = async (url, opts) => {
    if (url.includes("/data/meta.json")) {
      return new Response(JSON.stringify({ encrypted: false, hasCardImage: true }), { status: 200 });
    }
    if (url.includes("/data/quota.json")) {
      return new Response(JSON.stringify(mockSnapshot), { status: 200 });
    }
    if (url.includes("/data/status-card.png")) {
      return new Response(fakePngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
    }
    if (url.includes("/send_private_msg")) {
      sentReply = JSON.parse(opts.body);
      return new Response(JSON.stringify({ status: "ok", retcode: 0 }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const out = await handleOneBotEvent(
    { post_type: "message", message_type: "private", user_id: 10001, raw_message: "查询" },
    {
      config: {
        allowUsers: ["10001"],
        allowGroups: [],
        keywords: [],
        onebotUrl: "http://127.0.0.1:3000",
        onebotToken: "",
        dashboardUrl: "https://sharkbeemaker.github.io/Quota-Dashboard/",
        passphrase: "",
        timeZone: "Asia/Shanghai",
        preferImage: true,
      },
      fetchImpl: mockFetch,
      now: new Date("2026-12-27T14:00:00Z"),
      renderLocal: false,
    },
  );

  assert.equal(out.handled, true);
  assert.equal(sentReply.user_id, 10001);
  assert.ok(Array.isArray(sentReply.message));
  assert.equal(sentReply.message[0].type, "image");
  assert.equal(sentReply.message[0].data.file, `base64://${fakePngBytes.toString("base64")}`);
  assert.equal(sentReply.message[1].type, "text");
  assert.ok(sentReply.message[1].data.text.includes("https://sharkbeemaker.github.io/Quota-Dashboard/"));

  // Verify Retina HTML card template renders cleanly
  const { buildQuotaCardHtml } = await import("../scripts/render-card.mjs");
  const card = buildQuotaCardHtml(mockSnapshot, { now: new Date("2026-12-27T14:00:00Z") });
  assert.equal(card.width, 560);
  assert.ok(card.height >= 260);
  assert.ok(card.html.includes("OpenAI Codex"));
  assert.ok(card.html.includes("80%"));
});





