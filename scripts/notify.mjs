/**
 * QQ Mobile Push Notification Engine (OneBot v11 / NapCat / Lagrange + Qmsg 酱 + optional Webhook).
 *
 * Anti-spam state machine tracks sent alerts per window reset cycle so 15-minute cron runs
 * never flood QQ, while still alerting immediately on:
 *   - Low quota (<= NOTIFY_LOW_THRESHOLD, default 20%)
 *   - Critical quota (<= NOTIFY_CRITICAL_THRESHOLD, default 5%)
 *   - Reset imminent (depleted/used window resetting within NOTIFY_RESET_SOON_MINUTES, default 30m)
 *   - Quota refreshed (window recovered to >= 95% or jumped +30% after being < 80%)
 *   - Auth expired (6-hour cooldown per provider)
 *   - Scheduled daily digest (NOTIFY_DIGEST_HOURS, e.g. "9,21")
 *   - Manual test / force dispatch
 */

import { formatDurationZh, formatTimeInZone, getDateKeyInZone, getHourInZone, parseIsoDate } from "./lib/time.mjs";
import { sendWebPushNotification } from "./lib/web-push.mjs";

const DEFAULT_TIMEZONE = "Asia/Shanghai";

export function getConfiguredChannels(env = process.env, pushConfig = null) {
  const channels = [];
  if (pushConfig?.webPushSubscriptions?.length > 0 && pushConfig?.vapidPublicKey && pushConfig?.vapidPrivateKeyJwk) {
    channels.push(`浏览器直推 (${pushConfig.webPushSubscriptions.length}台)`);
  }
  if (pushConfig?.barkUrl || env.PUSH_BARK_URL) {
    channels.push("Bark");
  }
  if (pushConfig?.ntfyTopic || env.PUSH_NTFY_TOPIC) {
    channels.push("ntfy");
  }
  if (env.QQ_ONEBOT_URL && (env.QQ_ONEBOT_USER_ID || env.QQ_ONEBOT_GROUP_ID)) {
    channels.push("OneBot / NapCat");
  }
  if (env.QQ_QMSG_KEY) {
    channels.push("Qmsg 酱");
  }
  if (env.NOTIFY_WEBHOOK_URL) {
    channels.push("Webhook");
  }
  return channels;
}

function parseNumberEnv(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function parseHoursEnv(val) {
  if (!val || typeof val !== "string") return [];
  return val
    .split(/[,，\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 23);
}

/**
 * Evaluate which notification events should fire on this polling tick.
 * Mutates and returns updated `nextState` for persistence in notify-state.json.
 */
export function evaluateNotificationEvents({
  snapshot,
  previousSnapshot = null,
  state = {},
  env = process.env,
  pushConfig = null,
  now = new Date(),
  mode = "smart",
}) {
  const useMobileSchedule = Boolean(pushConfig && pushConfig.updatedAt);
  const timeZone = ((useMobileSchedule ? pushConfig.timeZone : null) || env.NOTIFY_TIMEZONE || DEFAULT_TIMEZONE).trim();
  const lowThreshold = parseNumberEnv(env.NOTIFY_LOW_THRESHOLD, 20);
  const criticalThreshold = parseNumberEnv(env.NOTIFY_CRITICAL_THRESHOLD, 5);
  const resetSoonMinutes = parseNumberEnv(env.NOTIFY_RESET_SOON_MINUTES, 30);
  const thresholdAlertsEnabled = useMobileSchedule
    ? Boolean(pushConfig.thresholdAlerts)
    : env.NOTIFY_THRESHOLD_ALERTS === undefined
      ? true
      : String(env.NOTIFY_THRESHOLD_ALERTS).trim().toLowerCase() !== "false";
  const digestHours = useMobileSchedule
    ? (pushConfig.enabled ? (pushConfig.digestHours || []) : [])
    : parseHoursEnv(env.NOTIFY_DIGEST_HOURS ?? "");

  const nextState = {
    sentAlerts: { ...(state?.sentAlerts || {}) },
    authAlerts: { ...(state?.authAlerts || {}) },
    lastDigestKey: state?.lastDigestKey || null,
  };

  // Prune stale sentAlerts entries older than 14 days
  const pruneCutoff = now.getTime() - 14 * 86400000;
  for (const [k, ts] of Object.entries(nextState.sentAlerts)) {
    if (typeof ts === "number" && ts < pruneCutoff) {
      delete nextState.sentAlerts[k];
    }
  }

  // If mobile user explicitly toggled scheduled push OFF, stay silent on automatic cron runs
  if (useMobileSchedule && !pushConfig.enabled && mode === "smart") {
    return { events: [], nextState, timeZone };
  }

  const events = [];

  if (mode === "test") {
    events.push({
      type: "test",
      severity: "info",
      title: "手动测试推送",
      detail: "QQ 视觉卡片连通性测试成功",
    });
    return { events, nextState, timeZone };
  }

  if (mode === "digest") {
    events.push({
      type: "digest",
      severity: "info",
      title: "即时额度查询",
      detail: "手动触发全量 Agent 额度播报",
    });
    return { events, nextState, timeZone };
  }

  // Index previous windows for delta/refresh comparison
  const prevWindowMap = new Map();
  if (previousSnapshot?.providers) {
    for (const p of previousSnapshot.providers) {
      for (const w of p.windows || []) {
        prevWindowMap.set(`${p.id}:${w.id}`, w);
      }
    }
  }

  const nowMs = now.getTime();
  const todayKey = getDateKeyInZone(now, timeZone);

  for (const p of snapshot.providers || []) {
    if (p.status === "unconfigured") continue;

    // Auth expiry alert (12-hour cooldown)
    if (p.status === "auth_expired") {
      const lastAuthAt = nextState.authAlerts[p.id] || 0;
      if (nowMs - lastAuthAt > 12 * 3600000) {
        nextState.authAlerts[p.id] = nowMs;
        events.push({
          type: "auth_expired",
          severity: "critical",
          providerId: p.id,
          title: `${p.name} 凭证已失效`,
          detail: `${p.name} 鉴权失败，请更新 GitHub Secrets`,
        });
      }
      continue;
    } else if (p.status === "ok" && nextState.authAlerts[p.id]) {
      delete nextState.authAlerts[p.id];
    }

    if (!thresholdAlertsEnabled) continue;

    for (const w of p.windows || []) {
      if (w.disabled) continue;
      const keyBase = `${p.id}:${w.id}`;
      const cycleKey = w.resetsAt ? `${keyBase}:${w.resetsAt.slice(0, 16)}` : `${keyBase}:${todayKey}`;
      const prev = prevWindowMap.get(keyBase);
      const rem = w.remainingPercent;
      const resetDate = parseIsoDate(w.resetsAt);
      const msToReset = resetDate ? resetDate.getTime() - nowMs : null;

      // 1. Quota Refreshed detection
      if (
        rem != null &&
        prev?.remainingPercent != null &&
        prev.remainingPercent < 80 &&
        (rem >= 95 || rem - prev.remainingPercent >= 30)
      ) {
        const refreshAlertKey = `refreshed:${cycleKey}`;
        if (!nextState.sentAlerts[refreshAlertKey]) {
          nextState.sentAlerts[refreshAlertKey] = nowMs;
          events.push({
            type: "quota_refreshed",
            severity: "success",
            providerId: p.id,
            title: `${p.name} 额度已刷新`,
            detail: `${p.name} · ${w.label} 已恢复至 ${rem}%（此前 ${prev.remainingPercent}%）`,
          });
        }
      }

      // 2. Critical & Low Quota alerts
      if (rem != null && rem <= criticalThreshold) {
        const critKey = `critical:${cycleKey}`;
        if (!nextState.sentAlerts[critKey]) {
          nextState.sentAlerts[critKey] = nowMs;
          const dist = msToReset != null ? `，距离刷新 ${formatDurationZh(msToReset)}` : "";
          events.push({
            type: "critical_quota",
            severity: "critical",
            providerId: p.id,
            title: `${p.name} 额度告急`,
            detail: `${p.name} · ${w.label} 仅剩 ${rem}%${dist}`,
          });
        }
      } else if (rem != null && rem <= lowThreshold) {
        const lowKey = `low:${cycleKey}`;
        if (!nextState.sentAlerts[lowKey]) {
          nextState.sentAlerts[lowKey] = nowMs;
          const dist = msToReset != null ? `，距离刷新 ${formatDurationZh(msToReset)}` : "";
          events.push({
            type: "low_quota",
            severity: "warning",
            providerId: p.id,
            title: `${p.name} 低额度预警`,
            detail: `${p.name} · ${w.label} 剩余 ${rem}%${dist}`,
          });
        }
      }

      // 3. Reset Imminent alert (for windows below 60% remaining)
      if (
        msToReset != null &&
        msToReset > 0 &&
        msToReset <= resetSoonMinutes * 60000 &&
        (rem == null || rem < 60)
      ) {
        const soonKey = `reset_soon:${cycleKey}`;
        if (!nextState.sentAlerts[soonKey]) {
          nextState.sentAlerts[soonKey] = nowMs;
          events.push({
            type: "reset_imminent",
            severity: "info",
            providerId: p.id,
            title: `${p.name} 即将刷新`,
            detail: `${p.name} · ${w.label} 将在 ${formatDurationZh(msToReset)} 后刷新（${formatTimeInZone(resetDate, timeZone)}）`,
          });
        }
      }
    }
  }

  // 4. Scheduled daily digest check (fires once per configured hour in local timezone)
  if (digestHours.length > 0) {
    const currentHour = getHourInZone(now, timeZone);
    const digestKey = `${todayKey}-${currentHour}`;
    if (digestHours.includes(currentHour) && nextState.lastDigestKey !== digestKey) {
      nextState.lastDigestKey = digestKey;
      events.push({
        type: "digest",
        severity: "info",
        title: `每日 ${String(currentHour).padStart(2, "0")}:00 定时播报`,
        detail: `${String(currentHour).padStart(2, "0")}:00 自动汇总`,
      });
    }
  }

  return { events, nextState, timeZone };
}

function statusEmoji(status, lowestRem) {
  if (status === "auth_expired" || status === "error") return "🔴";
  if (status === "rate_limited") return "🟠";
  if (status === "unconfigured") return "⚪";
  if (lowestRem != null && lowestRem <= 15) return "🔴";
  if (lowestRem != null && lowestRem <= 35) return "🟡";
  return "🟢";
}

function windowToneDot(rem) {
  if (rem == null) return "🔵";
  if (rem <= 15) return "🔴";
  if (rem <= 35) return "🟡";
  return "🟢";
}

/**
 * Renders a crisp 10-segment Unicode progress bar for QQ mobile chat cards.
 */
export function renderProgressBar(remainingPercent, segments = 10) {
  if (remainingPercent == null || !Number.isFinite(remainingPercent)) {
    return "░".repeat(segments);
  }
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.round((clamped / 100) * segments);
  return "█".repeat(filled) + "░".repeat(segments - filled);
}

function compactWindowTitle(label) {
  return String(label || "")
    .replace(/Gemini\s+Models\s*·\s*/i, "Gemini ")
    .replace(/Claude\s+and\s+GPT\s+models\s*·\s*/i, "Claude/GPT ")
    .replace(/Five Hour Limit Remaining/i, "5h 窗口")
    .replace(/Weekly Limit Remaining/i, "7天周额度")
    .replace(/7 天周额度 Limit Remaining/i, "7天周额度")
    .replace(/5 小时窗口/g, "5h 窗口")
    .replace(/7 天周额度/g, "7天周额度")
    .replace(/每日配额重置周期\s*\(RPD\)/g, "每日 RPD")
    .replace(/每日请求配额\s*\(RPD\)/g, "每日 RPD")
    .replace(/\s*·\s*/g, " ")
    .trim();
}

function formatCompactDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return "未知";
  if (ms <= 0) return "即将刷新";
  const totalMin = Math.max(1, Math.floor(ms / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours}小时`;
  if (hours > 0) return `${hours}小时${mins}分`;
  return `${mins}分钟`;
}

/**
 * Strip URLs & bare IPs for Qmsg 酱 anti-ban compliance.
 */
export function sanitizeForQmsg(text) {
  return String(text || "")
    .replace(/https?:\/\/[^\s]+/gi, "[面板链接已省略]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[地址已省略]");
}

function formatSafeQmsgUrl(url) {
  return String(url || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\./g, " . ");
}

export function formatQqNotificationMessage({
  snapshot,
  events = [],
  timeZone = DEFAULT_TIMEZONE,
  dashboardUrl = "",
  now = new Date(),
  forQmsg = false,
  allowUrlForQmsg = false,
}) {
  const lines = [];

  // Show alert bullets only when triggered by threshold / refresh / auth events
  const alertEvents = (events || []).filter((e) => !["digest", "test", "query"].includes(e.type));
  if (alertEvents.length > 0) {
    for (const ev of alertEvents) {
      lines.push(`⚡ ${ev.detail}`);
    }
  }

  const nowMs = now.getTime();

  for (const p of snapshot.providers || []) {
    if (p.status === "unconfigured") continue;
    const lowest = (p.windows || []).reduce((acc, w) => {
      if (w.remainingPercent == null) return acc;
      return acc == null ? w.remainingPercent : Math.min(acc, w.remainingPercent);
    }, null);

    const badge = statusEmoji(p.status, lowest);
    const shortPlan = p.plan ? ` [${p.plan.replace(/^Google AI /i, "").replace(/^AI Studio /i, "")}]` : "";
    if (lines.length > 0) lines.push("");
    lines.push(`${badge} ${p.name}${shortPlan}`);

    if (p.status !== "ok" && p.status !== "stale") {
      lines.push(`  ⚠ ${p.message || p.status}`);
      continue;
    }

    for (const w of p.windows || []) {
      if (w.disabled) continue;
      const title = compactWindowTitle(w.label);
      const resetDate = parseIsoDate(w.resetsAt);
      const resetInfo = resetDate
        ? `⏱ ${formatCompactDuration(resetDate.getTime() - nowMs)}后 (${formatTimeInZone(resetDate, timeZone)})`
        : "";

      if (w.remainingPercent != null) {
        const bar = renderProgressBar(w.remainingPercent, 10);
        const dot = windowToneDot(w.remainingPercent);
        const countPart = w.usedCount != null && w.limitCount != null ? ` (${w.usedCount}/${w.limitCount})` : "";
        lines.push(`  ${title}`);
        lines.push(`  ${dot} ${bar} ${w.remainingPercent}%${countPart}`);
      } else {
        const limitPart = w.limitCount != null ? `上限 ${w.limitCount}${w.unit ? ` ${w.unit}` : ""}` : "已连接";
        lines.push(`  ${title} · ${limitPart}`);
      }

      if (resetInfo) {
        lines.push(`  ${resetInfo}`);
      }
    }
  }

  const cleanUrl = String(dashboardUrl || "").trim();
  if (cleanUrl) {
    lines.push("");
    if (forQmsg && !allowUrlForQmsg) {
      lines.push(`🌐 网页查看：${formatSafeQmsgUrl(cleanUrl)}`);
    } else {
      lines.push(`🌐 网页查看：${cleanUrl}`);
    }
  }

  const rawText = lines.join("\n");
  return forQmsg && !allowUrlForQmsg ? sanitizeForQmsg(rawText) : rawText;
}

export function buildOneBotMessagePayload({ textMessage, imageBase64 = null, dashboardUrl = "" }) {
  if (imageBase64) {
    const segments = [{ type: "image", data: { file: `base64://${imageBase64}` } }];
    if (dashboardUrl) {
      segments.push({ type: "text", data: { text: `\n🌐 网页查看：${dashboardUrl}` } });
    }
    return segments;
  }
  return textMessage;
}

async function sendOneBot({ url, token, userId, groupId, message, imageBase64 = null, dashboardUrl = "", fetchImpl = fetch }) {
  const baseUrl = url.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const msgBody = buildOneBotMessagePayload({ textMessage: message, imageBase64, dashboardUrl });

  const targets = [];
  if (userId) {
    targets.push({
      endpoint: `${baseUrl}/send_private_msg`,
      payload: { user_id: Number(userId), message: msgBody },
      label: "OneBot 私聊",
    });
  }
  if (groupId) {
    targets.push({
      endpoint: `${baseUrl}/send_group_msg`,
      payload: { group_id: Number(groupId), message: msgBody },
      label: "OneBot 群聊",
    });
  }

  const results = [];
  for (const t of targets) {
    const res = await fetchImpl(t.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(t.payload),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text().catch(() => "");
    let ok = res.ok;
    let detail = `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text);
      if (json.status === "failed" || (typeof json.retcode === "number" && json.retcode !== 0)) {
        ok = false;
        detail = json.message || json.wording || `retcode=${json.retcode}`;
      }
    } catch {
      // non-JSON response
    }
    results.push({ channel: t.label, ok, detail });
  }
  return results;
}

async function sendQmsg({ key, qq, mode = "send", baseUrl = "https://qmsg.zendee.cn", message, fetchImpl = fetch }) {
  const safeMode = mode === "group" ? "group" : "send";
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/${safeMode}/${encodeURIComponent(key)}`;
  const form = new URLSearchParams({ msg: message });
  if (qq) form.set("qq", String(qq).trim());

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text().catch(() => "");
  let ok = res.ok;
  let detail = `HTTP ${res.status}`;
  try {
    const json = JSON.parse(text);
    ok = Boolean(json.success);
    detail = json.reason || detail;
  } catch {
    // ignore parse failure
  }
  return [{ channel: safeMode === "group" ? "Qmsg 群推送" : "Qmsg 私聊", ok, detail }];
}

async function sendGenericWebhook({ url, message, events, snapshot, fetchImpl = fetch }) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: events[0]?.title || "Agent 额度通知",
      message,
      events,
      generatedAt: snapshot.generatedAt,
      summary: snapshot.summary,
    }),
    signal: AbortSignal.timeout(15000),
  });
  return [{ channel: "Webhook", ok: res.ok, detail: `HTTP ${res.status}` }];
}

const MOBILE_SHORT_NAMES = {
  codex: "Codex",
  antigravity: "Antigravity",
  "gemini-web": "Gemini App",
  "gemini-api": "Gemini API",
};

/**
 * Formats a concise, lock-screen-friendly notification title and body for Web Push, Bark, and ntfy.
 */
export function formatMobilePushPayload({
  snapshot,
  events = [],
  timeZone = DEFAULT_TIMEZONE,
  dashboardUrl = "",
  now = new Date(),
}) {
  const primaryTitle = events[0]?.title || "每日额度播报";
  const title = `Quota Pulse · ${primaryTitle}`;
  const nowMs = now.getTime();
  const lines = [];

  for (const p of snapshot.providers || []) {
    if (p.status === "unconfigured") continue;
    const name = MOBILE_SHORT_NAMES[p.id] || p.name;
    if (p.status !== "ok" && p.status !== "stale") {
      lines.push(`${name}: ${p.status === "auth_expired" ? "凭证需更新" : "采集异常"}`);
      continue;
    }

    const activeWins = (p.windows || []).filter((w) => !w.disabled);
    if (activeWins.length === 0) {
      lines.push(`${name}: 在线正常`);
      continue;
    }

    const parts = activeWins.slice(0, 3).map((w) => {
      const shortLabel = compactWindowTitle(w.label)
        .replace(/5h 窗口/g, "5h")
        .replace(/7天周额度/g, "周")
        .replace(/每日 RPD/g, "日配额");
      const resetDate = parseIsoDate(w.resetsAt);
      const resetPart =
        resetDate && w.remainingPercent != null && w.remainingPercent < 95
          ? `(${formatCompactDuration(resetDate.getTime() - nowMs)})`
          : resetDate && w.remainingPercent == null
            ? `(${formatTimeInZone(resetDate, timeZone)}重置)`
            : "";
      if (w.remainingPercent != null) {
        return `${shortLabel} ${w.remainingPercent}%${resetPart}`;
      }
      return `${shortLabel} 已连接${resetPart}`;
    });
    lines.push(`${name}: ${parts.join(" · ")}`);
  }

  const cleanUrl = String(dashboardUrl || "").trim();
  const iconUrl = cleanUrl ? `${cleanUrl.replace(/\/+$/, "")}/icons/icon-192.png` : "./icons/icon-192.png";

  return {
    title,
    body: lines.join("\n") || "点击查看全部 AI Agent 剩余额度与刷新倒计时",
    url: cleanUrl || "./",
    icon: iconUrl,
  };
}

async function sendBark({ url, title, body, dashboardUrl = "", iconUrl = "", fetchImpl = fetch }) {
  const endpoint = url.replace(/\/+$/, "");
  const payload = {
    title,
    body,
    group: "Quota Pulse",
    isArchive: 1,
  };
  if (dashboardUrl) payload.url = dashboardUrl;
  if (iconUrl && iconUrl.startsWith("http")) payload.icon = iconUrl;

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  let ok = res.ok;
  let detail = `HTTP ${res.status}`;
  try {
    const json = await res.json();
    if (typeof json.code === "number" && json.code !== 200) {
      ok = false;
      detail = json.message || `code=${json.code}`;
    }
  } catch {
    // non-JSON response
  }
  return [{ channel: "Bark", ok, detail }];
}

async function sendNtfy({ server = "https://ntfy.sh", topic, title, body, dashboardUrl = "", fetchImpl = fetch }) {
  const endpoint = server.replace(/\/+$/, "");
  const payload = {
    topic,
    title,
    message: body,
    tags: ["chart_with_upwards_trend"],
  };
  if (dashboardUrl) payload.click = dashboardUrl;

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  return [{ channel: "ntfy", ok: res.ok, detail: `HTTP ${res.status}` }];
}

async function sendWebPushChannels({ pushConfig, title, body, dashboardUrl, iconUrl, fetchImpl = fetch }) {
  const subs = Array.isArray(pushConfig?.webPushSubscriptions) ? pushConfig.webPushSubscriptions : [];
  if (subs.length === 0 || !pushConfig?.vapidPublicKey || !pushConfig?.vapidPrivateKeyJwk) {
    return { results: [], expiredEndpoints: [] };
  }

  const results = [];
  const expiredEndpoints = [];
  const pushPayload = {
    title,
    body,
    url: dashboardUrl || "./",
    icon: iconUrl || "./icons/icon-192.png",
    tag: "quota-pulse-daily",
  };

  for (const sub of subs) {
    try {
      const r = await sendWebPushNotification({
        subscription: sub,
        payload: pushPayload,
        vapidPublicKey: pushConfig.vapidPublicKey,
        vapidPrivateKeyJwk: pushConfig.vapidPrivateKeyJwk,
        fetchImpl,
      });
      if (r.expired) expiredEndpoints.push(sub.endpoint);
      results.push({ channel: `浏览器直推 (${sub.label || "设备"})`, ok: r.ok, detail: r.detail });
    } catch (err) {
      results.push({ channel: `浏览器直推 (${sub.label || "设备"})`, ok: false, detail: err.message });
    }
  }
  return { results, expiredEndpoints };
}

export async function dispatchNotifications({
  snapshot,
  previousSnapshot = null,
  state = {},
  env = process.env,
  pushConfig = null,
  now = new Date(),
  mode = "smart",
  cardPngBase64 = null,
  fetchImpl = fetch,
}) {
  const configuredChannels = getConfiguredChannels(env, pushConfig);
  const { events, nextState, timeZone } = evaluateNotificationEvents({
    snapshot,
    previousSnapshot,
    state,
    env,
    pushConfig,
    now,
    mode,
  });

  if (events.length === 0 || configuredChannels.length === 0) {
    return {
      sent: false,
      events,
      nextState,
      deliveryResults: [],
      expiredWebPushEndpoints: [],
      summary: {
        configuredChannels,
        lastSentAt: state?.lastSentAt || null,
        lastEvents: state?.lastEvents || [],
        lastSuccess: state?.lastSuccess ?? null,
      },
    };
  }

  const dashboardUrl = (env.DASHBOARD_PUBLIC_URL || "").trim();
  const allowUrlForQmsg = String(env.QQ_QMSG_ALLOW_URL || "").trim().toLowerCase() === "true";
  const mobilePayload = formatMobilePushPayload({
    snapshot,
    events,
    timeZone,
    dashboardUrl,
    now,
  });
  const fullMsg = formatQqNotificationMessage({
    snapshot,
    events,
    timeZone,
    dashboardUrl,
    now,
    forQmsg: false,
  });
  const qmsgMsg = formatQqNotificationMessage({
    snapshot,
    events,
    timeZone,
    dashboardUrl,
    now,
    forQmsg: true,
    allowUrlForQmsg,
  });

  const deliveryResults = [];
  let expiredWebPushEndpoints = [];

  // 1. Browser Native Web Push (Android Firefox, Chrome/Edge, iPad/iPhone Safari Home Screen App)
  if (pushConfig?.webPushSubscriptions?.length > 0 && pushConfig?.vapidPublicKey && pushConfig?.vapidPrivateKeyJwk) {
    const webRes = await sendWebPushChannels({
      pushConfig,
      title: mobilePayload.title,
      body: mobilePayload.body,
      dashboardUrl: mobilePayload.url,
      iconUrl: mobilePayload.icon,
      fetchImpl,
    });
    deliveryResults.push(...webRes.results);
    expiredWebPushEndpoints = webRes.expiredEndpoints;
  }

  // 2. Bark (iPad / iPhone native APNs push)
  const barkUrl = pushConfig?.barkUrl || env.PUSH_BARK_URL || "";
  if (barkUrl) {
    try {
      const r = await sendBark({
        url: barkUrl,
        title: mobilePayload.title,
        body: mobilePayload.body,
        dashboardUrl,
        iconUrl: mobilePayload.icon,
        fetchImpl,
      });
      deliveryResults.push(...r);
    } catch (err) {
      deliveryResults.push({ channel: "Bark", ok: false, detail: err.message });
    }
  }

  // 3. ntfy (Android + iPad open-source push app)
  const ntfyTopic = pushConfig?.ntfyTopic || env.PUSH_NTFY_TOPIC || "";
  const ntfyServer = pushConfig?.ntfyServer || env.PUSH_NTFY_SERVER || "https://ntfy.sh";
  if (ntfyTopic) {
    try {
      const r = await sendNtfy({
        server: ntfyServer,
        topic: ntfyTopic,
        title: mobilePayload.title,
        body: mobilePayload.body,
        dashboardUrl,
        fetchImpl,
      });
      deliveryResults.push(...r);
    } catch (err) {
      deliveryResults.push({ channel: "ntfy", ok: false, detail: err.message });
    }
  }

  // 4. Optional legacy / external channels
  if (env.QQ_ONEBOT_URL && (env.QQ_ONEBOT_USER_ID || env.QQ_ONEBOT_GROUP_ID)) {
    try {
      const r = await sendOneBot({
        url: env.QQ_ONEBOT_URL,
        token: env.QQ_ONEBOT_TOKEN || "",
        userId: env.QQ_ONEBOT_USER_ID || "",
        groupId: env.QQ_ONEBOT_GROUP_ID || "",
        message: fullMsg,
        imageBase64: cardPngBase64,
        dashboardUrl,
        fetchImpl,
      });
      deliveryResults.push(...r);
    } catch (err) {
      deliveryResults.push({ channel: "OneBot / NapCat", ok: false, detail: err.message });
    }
  }

  if (env.QQ_QMSG_KEY) {
    try {
      const r = await sendQmsg({
        key: env.QQ_QMSG_KEY,
        qq: env.QQ_QMSG_QQ || "",
        mode: env.QQ_QMSG_MODE || "send",
        baseUrl: env.QQ_QMSG_BASE_URL || "https://qmsg.zendee.cn",
        message: qmsgMsg,
        fetchImpl,
      });
      deliveryResults.push(...r);
    } catch (err) {
      deliveryResults.push({ channel: "Qmsg 酱", ok: false, detail: err.message });
    }
  }

  if (env.NOTIFY_WEBHOOK_URL) {
    try {
      const r = await sendGenericWebhook({
        url: env.NOTIFY_WEBHOOK_URL,
        message: fullMsg,
        events,
        snapshot,
        fetchImpl,
      });
      deliveryResults.push(...r);
    } catch (err) {
      deliveryResults.push({ channel: "Webhook", ok: false, detail: err.message });
    }
  }

  const anySuccess = deliveryResults.some((r) => r.ok);
  const sentAt = now.toISOString();
  const eventTitles = events.map((e) => e.title);

  nextState.lastSentAt = sentAt;
  nextState.lastEvents = eventTitles;
  nextState.lastSuccess = anySuccess;

  return {
    sent: true,
    events,
    nextState,
    deliveryResults,
    expiredWebPushEndpoints,
    summary: {
      configuredChannels,
      lastSentAt: sentAt,
      lastEvents: eventTitles,
      lastSuccess: anySuccess,
      channelsDetail: deliveryResults.map((r) => ({ channel: r.channel, ok: r.ok })),
    },
  };
}
