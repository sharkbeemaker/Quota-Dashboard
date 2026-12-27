#!/usr/bin/env node
/**
 * Main cloud quota collection & daily mobile push notification orchestrator.
 *
 * Usage:
 *   node scripts/collect.mjs [--data-dir data] [--mode smart|digest|test] [--demo]
 *     [--rotated-secret-file /tmp/rotated.json] [--push-config-secret-file /tmp/push.json]
 */

import fs from "node:fs";
import path from "node:path";
import { SCHEMA_VERSION, buildSummary } from "./lib/schema.mjs";
import { decryptJsonPayload, encryptJsonPayload } from "./lib/crypto.mjs";
import { createDemoHistory, createDemoSnapshot } from "./lib/demo-data.mjs";
import { collectCodex } from "./providers/codex.mjs";
import { collectAntigravity } from "./providers/antigravity.mjs";
import { collectGeminiWeb } from "./providers/gemini-web.mjs";
import { collectGeminiApi } from "./providers/gemini-api.mjs";
import { dispatchNotifications } from "./notify.mjs";
import { renderQuotaCardPng } from "./render-card.mjs";
import { applyPushConfigUpdate, loadPushConfig, toPublicPushMeta } from "./lib/push-config.mjs";

const MAX_HISTORY_POINTS = 672; // 7 days @ 15-min intervals

function parseArgs(argv) {
  const args = {
    dataDir: "data",
    mode: process.env.NOTIFY_MODE || "smart",
    demo: false,
    rotatedSecretFile: process.env.ROTATED_SECRET_FILE || "",
    pushConfigSecretFile: process.env.PUSH_CONFIG_SECRET_FILE || "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir" && argv[i + 1]) args.dataDir = argv[++i];
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--demo") args.demo = true;
    else if (a === "--rotated-secret-file" && argv[i + 1]) args.rotatedSecretFile = argv[++i];
    else if (a === "--push-config-secret-file" && argv[i + 1]) args.pushConfigSecretFile = argv[++i];
  }
  return args;
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function loadPreviousData(dataDir, passphrase) {
  const encQuota = readJsonIfExists(path.join(dataDir, "quota.enc.json"));
  const plainQuota = readJsonIfExists(path.join(dataDir, "quota.json"));
  const encHist = readJsonIfExists(path.join(dataDir, "history.enc.json"));
  const plainHist = readJsonIfExists(path.join(dataDir, "history.json"));

  let previousSnapshot = null;
  if (encQuota?.encrypted && passphrase) {
    try {
      previousSnapshot = decryptJsonPayload(encQuota, passphrase);
    } catch {
      previousSnapshot = null;
    }
  } else if (plainQuota && !plainQuota.demo) {
    previousSnapshot = plainQuota;
  }

  let previousHistory = null;
  if (encHist?.encrypted && passphrase) {
    try {
      previousHistory = decryptJsonPayload(encHist, passphrase);
    } catch {
      previousHistory = null;
    }
  } else if (plainHist && !plainHist.demo) {
    previousHistory = plainHist;
  }

  const notifyState = readJsonIfExists(path.join(dataDir, "notify-state.json")) || {};
  return { previousSnapshot, previousHistory, notifyState };
}

function appendHistoryPoint(previousHistory, providers, nowIso) {
  const existingPoints = Array.isArray(previousHistory?.points) ? previousHistory.points : [];
  const values = {};

  for (const p of providers) {
    if (p.status !== "ok" && p.status !== "stale") continue;
    const primary = (p.windows || []).find((w) => !w.disabled && w.remainingPercent != null);
    if (primary) {
      values[p.id] = primary.remainingPercent;
    }
  }

  const nextPoints = [...existingPoints];
  if (Object.keys(values).length > 0) {
    nextPoints.push({ t: nowIso, v: values });
  }

  const cutoffMs = Date.parse(nowIso) - 7 * 86400000;
  const pruned = nextPoints
    .filter((pt) => {
      const ms = Date.parse(pt.t);
      return Number.isFinite(ms) && ms >= cutoffMs;
    })
    .slice(-MAX_HISTORY_POINTS);

  return {
    schemaVersion: SCHEMA_VERSION,
    demo: false,
    points: pruned,
  };
}

function writePublishedArtifacts({
  dataDir,
  snapshot,
  history,
  notifyState,
  passphrase,
  cardPngBuf = null,
  pushMeta = null,
  encryptedPushConfigFallback = null,
}) {
  fs.mkdirSync(dataDir, { recursive: true });

  const meta = {
    schemaVersion: SCHEMA_VERSION,
    encrypted: Boolean(passphrase),
    demo: Boolean(snapshot.demo),
    hasCardImage: Boolean(cardPngBuf),
    generatedAt: snapshot.generatedAt,
    configuredCount: snapshot.summary?.configuredCount ?? 0,
    ...(pushMeta ? { push: pushMeta } : {}),
  };

  fs.writeFileSync(path.join(dataDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(dataDir, "notify-state.json"), JSON.stringify(notifyState, null, 2) + "\n", "utf8");

  // Encrypted-at-rest fallback when GH_SECRETS_PAT is absent (never copied to _site/ by build-site.mjs)
  const encPushPath = path.join(dataDir, "push-config.enc.json");
  if (encryptedPushConfigFallback) {
    fs.writeFileSync(encPushPath, JSON.stringify(encryptedPushConfigFallback) + "\n", "utf8");
  } else if (fs.existsSync(encPushPath) && !passphrase) {
    fs.unlinkSync(encPushPath);
  }

  if (passphrase) {
    const encQuota = encryptJsonPayload(snapshot, passphrase);
    const encHistory = encryptJsonPayload(history, passphrase);
    fs.writeFileSync(path.join(dataDir, "quota.enc.json"), JSON.stringify(encQuota) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "history.enc.json"), JSON.stringify(encHistory) + "\n", "utf8");
    if (cardPngBuf) {
      const encCard = encryptJsonPayload({ mime: "image/png", base64: cardPngBuf.toString("base64") }, passphrase);
      fs.writeFileSync(path.join(dataDir, "status-card.enc.json"), JSON.stringify(encCard) + "\n", "utf8");
    }
    for (const plain of ["quota.json", "history.json", "status-card.png"]) {
      const p = path.join(dataDir, plain);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  } else {
    fs.writeFileSync(path.join(dataDir, "quota.json"), JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "history.json"), JSON.stringify(history, null, 2) + "\n", "utf8");
    if (cardPngBuf) {
      fs.writeFileSync(path.join(dataDir, "status-card.png"), cardPngBuf);
    }
    for (const enc of ["quota.enc.json", "history.enc.json", "status-card.enc.json"]) {
      const p = path.join(dataDir, enc);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const dataDir = path.resolve(args.dataDir);
  const passphrase = (process.env.DASHBOARD_PASSPHRASE || "").trim();
  const timeZone = (process.env.NOTIFY_TIMEZONE || "Asia/Shanghai").trim();
  const now = new Date();
  const nowIso = now.toISOString();

  if (args.demo) {
    const snapshot = createDemoSnapshot(now);
    const history = createDemoHistory(now);
    const cardPngBuf = await renderQuotaCardPng(snapshot, { timeZone, now }).catch(() => null);
    writePublishedArtifacts({ dataDir, snapshot, history, notifyState: {}, passphrase, cardPngBuf });
    console.log(`[collect] Demo dataset generated in ${dataDir} (encrypted=${Boolean(passphrase)}, cardPng=${Boolean(cardPngBuf)})`);
    return;
  }

  const { previousSnapshot, previousHistory, notifyState } = loadPreviousData(dataDir, passphrase);
  const prevAgy = previousSnapshot?.providers?.find((p) => p.id === "antigravity") || null;

  // Load private mobile push configuration (VAPID keypair + Web Push / Bark / ntfy)
  let { config: pushConfig, changed: pushConfigChanged } = loadPushConfig({
    env: process.env,
    dataDir,
    passphrase,
  });

  // Merge mobile settings update dispatched via `repository_dispatch: update-push-config`
  let effectiveMode = args.mode;
  const pushUpdateFile = (process.env.PUSH_CONFIG_UPDATE_FILE || "").trim();
  let pushUpdateRaw = (process.env.PUSH_CONFIG_UPDATE_JSON || "").trim();
  if (!pushUpdateRaw && pushUpdateFile && fs.existsSync(pushUpdateFile)) {
    pushUpdateRaw = fs.readFileSync(pushUpdateFile, "utf8").trim();
  }
  if (pushUpdateRaw && pushUpdateRaw !== "null" && pushUpdateRaw !== "{}") {
    try {
      const parsedUpdate = JSON.parse(pushUpdateRaw);
      const merged = applyPushConfigUpdate(pushConfig, parsedUpdate, { passphrase, now });
      pushConfig = merged.config;
      if (merged.changed) pushConfigChanged = true;
      if (merged.testPush) effectiveMode = "test";
      console.log(
        `[collect] Applied mobile push config update (enabled=${pushConfig.enabled}, hours=${pushConfig.digestHours.join(",")}, testPush=${merged.testPush}).`,
      );
    } catch (err) {
      console.error(`[collect] Failed to apply mobile push config update: ${err.message}`);
    }
  }

  console.log(`[collect] Starting quota collection at ${nowIso}...`);

  const [codexRes, agyRes, geminiWebRes, geminiApiRes] = await Promise.all([
    collectCodex({ env: process.env }),
    collectAntigravity({ env: process.env, previousProvider: prevAgy }),
    collectGeminiWeb({ env: process.env }),
    collectGeminiApi({ env: process.env, now }),
  ]);

  const providers = [codexRes.result, agyRes, geminiWebRes, geminiApiRes];

  const anyConfigured = providers.some((p) => p.status !== "unconfigured");
  let snapshot;
  let history;

  if (!anyConfigured && !previousSnapshot && effectiveMode !== "test") {
    console.log("[collect] No provider secrets configured yet — keeping live demo preview mode.");
    snapshot = createDemoSnapshot(now);
    history = createDemoHistory(now);
  } else {
    snapshot = {
      schemaVersion: SCHEMA_VERSION,
      demo: false,
      generatedAt: nowIso,
      pollIntervalMinutes: Number(process.env.POLL_INTERVAL_MINUTES) || 15,
      providers,
      summary: buildSummary(providers, now),
      notifications: null,
    };
    history = appendHistoryPoint(previousHistory, providers, nowIso);
  }

  if (codexRes.rotatedSecret && args.rotatedSecretFile) {
    fs.writeFileSync(args.rotatedSecretFile, JSON.stringify(codexRes.rotatedSecret), { mode: 0o600 });
    console.log(`[collect] Codex OAuth token refreshed; staged secret update for ${codexRes.rotatedSecret.name}.`);
  }

  let cardPngBuf = null;
  try {
    cardPngBuf = await renderQuotaCardPng(snapshot, { timeZone: pushConfig.timeZone || timeZone, now });
    if (cardPngBuf) {
      console.log(`[collect] Rendered Retina PNG card (${cardPngBuf.length} bytes).`);
    }
  } catch (err) {
    console.warn(`[collect] PNG card render skipped: ${err.message}`);
  }

  const notifyResult = await dispatchNotifications({
    snapshot,
    previousSnapshot,
    state: notifyState,
    env: process.env,
    pushConfig,
    now,
    mode: effectiveMode,
    cardPngBase64: cardPngBuf ? cardPngBuf.toString("base64") : null,
  });

  if (notifyResult.expiredWebPushEndpoints?.length > 0) {
    const expiredSet = new Set(notifyResult.expiredWebPushEndpoints);
    pushConfig = {
      ...pushConfig,
      webPushSubscriptions: (pushConfig.webPushSubscriptions || []).filter((s) => !expiredSet.has(s.endpoint)),
    };
    pushConfigChanged = true;
    console.log(`[collect] Pruned ${expiredSet.size} expired Web Push subscription(s).`);
  }

  if (pushConfigChanged && args.pushConfigSecretFile) {
    fs.writeFileSync(
      args.pushConfigSecretFile,
      JSON.stringify({ name: "MOBILE_PUSH_CONFIG", value: JSON.stringify(pushConfig) }),
      { mode: 0o600 },
    );
    console.log("[collect] Staged encrypted MOBILE_PUSH_CONFIG secret update.");
  }

  snapshot.notifications = notifyResult.summary;
  const pushMeta = toPublicPushMeta(pushConfig);
  const encryptedPushFallback =
    passphrase && !process.env.MOBILE_PUSH_CONFIG ? encryptJsonPayload(pushConfig, passphrase) : null;

  writePublishedArtifacts({
    dataDir,
    snapshot,
    history,
    notifyState: notifyResult.nextState,
    passphrase,
    cardPngBuf,
    pushMeta,
    encryptedPushConfigFallback: encryptedPushFallback,
  });

  for (const p of providers) {
    const winSummary = (p.windows || [])
      .map((w) => `${w.label}:${w.remainingPercent != null ? `${w.remainingPercent}%` : "N/A"}`)
      .join(", ");
    console.log(`[collect] ${p.id}: status=${p.status} (${winSummary || p.message || "no windows"})`);
  }

  if (notifyResult.sent) {
    console.log(
      `[notify] Sent ${notifyResult.events.length} event(s):`,
      notifyResult.deliveryResults.map((r) => `${r.channel}=${r.ok ? "OK" : `FAIL(${r.detail})`}`).join(", "),
    );
  } else {
    console.log(`[notify] No notification dispatched (events=${notifyResult.events.length}, channels=${notifyResult.summary.configuredChannels.length})`);
  }
}

main().catch((err) => {
  console.error("[collect] Fatal error:", err);
  process.exit(1);
});
