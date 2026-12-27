/**
 * Mobile Daily Scheduled Push Configuration Store & Safe Public Projection.
 *
 * Security invariant (safe even on public GitHub repositories):
 * - Private config (VAPID private key JWK, Web Push endpoints/keys, Bark URL, ntfy topic)
 *   lives ONLY in GitHub Actions Secret `MOBILE_PUSH_CONFIG` (or AES-256-GCM encrypted fallback),
 *   NEVER in plaintext git branches or public `_site/` files.
 * - `toPublicPushMeta()` outputs strictly non-secret UI metadata + the public VAPID key (public by spec).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decryptJsonPayload } from "./crypto.mjs";
import { generateVapidKeys } from "./web-push.mjs";

const DEFAULT_TIMEZONE = "Asia/Shanghai";
const MAX_WEB_PUSH_DEVICES = 5;

function normalizeHours(input, fallback = [17]) {
  if (!Array.isArray(input)) return fallback;
  const unique = new Set();
  for (const h of input) {
    const n = Number(h);
    if (Number.isInteger(n) && n >= 0 && n <= 23) unique.add(n);
  }
  const sorted = [...unique].sort((a, b) => a - b);
  return sorted.length > 0 ? sorted : fallback;
}

function hashEndpoint(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("hex").slice(0, 12);
}

function sanitizeLabel(label, fallback = "移动设备") {
  const s = String(label || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 32);
  return s || fallback;
}

function sanitizeHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function sanitizeNtfyTopic(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\/[^/]+\//i, "")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .slice(0, 64);
}

function normalizeSubscription(sub) {
  if (!sub || typeof sub !== "object") return null;
  const endpoint = sanitizeHttpUrl(sub.endpoint);
  if (!endpoint || !endpoint.startsWith("https://")) return null;
  const p256dh = String(sub.keys?.p256dh || "").trim();
  const auth = String(sub.keys?.auth || "").trim();
  if (!p256dh || !auth) return null;
  return {
    id: hashEndpoint(endpoint),
    label: sanitizeLabel(sub.label, "浏览器设备"),
    endpoint,
    keys: { p256dh, auth },
    addedAt: sub.addedAt || new Date().toISOString(),
  };
}

export function createDefaultPushConfig() {
  const vapid = generateVapidKeys();
  return {
    version: 1,
    vapidPublicKey: vapid.publicKey,
    vapidPrivateKeyJwk: vapid.privateKeyJwk,
    enabled: false,
    digestHours: [17],
    timeZone: DEFAULT_TIMEZONE,
    thresholdAlerts: false,
    webPushSubscriptions: [],
    barkUrl: "",
    ntfyServer: "https://ntfy.sh",
    ntfyTopic: "",
    updatedAt: null,
  };
}

/**
 * Loads private push config from GitHub Secret (`env.MOBILE_PUSH_CONFIG`) or AES-256-GCM fallback file.
 * Automatically generates a P-256 VAPID keypair if none exists yet.
 */
export function loadPushConfig({ env = process.env, dataDir = "", passphrase = "" } = {}) {
  let raw = null;
  const secretRaw = (env.MOBILE_PUSH_CONFIG || "").trim();
  if (secretRaw) {
    try {
      raw = JSON.parse(secretRaw);
    } catch {
      raw = null;
    }
  }

  if (!raw && dataDir && passphrase) {
    const encFile = path.join(dataDir, "push-config.enc.json");
    if (fs.existsSync(encFile)) {
      try {
        const envelope = JSON.parse(fs.readFileSync(encFile, "utf8"));
        raw = decryptJsonPayload(envelope, passphrase);
      } catch {
        raw = null;
      }
    }
  }

  let changed = false;
  if (!raw || typeof raw !== "object") {
    raw = createDefaultPushConfig();
    changed = true;
  }

  if (!raw.vapidPublicKey || !raw.vapidPrivateKeyJwk?.d) {
    const vapid = generateVapidKeys();
    raw.vapidPublicKey = vapid.publicKey;
    raw.vapidPrivateKeyJwk = vapid.privateKeyJwk;
    changed = true;
  }

  const config = {
    version: 1,
    vapidPublicKey: String(raw.vapidPublicKey),
    vapidPrivateKeyJwk: raw.vapidPrivateKeyJwk,
    enabled: Boolean(raw.enabled),
    digestHours: normalizeHours(raw.digestHours, [17]),
    timeZone: String(raw.timeZone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE,
    thresholdAlerts: Boolean(raw.thresholdAlerts),
    webPushSubscriptions: Array.isArray(raw.webPushSubscriptions)
      ? raw.webPushSubscriptions.map(normalizeSubscription).filter(Boolean).slice(-MAX_WEB_PUSH_DEVICES)
      : [],
    barkUrl: sanitizeHttpUrl(raw.barkUrl),
    ntfyServer: sanitizeHttpUrl(raw.ntfyServer) || "https://ntfy.sh",
    ntfyTopic: sanitizeNtfyTopic(raw.ntfyTopic),
    updatedAt: raw.updatedAt || null,
  };

  return { config, changed };
}

/**
 * Merges a mobile Settings `update-push-config` payload into existing `config`.
 * Supports optional end-to-end encrypted `encryptedSecrets` envelope decrypted with `DASHBOARD_PASSPHRASE`.
 */
export function applyPushConfigUpdate(existingConfig, rawUpdate, { passphrase = "", now = new Date() } = {}) {
  if (!rawUpdate || typeof rawUpdate !== "object") {
    return { config: existingConfig, changed: false, testPush: false };
  }

  let update = { ...rawUpdate };
  if (update.encryptedSecrets && passphrase) {
    try {
      const decrypted = decryptJsonPayload(update.encryptedSecrets, passphrase);
      if (decrypted && typeof decrypted === "object") {
        update = { ...update, ...decrypted };
      }
    } catch (err) {
      throw new Error(`解密手机推送配置失败：${err.message}`);
    }
  }

  const next = {
    ...existingConfig,
    webPushSubscriptions: [...(existingConfig.webPushSubscriptions || [])],
  };

  if (typeof update.enabled === "boolean") {
    next.enabled = update.enabled;
  }
  if (Array.isArray(update.digestHours)) {
    next.digestHours = normalizeHours(update.digestHours, next.digestHours);
  }
  if (typeof update.timeZone === "string" && update.timeZone.trim()) {
    next.timeZone = update.timeZone.trim().slice(0, 64);
  }
  if (typeof update.thresholdAlerts === "boolean") {
    next.thresholdAlerts = update.thresholdAlerts;
  }

  // Bark channel (preserve existing secret if omitted; clear only on explicit flag or empty string with replace)
  if (update.clearBark === true) {
    next.barkUrl = "";
  } else if (typeof update.barkUrl === "string" && update.barkUrl.trim()) {
    const clean = sanitizeHttpUrl(update.barkUrl);
    if (clean) next.barkUrl = clean;
  }

  // ntfy channel
  if (update.clearNtfy === true) {
    next.ntfyTopic = "";
  } else {
    if (typeof update.ntfyServer === "string" && update.ntfyServer.trim()) {
      const srv = sanitizeHttpUrl(update.ntfyServer);
      if (srv) next.ntfyServer = srv;
    }
    if (typeof update.ntfyTopic === "string" && update.ntfyTopic.trim()) {
      const topic = sanitizeNtfyTopic(update.ntfyTopic);
      if (topic) next.ntfyTopic = topic;
    }
  }

  // Web Push subscriptions
  if (update.clearWebPush === true) {
    next.webPushSubscriptions = [];
  } else if (typeof update.removeWebPushEndpoint === "string" && update.removeWebPushEndpoint.trim()) {
    const targetHash = hashEndpoint(update.removeWebPushEndpoint.trim());
    next.webPushSubscriptions = next.webPushSubscriptions.filter((s) => s.id !== targetHash);
  }

  if (update.addWebPushSubscription) {
    const sub = normalizeSubscription(update.addWebPushSubscription);
    if (sub) {
      next.webPushSubscriptions = next.webPushSubscriptions.filter((s) => s.id !== sub.id);
      next.webPushSubscriptions.push(sub);
      if (next.webPushSubscriptions.length > MAX_WEB_PUSH_DEVICES) {
        next.webPushSubscriptions = next.webPushSubscriptions.slice(-MAX_WEB_PUSH_DEVICES);
      }
    }
  }

  next.updatedAt = now.toISOString();
  return {
    config: next,
    changed: true,
    testPush: Boolean(update.testPush),
  };
}

/**
 * Strips all secrets and produces safe public UI state for `data/meta.json`.
 */
export function toPublicPushMeta(config) {
  if (!config) return null;
  const subs = Array.isArray(config.webPushSubscriptions) ? config.webPushSubscriptions : [];
  const hasBark = Boolean(config.barkUrl);
  const hasNtfy = Boolean(config.ntfyTopic);

  const channels = [];
  if (subs.length > 0) channels.push(`浏览器直推 (${subs.length}台)`);
  if (hasBark) channels.push("Bark");
  if (hasNtfy) channels.push("ntfy");

  return {
    vapidPublicKey: config.vapidPublicKey || "",
    enabled: Boolean(config.enabled),
    digestHours: normalizeHours(config.digestHours, [17]),
    timeZone: config.timeZone || DEFAULT_TIMEZONE,
    thresholdAlerts: Boolean(config.thresholdAlerts),
    webPushCount: subs.length,
    webPushDevices: subs.map((s) => s.label),
    hasBark,
    hasNtfy,
    channels,
    updatedAt: config.updatedAt || null,
  };
}
