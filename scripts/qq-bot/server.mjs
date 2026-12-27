#!/usr/bin/env node
/**
 * Zero-dependency OneBot v11 / NapCat / Lagrange QQ Keyword Auto-Reply Server.
 *
 * When you send a message containing keywords like "查", "查询", "额度", "quota" in QQ,
 * this server automatically fetches your latest quota snapshot (decrypting AES-GCM if
 * DASHBOARD_PASSPHRASE is configured, and optionally merging live local `agy usage --json`)
 * and replies immediately with the visual progress-bar card + clickable dashboard URL!
 *
 * Environment Variables:
 *   QQ_BOT_PORT            - HTTP listen port for OneBot HTTP POST events (default: 8787)
 *   QQ_BOT_HOST            - Bind address (default: 0.0.0.0)
 *   QQ_ONEBOT_URL          - OneBot v11 HTTP API endpoint (e.g. http://127.0.0.1:3000)
 *   QQ_ONEBOT_TOKEN        - Optional OneBot HTTP API Bearer token
 *   QQ_ONEBOT_SECRET       - Optional OneBot Event POST HMAC-SHA1 secret (X-Signature)
 *   QQ_BOT_ALLOW_USERS     - Comma-separated QQ user IDs allowed to query (recommended!)
 *   QQ_BOT_ALLOW_GROUPS    - Optional comma-separated QQ group IDs allowed to query
 *   QQ_BOT_KEYWORDS        - Comma-separated trigger keywords (default: 查,查询,额度,余额,剩余,quota)
 *   DASHBOARD_PUBLIC_URL   - Your GitHub Pages URL (default: https://sharkbeemaker.github.io/Quota-Dashboard/)
 *   DASHBOARD_PASSPHRASE   - Optional passphrase if your Pages data is AES-256-GCM encrypted
 *   NOTIFY_TIMEZONE        - Display timezone (default: Asia/Shanghai)
 *   QQ_BOT_GH_PAT          - Optional GitHub PAT to trigger immediate cloud refresh when user sends "刷新"
 *   QUOTA_REPO             - Repo slug for "刷新" trigger (default: sharkbeemaker/Quota-Dashboard)
 */

import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decryptJsonPayload } from "../lib/crypto.mjs";
import { formatQqNotificationMessage } from "../notify.mjs";

const DEFAULT_KEYWORDS = ["查", "查询", "额度", "余额", "剩余", "quota"];
const DEFAULT_DASHBOARD_URL = "https://sharkbeemaker.github.io/Quota-Dashboard/";
const DEFAULT_REPO = "sharkbeemaker/Quota-Dashboard";

function parseList(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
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

  // Optional cloud force-refresh command
  if (/^(?:\/)?(?:刷新|更新额度|刷新额度|refresh)$/.test(lower)) {
    return { matched: true, action: "refresh" };
  }

  // Group chat guard: require short direct command or explicit slash/at to avoid accidental triggers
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
    // In private chat, ignore long unrelated paragraphs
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

export async function fetchLatestDashboardSnapshot({
  dashboardUrl = DEFAULT_DASHBOARD_URL,
  passphrase = "",
  fetchImpl = fetch,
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

  if (meta.encrypted) {
    if (!passphrase) {
      throw new Error("面板已开启加密，请在机器人环境变量中配置 DASHBOARD_PASSPHRASE");
    }
    const encRes = await fetchImpl(`${base}/data/quota.enc.json?_t=${t}`, {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15000),
    });
    if (!encRes.ok) throw new Error(`拉取加密快照失败 (HTTP ${encRes.status})`);
    return decryptJsonPayload(await encRes.json(), passphrase);
  }

  const plainRes = await fetchImpl(`${base}/data/quota.json?_t=${t}`, {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(15000),
  });
  if (!plainRes.ok) throw new Error(`拉取额度快照失败 (HTTP ${plainRes.status})`);
  return plainRes.json();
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

async function sendOneBotReply({ onebotUrl, token, event, message, fetchImpl = fetch }) {
  const base = onebotUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const isGroup = event.message_type === "group" && event.group_id != null;
  const endpoint = isGroup ? `${base}/send_group_msg` : `${base}/send_private_msg`;
  const payload = isGroup
    ? { group_id: Number(event.group_id), message }
    : { user_id: Number(event.user_id), message };

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`OneBot 回复失败 (HTTP ${res.status})`);
  }
}

export async function handleOneBotEvent(event, { env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const match = matchQuotaCommand(event, {
    allowUsers: parseList(env.QQ_BOT_ALLOW_USERS),
    allowGroups: parseList(env.QQ_BOT_ALLOW_GROUPS),
    keywords: parseList(env.QQ_BOT_KEYWORDS),
  });
  if (!match.matched) return { handled: false };

  const dashboardUrl = (env.DASHBOARD_PUBLIC_URL || DEFAULT_DASHBOARD_URL).trim();
  const timeZone = (env.NOTIFY_TIMEZONE || "Asia/Shanghai").trim();
  const onebotUrl = (env.QQ_ONEBOT_URL || "").trim();
  const token = (env.QQ_ONEBOT_TOKEN || "").trim();

  let replyText = "";
  try {
    if (match.action === "refresh") {
      const pat = (env.QQ_BOT_GH_PAT || env.GH_PAT || "").trim();
      const repo = (env.QUOTA_REPO || DEFAULT_REPO).trim();
      if (!pat) {
        replyText = "未配置 QQ_BOT_GH_PAT，无法触发立即云端采集。发送「查」可获取最近一次 15 分钟快照。";
      } else {
        await triggerCloudRefresh({ repo, pat, fetchImpl });
        replyText = `已触发云端立即采集，约 30 秒后发送「查」查看最新数据。\n🌐 网页查看：${dashboardUrl}`;
      }
    } else {
      const snapshot = await fetchLatestDashboardSnapshot({
        dashboardUrl,
        passphrase: (env.DASHBOARD_PASSPHRASE || "").trim(),
        fetchImpl,
      });
      replyText = formatQqNotificationMessage({
        snapshot,
        events: [{ type: "query", title: "关键词查询", detail: "" }],
        timeZone,
        dashboardUrl,
        now,
        forQmsg: false,
      });
    }
  } catch (err) {
    replyText = `查询失败：${err.message}`;
  }

  // If QQ_ONEBOT_URL is configured, proactively call OneBot HTTP API; also return `reply` for fast-reply response
  if (onebotUrl) {
    await sendOneBotReply({ onebotUrl, token, event, message: replyText, fetchImpl });
  }
  return { handled: true, action: match.action, reply: replyText };
}

function startServer() {
  const port = Number(process.env.QQ_BOT_PORT) || 8787;
  const host = process.env.QQ_BOT_HOST || "0.0.0.0";
  const secret = (process.env.QQ_ONEBOT_SECRET || "").trim();

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "quota-pulse-qq-bot" }));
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
      if (!verifyOneBotSignature(rawBody, typeof sig === "string" ? sig : "", secret)) {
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
        const result = await handleOneBotEvent(event, { env: process.env });
        if (result.handled && !process.env.QQ_ONEBOT_URL) {
          // OneBot quick-operation response (works even without configuring QQ_ONEBOT_URL)
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ reply: result.reply, auto_escape: true }));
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

  server.listen(port, host, () => {
    console.log(`[qq-bot] OneBot v11 关键词自动回复服务已启动：http://${host}:${port}/onebot`);
    console.log(`[qq-bot] 默认关键词：${(process.env.QQ_BOT_KEYWORDS || DEFAULT_KEYWORDS.join(",")).trim()}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer();
}
