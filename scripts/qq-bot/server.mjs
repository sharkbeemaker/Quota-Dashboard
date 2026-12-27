#!/usr/bin/env node
/**
 * Zero-dependency NapCatQQ / OneBot v11 Image Card & Keyword Auto-Reply Server.
 *
 * Features:
 *   1. Replies to QQ messages containing "查", "查询", "额度", "余额", "quota" with a
 *      2x Retina PNG telemetry card image + clickable GitHub Pages link.
 *   2. Replies to "刷新" by triggering GitHub Actions cloud collection, waiting for the
 *      fresh snapshot, and automatically sending back the updated PNG card image + link.
 *   3. Built-in daily 17:00 (Asia/Shanghai) push timer over local OneBot HTTP API
 *      (http://127.0.0.1:3000) — works on a home Windows/Mac PC with NO public IP needed!
 *   4. Reads saved config from ~/.quota-pulse/bot-config.json (created by setup-bot.mjs)
 *      or environment variables.
 */

import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decryptJsonPayload } from "../lib/crypto.mjs";
import { getDateKeyInZone, getHourInZone } from "../lib/time.mjs";
import { buildOneBotMessagePayload, formatQqNotificationMessage } from "../notify.mjs";
import { renderQuotaCardPng } from "../render-card.mjs";

export const CONFIG_DIR = path.join(os.homedir(), ".quota-pulse");
export const BOT_CONFIG_FILE = path.join(CONFIG_DIR, "bot-config.json");
export const SYNC_CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const DAILY_STATE_FILE = path.join(CONFIG_DIR, "bot-daily-state.json");

const DEFAULT_KEYWORDS = ["查", "查询", "额度", "余额", "剩余", "quota"];
const DEFAULT_DASHBOARD_URL = "https://sharkbeemaker.github.io/Quota-Dashboard/";
const DEFAULT_REPO = "sharkbeemaker/Quota-Dashboard";

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseList(raw) {
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveRuntimeConfig(env = process.env) {
  const botCfg = readJsonSafe(BOT_CONFIG_FILE) || {};
  const syncCfg = readJsonSafe(SYNC_CONFIG_FILE) || {};

  const allowUsers = parseList(env.QQ_BOT_ALLOW_USERS ?? botCfg.allowUsers ?? botCfg.qq);
  const allowGroups = parseList(env.QQ_BOT_ALLOW_GROUPS ?? botCfg.allowGroups);
  const dailyHourRaw = env.QQ_BOT_DAILY_HOUR ?? botCfg.dailyHour ?? "17";
  const dailyHour = dailyHourRaw === "" || dailyHourRaw === "off" || dailyHourRaw === false ? null : Number(dailyHourRaw);

  return {
    port: Number(env.QQ_BOT_PORT || botCfg.port) || 8787,
    host: (env.QQ_BOT_HOST || botCfg.host || "0.0.0.0").trim(),
    onebotUrl: (env.QQ_ONEBOT_URL || botCfg.onebotUrl || "http://127.0.0.1:3000").trim(),
    onebotToken: (env.QQ_ONEBOT_TOKEN || botCfg.onebotToken || "").trim(),
    onebotSecret: (env.QQ_ONEBOT_SECRET || botCfg.onebotSecret || "").trim(),
    userId: String(env.QQ_ONEBOT_USER_ID || botCfg.qq || allowUsers[0] || "").trim(),
    groupId: String(env.QQ_ONEBOT_GROUP_ID || botCfg.groupId || "").trim(),
    allowUsers,
    allowGroups,
    keywords: parseList(env.QQ_BOT_KEYWORDS ?? botCfg.keywords),
    dashboardUrl: (env.DASHBOARD_PUBLIC_URL || botCfg.dashboardUrl || DEFAULT_DASHBOARD_URL).trim(),
    passphrase: (env.DASHBOARD_PASSPHRASE || botCfg.passphrase || "").trim(),
    timeZone: (env.NOTIFY_TIMEZONE || botCfg.timeZone || "Asia/Shanghai").trim(),
    ghPat: (env.QQ_BOT_GH_PAT || env.GH_PAT || botCfg.ghPat || syncCfg.pat || "").trim(),
    repo: (env.QUOTA_REPO || botCfg.repo || syncCfg.repo || DEFAULT_REPO).trim(),
    dailyHour: Number.isInteger(dailyHour) && dailyHour >= 0 && dailyHour <= 23 ? dailyHour : null,
    preferImage: String(env.QQ_BOT_IMAGE_MODE ?? botCfg.preferImage ?? "true").toLowerCase() !== "false",
  };
}

/**
 * Strip CQ codes (e.g. [CQ:at,qq=12345]) to inspect clean user text.
 */
export function extractPlainMessageText(event) {
  if (typeof event?.raw_message === "string") {
    return event.raw_message.replace(/\[CQ:[^\]]+\]/g, " ").trim();
  }
  if (Array.isArray(event?.message)) {
    return event.message
      .filter((seg) => seg?.type === "text" && typeof seg?.data?.text === "string")
      .map((seg) => seg.data.text)
      .join(" ")
      .trim();
  }
  if (typeof event?.message === "string") {
    return event.message.replace(/\[CQ:[^\]]+\]/g, " ").trim();
  }
  return "";
}

/**
 * Determine whether an incoming OneBot message event should trigger a quota reply.
 * Returns { matched: false } | { matched: true, action: "query" | "refresh" }.
 */
export function matchQuotaCommand(event, options = {}) {
  if (!event || event.post_type !== "message") {
    return { matched: false };
  }

  const allowUsers = options.allowUsers || [];
  const allowGroups = options.allowGroups || [];
  const keywords = (options.keywords && options.keywords.length > 0 ? options.keywords : DEFAULT_KEYWORDS).map((k) =>
    k.toLowerCase(),
  );

  const userId = String(event.user_id || "");
  const groupId = event.group_id != null ? String(event.group_id) : "";
  const isGroup = event.message_type === "group";

  if (allowUsers.length > 0 && !allowUsers.includes(userId)) {
    return { matched: false };
  }
  if (isGroup && allowGroups.length > 0 && !allowGroups.includes(groupId)) {
    return { matched: false };
  }

  const text = extractPlainMessageText(event);
  if (!text) return { matched: false };
  const lower = text.toLowerCase();

  // Cloud force-refresh command
  if (/^(?:\/)?(?:刷新|更新额度|刷新额度|refresh)$/.test(lower)) {
    return { matched: true, action: "refresh" };
  }

  // Group chat guard: require short direct command or explicit @bot to avoid accidental triggers
  if (isGroup) {
    const mentionedBot =
      typeof event.raw_message === "string" &&
      event.self_id != null &&
      event.raw_message.includes(`[CQ:at,qq=${event.self_id}]`);
    const isShortCommand = lower.length <= 12;
    if (!mentionedBot && !isShortCommand) {
      return { matched: false };
    }
  } else if (lower.length > 30) {
    return { matched: false };
  }

  for (const kw of keywords) {
    if (lower.includes(kw)) {
      return { matched: true, action: "query" };
    }
  }

  return { matched: false };
}

export function verifyOneBotSignature(rawBody, signatureHeader, secret) {
  if (!secret) return true;
  if (!signatureHeader || !signatureHeader.startsWith("sha1=")) return false;
  const expected = "sha1=" + crypto.createHmac("sha1", secret).update(rawBody).digest("hex");
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Fetches latest snapshot JSON AND Retina PNG card (base64) from GitHub Pages.
 * Automatically decrypts if encrypted, and falls back to local Edge/Chrome rendering if needed.
 */
export async function fetchLatestDashboardBundle({
  dashboardUrl = DEFAULT_DASHBOARD_URL,
  passphrase = "",
  timeZone = "Asia/Shanghai",
  preferImage = true,
  renderLocal = true,
  fetchImpl = fetch,
  now = new Date(),
} = {}) {
  const base = dashboardUrl.replace(/\/+$/, "");
  const t = Date.now();
  const metaRes = await fetchImpl(`${base}/data/meta.json?_t=${t}`, {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(15000),
  });
  if (!metaRes.ok) {
    throw new Error(`无法拉取面板 meta.json (HTTP ${metaRes.status})`);
  }
  const meta = await metaRes.json();

  let snapshot;
  let imageBase64 = null;

  if (meta.encrypted) {
    if (!passphrase) {
      throw new Error("面板已开启加密，请配置 DASHBOARD_PASSPHRASE");
    }
    const encRes = await fetchImpl(`${base}/data/quota.enc.json?_t=${t}`, {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15000),
    });
    if (!encRes.ok) throw new Error(`拉取加密快照失败 (HTTP ${encRes.status})`);
    snapshot = decryptJsonPayload(await encRes.json(), passphrase);

    if (preferImage && meta.hasCardImage) {
      try {
        const cardRes = await fetchImpl(`${base}/data/status-card.enc.json?_t=${t}`, {
          headers: { "Cache-Control": "no-cache" },
          signal: AbortSignal.timeout(15000),
        });
        if (cardRes.ok) {
          const decoded = decryptJsonPayload(await cardRes.json(), passphrase);
          if (decoded?.base64) imageBase64 = decoded.base64;
        }
      } catch {
        // Fallback to local render or text below
      }
    }
  } else {
    const plainRes = await fetchImpl(`${base}/data/quota.json?_t=${t}`, {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15000),
    });
    if (!plainRes.ok) throw new Error(`拉取额度快照失败 (HTTP ${plainRes.status})`);
    snapshot = await plainRes.json();

    if (preferImage && meta.hasCardImage) {
      try {
        const pngRes = await fetchImpl(`${base}/data/status-card.png?_t=${t}`, {
          headers: { "Cache-Control": "no-cache" },
          signal: AbortSignal.timeout(15000),
        });
        if (pngRes.ok) {
          const arrBuf = await pngRes.arrayBuffer();
          imageBase64 = Buffer.from(arrBuf).toString("base64");
        }
      } catch {
        // Fallback below
      }
    }
  }

  // Always render locally on-the-fly with fresh countdowns if cloud PNG is absent
  if (preferImage && !imageBase64 && renderLocal) {
    try {
      const buf = await renderQuotaCardPng(snapshot, { timeZone, now });
      if (buf) imageBase64 = buf.toString("base64");
    } catch {
      // Fall back to text card cleanly
    }
  }

  return { meta, snapshot, imageBase64 };
}

async function triggerCloudRefresh({ repo, pat, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/poll-quota.yml/dispatches`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${pat}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main", inputs: { notify_mode: "smart" } }),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status !== 204 && !res.ok) {
    throw new Error(`触发云端采集失败 (HTTP ${res.status})`);
  }
}

async function sendOneBotMessage({ onebotUrl, token, userId, groupId, message, fetchImpl = fetch }) {
  const base = onebotUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const isGroup = Boolean(groupId);
  const endpoint = isGroup ? `${base}/send_group_msg` : `${base}/send_private_msg`;
  const payload = isGroup
    ? { group_id: Number(groupId), message }
    : { user_id: Number(userId), message };

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`OneBot 发送失败 (HTTP ${res.status})`);
  }
}

async function waitAndPushRefreshedCard({ cfg, previousGeneratedAt, targetUserId, targetGroupId, fetchImpl = fetch }) {
  const base = cfg.dashboardUrl.replace(/\/+$/, "");
  const deadline = Date.now() + 80000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 6000));
    try {
      const res = await fetchImpl(`${base}/data/meta.json?_t=${Date.now()}`, {
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const meta = await res.json();
      if (meta?.generatedAt && meta.generatedAt !== previousGeneratedAt) {
        const bundle = await fetchLatestDashboardBundle({
          dashboardUrl: cfg.dashboardUrl,
          passphrase: cfg.passphrase,
          timeZone: cfg.timeZone,
          preferImage: cfg.preferImage,
          fetchImpl,
        });
        const textFallback = formatQqNotificationMessage({
          snapshot: bundle.snapshot,
          events: [{ type: "query", title: "即时刷新", detail: "" }],
          timeZone: cfg.timeZone,
          dashboardUrl: cfg.dashboardUrl,
          forQmsg: false,
        });
        const message = buildOneBotMessagePayload({
          textMessage: textFallback,
          imageBase64: bundle.imageBase64,
          dashboardUrl: cfg.dashboardUrl,
        });
        await sendOneBotMessage({
          onebotUrl: cfg.onebotUrl,
          token: cfg.onebotToken,
          userId: targetGroupId ? "" : targetUserId,
          groupId: targetGroupId,
          message,
          fetchImpl,
        });
        return;
      }
    } catch {
      // retry until deadline
    }
  }
}

export async function handleOneBotEvent(
  event,
  { env = process.env, config = null, fetchImpl = fetch, now = new Date(), renderLocal = true } = {},
) {
  const cfg = config || resolveRuntimeConfig(env);
  const match = matchQuotaCommand(event, {
    allowUsers: cfg.allowUsers,
    allowGroups: cfg.allowGroups,
    keywords: cfg.keywords,
  });
  if (!match.matched) return { handled: false };

  const targetGroupId = event.message_type === "group" && event.group_id != null ? String(event.group_id) : "";
  const targetUserId = String(event.user_id || "");

  let replyPayload;
  try {
    if (match.action === "refresh") {
      if (!cfg.ghPat) {
        replyPayload = "未配置 GitHub PAT（QQ_BOT_GH_PAT），无法触发云端立即采集。发送「查」可立刻查看最新卡片。";
      } else {
        let prevGen = null;
        try {
          const m = await fetchImpl(`${cfg.dashboardUrl.replace(/\/+$/, "")}/data/meta.json?_t=${Date.now()}`);
          if (m.ok) prevGen = (await m.json())?.generatedAt || null;
        } catch {
          // ignore
        }
        await triggerCloudRefresh({ repo: cfg.repo, pat: cfg.ghPat, fetchImpl });
        replyPayload = "⏳ 已触发云端实时采集，约 35 秒后自动为你发回最新卡片…";
        if (cfg.onebotUrl) {
          // Poll in background and push updated PNG card once GitHub Pages updates
          waitAndPushRefreshedCard({
            cfg,
            previousGeneratedAt: prevGen,
            targetUserId,
            targetGroupId,
            fetchImpl,
          }).catch((err) => console.error("[qq-bot] Refresh follow-up failed:", err.message));
        }
      }
    } else {
      const bundle = await fetchLatestDashboardBundle({
        dashboardUrl: cfg.dashboardUrl,
        passphrase: cfg.passphrase,
        timeZone: cfg.timeZone,
        preferImage: cfg.preferImage,
        renderLocal,
        fetchImpl,
        now,
      });
      const textFallback = formatQqNotificationMessage({
        snapshot: bundle.snapshot,
        events: [{ type: "query", title: "关键词查询", detail: "" }],
        timeZone: cfg.timeZone,
        dashboardUrl: cfg.dashboardUrl,
        now,
        forQmsg: false,
      });
      replyPayload = buildOneBotMessagePayload({
        textMessage: textFallback,
        imageBase64: bundle.imageBase64,
        dashboardUrl: cfg.dashboardUrl,
      });
    }
  } catch (err) {
    replyPayload = `查询失败：${err.message}`;
  }

  if (cfg.onebotUrl) {
    await sendOneBotMessage({
      onebotUrl: cfg.onebotUrl,
      token: cfg.onebotToken,
      userId: targetGroupId ? "" : targetUserId,
      groupId: targetGroupId,
      message: replyPayload,
      fetchImpl,
    });
  }
  return { handled: true, action: match.action, reply: replyPayload };
}

function startDailyPushScheduler(cfg) {
  if (cfg.dailyHour == null || !cfg.onebotUrl || (!cfg.userId && !cfg.groupId)) return;

  console.log(
    `[qq-bot] 已启用本地每日定时推送：每天 ${String(cfg.dailyHour).padStart(2, "0")}:00 (${cfg.timeZone}) 自动发送高清卡片图至 QQ ${cfg.groupId ? `群 ${cfg.groupId}` : cfg.userId}`,
  );

  const checkAndPush = async () => {
    const now = new Date();
    const hour = getHourInZone(now, cfg.timeZone);
    if (hour !== cfg.dailyHour) return;

    const todayKey = `${getDateKeyInZone(now, cfg.timeZone)}-${hour}`;
    const state = readJsonSafe(DAILY_STATE_FILE) || {};
    if (state.lastSentKey === todayKey) return;

    try {
      const bundle = await fetchLatestDashboardBundle({
        dashboardUrl: cfg.dashboardUrl,
        passphrase: cfg.passphrase,
        timeZone: cfg.timeZone,
        preferImage: cfg.preferImage,
        now,
      });
      const textFallback = formatQqNotificationMessage({
        snapshot: bundle.snapshot,
        events: [{ type: "digest", title: "每日定时推送", detail: "" }],
        timeZone: cfg.timeZone,
        dashboardUrl: cfg.dashboardUrl,
        now,
        forQmsg: false,
      });
      const message = buildOneBotMessagePayload({
        textMessage: textFallback,
        imageBase64: bundle.imageBase64,
        dashboardUrl: cfg.dashboardUrl,
      });
      await sendOneBotMessage({
        onebotUrl: cfg.onebotUrl,
        token: cfg.onebotToken,
        userId: cfg.userId,
        groupId: cfg.groupId,
        message,
      });
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(DAILY_STATE_FILE, JSON.stringify({ lastSentKey: todayKey, sentAt: now.toISOString() }) + "\n");
      console.log(`[qq-bot] 每日 ${hour}:00 定时卡片推送成功！`);
    } catch (err) {
      console.error(`[qq-bot] 每日定时推送失败：${err.message}`);
    }
  };

  setInterval(checkAndPush, 45 * 1000);
  checkAndPush();
}

function startServer() {
  const cfg = resolveRuntimeConfig(process.env);

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "quota-pulse-qq-bot", imageMode: cfg.preferImage }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405);
      res.end("Method Not Allowed");
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks);
      const sig = req.headers["x-signature"];
      if (!verifyOneBotSignature(rawBody, typeof sig === "string" ? sig : "", cfg.onebotSecret)) {
        res.writeHead(401);
        res.end("Invalid signature");
        return;
      }

      let event;
      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400);
        res.end("Invalid JSON");
        return;
      }

      try {
        const result = await handleOneBotEvent(event, { config: cfg });
        if (result.handled && !cfg.onebotUrl) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ reply: result.reply }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "ok" }));
      } catch (err) {
        console.error("[qq-bot] Event error:", err.message);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "error" }));
      }
    });
  });

  server.listen(cfg.port, cfg.host, () => {
    console.log(`[qq-bot] NapCat / OneBot 卡片机器人已启动：http://127.0.0.1:${cfg.port}/onebot`);
    console.log(`[qq-bot] OneBot 发送接口：${cfg.onebotUrl} | 图片卡片模式：${cfg.preferImage ? "开启" : "关闭"}`);
    console.log(`[qq-bot] 触发关键词：${(cfg.keywords.length ? cfg.keywords : DEFAULT_KEYWORDS).join(" / ")} (+ 刷新)`);
    if (cfg.allowUsers.length > 0) {
      console.log(`[qq-bot] 仅响应白名单 QQ：${cfg.allowUsers.join(", ")}`);
    } else {
      console.warn("[qq-bot] 提示：未设置白名单 QQ，建议运行 setup-bot.mjs --qq 你的QQ号 限制仅响应本人。");
    }
    startDailyPushScheduler(cfg);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer();
}
