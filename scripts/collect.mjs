#!/usr/bin/env node
/**
 * Main cloud quota collection & notification orchestrator.
 *
 * Usage:
 *   node scripts/collect.mjs [--data-dir data] [--mode smart|digest|test] [--demo] [--rotated-secret-file /tmp/rotated.json]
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

const MAX_HISTORY_POINTS = 672; // 7 days @ 15-min intervals

function parseArgs(argv) {
  const args = {
    dataDir: "data",
    mode: process.env.NOTIFY_MODE || "smart",
    demo: false,
    rotatedSecretFile: process.env.ROTATED_SECRET_FILE || "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir" && argv[i + 1]) args.dataDir = argv[++i];
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--demo") args.demo = true;
    else if (a === "--rotated-secret-file" && argv[i + 1]) args.rotatedSecretFile = argv[++i];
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

function writePublishedArtifacts({ dataDir, snapshot, history, notifyState, passphrase, cardPngBuf = null }) {
  fs.mkdirSync(dataDir, { recursive: true });

  const meta = {
    schemaVersion: SCHEMA_VERSION,
    encrypted: Boolean(passphrase),
    demo: Boolean(snapshot.demo),
    hasCardImage: Boolean(cardPngBuf),
    generatedAt: snapshot.generatedAt,
    configuredCount: snapshot.summary?.configuredCount ?? 0,
  };

  fs.writeFileSync(path.join(dataDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(dataDir, "notify-state.json"), JSON.stringify(notifyState, null, 2) + "\n", "utf8");

  if (passphrase) {
    const encQuota = encryptJsonPayload(snapshot, passphrase);
    const encHistory = encryptJsonPayload(history, passphrase);
    fs.writeFileSync(path.join(dataDir, "quota.enc.json"), JSON.stringify(encQuota) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "history.enc.json"), JSON.stringify(encHistory) + "\n", "utf8");
    if (cardPngBuf) {
      const encCard = encryptJsonPayload({ mime: "image/png", base64: cardPngBuf.toString("base64") }, passphrase);
      fs.writeFileSync(path.join(dataDir, "status-card.enc.json"), JSON.stringify(encCard) + "\n", "utf8");
    }
    // Ensure plaintext files are removed if switching from plaintext to encrypted mode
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

  console.log(`[collect] Starting quota collection at ${nowIso}...`);

  const [codexRes, agyRes, geminiWebRes, geminiApiRes] = await Promise.all([
    collectCodex({ env: process.env }),
    collectAntigravity({ env: process.env, previousProvider: prevAgy }),
    collectGeminiWeb({ env: process.env }),
    collectGeminiApi({ env: process.env, now }),
  ]);

  const providers = [codexRes.result, agyRes, geminiWebRes, geminiApiRes];

  // If zero providers are configured AND no real previous snapshot exists, generate demo preview with setup hints
  const anyConfigured = providers.some((p) => p.status !== "unconfigured");
  let snapshot;
  let history;

  if (!anyConfigured && !previousSnapshot && args.mode !== "test") {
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

  // Handle rotated OAuth secret (written strictly outside git repo if requested by workflow)
  if (codexRes.rotatedSecret && args.rotatedSecretFile) {
    fs.writeFileSync(args.rotatedSecretFile, JSON.stringify(codexRes.rotatedSecret), { mode: 0o600 });
    console.log(`[collect] Codex OAuth token refreshed; staged secret update for ${codexRes.rotatedSecret.name}.`);
  }

  // Render Retina PNG telemetry card for NapCatQQ / OneBot image push & Pages preview
  let cardPngBuf = null;
  try {
    cardPngBuf = await renderQuotaCardPng(snapshot, { timeZone, now });
    if (cardPngBuf) {
      console.log(`[collect] Rendered Retina PNG card (${cardPngBuf.length} bytes).`);
    }
  } catch (err) {
    console.warn(`[collect] PNG card render skipped: ${err.message}`);
  }

  // Evaluate and send QQ notifications
  const notifyResult = await dispatchNotifications({
    snapshot,
    previousSnapshot,
    state: notifyState,
    env: process.env,
    now,
    mode: args.mode,
    cardPngBase64: cardPngBuf ? cardPngBuf.toString("base64") : null,
  });

  snapshot.notifications = notifyResult.summary;

  writePublishedArtifacts({
    dataDir,
    snapshot,
    history,
    notifyState: notifyResult.nextState,
    passphrase,
    cardPngBuf,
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
