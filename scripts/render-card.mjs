/**
 * Zero-dependency Retina PNG Quota Card renderer for NapCatQQ / OneBot image push.
 *
 * Uses headless Chrome / Chromium / Edge (preinstalled on GitHub Actions ubuntu-latest and Windows 10/11)
 * to render an ultra-crisp 2x Retina PNG telemetry card matching the Quota Pulse aesthetic.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { formatDurationZh, formatTimeInZone, parseIsoDate } from "./lib/time.mjs";

const execFileAsync = promisify(execFile);

const PROVIDER_COLORS = {
  codex: "#E2E8F0",
  antigravity: "#2DD4BF",
  "gemini-web": "#60A5FA",
  "gemini-api": "#FB923C",
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getTone(rem) {
  if (rem == null) return { fg: "#9CA3AF", bar: "#64748B", bg: "rgba(148,163,184,0.14)" };
  if (rem <= 15) return { fg: "#F87171", bar: "#EF4444", bg: "rgba(248,113,113,0.16)" };
  if (rem <= 35) return { fg: "#FBBF24", bar: "#F59E0B", bg: "rgba(251,191,36,0.16)" };
  return { fg: "#34D399", bar: "#22C55E", bg: "rgba(52,211,153,0.16)" };
}

function shortPlan(plan) {
  if (!plan) return "";
  return String(plan)
    .replace(/^Google AI /i, "")
    .replace(/^AI Studio /i, "")
    .trim();
}

function computeIdealPercent(win, nowMs) {
  if (!win.resetsAt || !win.windowSeconds || win.remainingPercent == null) return null;
  const resetMs = Date.parse(win.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const ratio = Math.max(0, Math.min(1, (resetMs - nowMs) / (win.windowSeconds * 1000)));
  return Math.round(ratio * 100);
}

function cleanWindowLabel(label) {
  return String(label || "")
    .replace(/Gemini\s+Models\s*·\s*/i, "Gemini · ")
    .replace(/Claude\s+and\s+GPT\s+models\s*·\s*/i, "Claude / GPT · ")
    .replace(/Five Hour Limit Remaining/i, "5 小时窗口")
    .replace(/Weekly Limit Remaining/i, "7 天周额度")
    .replace(/7 天周额度 Limit Remaining/i, "7 天周额度")
    .trim();
}

export function findHeadlessBrowser({ platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  const envBin = (env.QUOTA_CHROME_BIN || env.CHROME_BIN || "").trim();
  if (envBin && existsSync(envBin)) return envBin;

  const candidates =
    platform === "win32"
      ? [
          path.join(env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
          path.join(env.PROGRAMFILES || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
          path.join(env.PROGRAMFILES || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
        ]
      : platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
          ];

  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

/**
 * Generates self-contained dark-obsidian HTML + exact calculated viewport height for the PNG card.
 */
export function buildQuotaCardHtml(snapshot, { timeZone = "Asia/Shanghai", now = new Date() } = {}) {
  const nowMs = now.getTime();
  const activeProviders = (snapshot?.providers || []).filter((p) => p.status !== "unconfigured");

  // Find soonest reset across active windows
  let soonest = null;
  for (const p of activeProviders) {
    for (const w of p.windows || []) {
      if (w.disabled || !w.resetsAt) continue;
      const ms = Date.parse(w.resetsAt);
      if (Number.isFinite(ms) && ms > nowMs) {
        if (!soonest || ms < soonest.ms) {
          soonest = { provider: p.name, label: cleanWindowLabel(w.label), ms };
        }
      }
    }
  }

  let estimatedHeight = 96; // topbar + outer vertical padding

  const cardsHtml = activeProviders
    .map((p) => {
      const dotColor = PROVIDER_COLORS[p.id] || "#94A3B8";
      const planText = shortPlan(p.plan);
      const isOk = p.status === "ok" || p.status === "stale";
      const statusText = p.status === "ok" ? "在线" : p.status === "stale" ? "快照" : "异常";
      const statusBg = isOk ? "rgba(52,211,153,0.14)" : "rgba(248,113,113,0.16)";
      const statusFg = isOk ? "#34D399" : "#F87171";

      const visibleWindows = (p.windows || []).filter((w) => !w.disabled);
      // Card header (44px) + vertical padding (30px) + gap (14px)
      estimatedHeight += 88;

      let rowsHtml = "";
      if (!isOk && visibleWindows.length === 0) {
        estimatedHeight += 42;
        rowsHtml = `<div class="err-box">${escapeHtml(p.message || "采集异常")}</div>`;
      } else {
        rowsHtml = visibleWindows
          .map((w, idx) => {
            estimatedHeight += idx === 0 ? 58 : 66;
            const label = cleanWindowLabel(w.label);
            const rem = w.remainingPercent;
            const tone = getTone(rem);
            const barWidth = rem != null ? Math.max(0, Math.min(100, rem)) : 100;
            const pctText = rem != null ? `${rem}%` : "已连接";
            const countText =
              w.usedCount != null && w.limitCount != null
                ? `${w.usedCount} / ${w.limitCount}${w.unit ? ` ${w.unit}` : ""}`
                : w.limitCount != null
                  ? `上限 ${w.limitCount}${w.unit ? ` ${w.unit}` : ""}`
                  : "";

            const ideal = computeIdealPercent(w, nowMs);
            const paceTick =
              ideal != null
                ? `<div class="pace-tick" style="left:${ideal}%"></div>`
                : "";

            const resetDate = parseIsoDate(w.resetsAt);
            const distText = resetDate ? `距刷新 ${formatDurationZh(resetDate.getTime() - nowMs)}` : "无固定重置";
            const exactText = resetDate ? `${formatTimeInZone(resetDate, timeZone)} 刷新` : "";

            return `
              <div class="win-row${idx > 0 ? " has-border" : ""}">
                <div class="win-top">
                  <span class="win-label">${escapeHtml(label)}</span>
                  <div class="win-right">
                    ${countText ? `<span class="win-count">${escapeHtml(countText)}</span>` : ""}
                    <span class="win-pct" style="color:${tone.fg}">${escapeHtml(pctText)}</span>
                  </div>
                </div>
                <div class="bar-track">
                  <div class="bar-fill" style="width:${barWidth}%;background:${tone.bar}"></div>
                  ${paceTick}
                </div>
                <div class="win-sub">
                  <span>${escapeHtml(distText)}</span>
                  <span class="mono">${escapeHtml(exactText)}</span>
                </div>
              </div>
            `;
          })
          .join("");
      }

      return `
        <section class="card">
          <div class="card-head">
            <div class="card-title">
              <span class="dot" style="background:${dotColor}"></span>
              <span class="name">${escapeHtml(p.name)}</span>
              ${planText ? `<span class="plan">${escapeHtml(planText)}</span>` : ""}
            </div>
            <span class="pill" style="background:${statusBg};color:${statusFg}">${statusText}</span>
          </div>
          <div class="win-list">${rowsHtml}</div>
        </section>
      `;
    })
    .join("");

  const syncTime = formatTimeInZone(snapshot?.generatedAt || now, timeZone);
  const soonestChip = soonest
    ? `下波刷新 · ${formatDurationZh(soonest.ms - nowMs)}`
    : `同步于 ${syncTime}`;

  const height = Math.max(260, estimatedHeight + 16);

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 560px;
    background: #0E1013;
    color: #F1F3F5;
    font-family: "Noto Sans CJK SC", "WenQuanYi Zen Hei", "Microsoft YaHei", "PingFang SC", -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    padding: 20px 20px 22px;
    display: flex;
    flex-direction: column;
    gap: 13px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 2px 4px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-title {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #F8FAFC;
  }
  .header-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #9CA3AF;
    font-variant-numeric: tabular-nums;
  }
  .chip {
    padding: 4px 10px;
    border-radius: 999px;
    background: #1B1F26;
    border: 1px solid rgba(255,255,255,0.08);
    color: #E2E8F0;
    font-size: 11.5px;
    font-weight: 600;
  }
  .card {
    background: #16191E;
    border: 1px solid rgba(255,255,255,0.08);
    border-radius: 14px;
    padding: 15px 17px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 11px;
  }
  .card-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .name {
    font-size: 15px;
    font-weight: 700;
    color: #F1F3F5;
  }
  .plan {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 5px;
    background: #222730;
    color: #A8B0BD;
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
  }
  .win-list {
    display: flex;
    flex-direction: column;
  }
  .win-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .win-row.has-border {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid rgba(255,255,255,0.06);
  }
  .win-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .win-label {
    font-size: 13px;
    font-weight: 600;
    color: #E5E7EB;
  }
  .win-right {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .win-count {
    font-size: 11.5px;
    color: #9CA3AF;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .win-pct {
    font-size: 16px;
    font-weight: 700;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-variant-numeric: tabular-nums;
  }
  .bar-track {
    position: relative;
    height: 8px;
    width: 100%;
    border-radius: 999px;
    background: #232831;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
  }
  .pace-tick {
    position: absolute;
    top: -2.5px;
    bottom: -2.5px;
    width: 2px;
    background: rgba(248,250,252,0.55);
    border-radius: 2px;
  }
  .win-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    color: #9CA3AF;
    font-variant-numeric: tabular-nums;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .err-box {
    font-size: 12px;
    color: #F87171;
    background: rgba(248,113,113,0.12);
    padding: 9px 11px;
    border-radius: 8px;
  }
</style>
</head>
<body>
  <div class="wrap">
    <header class="header">
      <div class="brand">
        <svg width="24" height="24" viewBox="0 0 32 32" fill="none">
          <rect x="2" y="2" width="28" height="28" rx="8" stroke="#F1F3F5" stroke-width="2.2"/>
          <path d="M8 18h4l2.5-7 3.5 12 2.5-5H24" stroke="#34D399" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="brand-title">Quota Pulse</span>
      </div>
      <div class="header-meta">
        <span class="chip">${escapeHtml(soonestChip)}</span>
        <span class="mono">${escapeHtml(syncTime)}</span>
      </div>
    </header>
    ${cardsHtml}
  </div>
</body>
</html>`;

  return { html, width: 560, height };
}

/**
 * Renders the snapshot to a 2x Retina PNG Buffer via headless Chrome/Edge.
 * Returns Buffer on success, or null if no headless browser is available.
 */
export async function renderQuotaCardPng(snapshot, { outPath = null, timeZone = "Asia/Shanghai", now = new Date() } = {}) {
  const browserBin = findHeadlessBrowser();
  if (!browserBin) {
    return null;
  }

  const { html, width, height } = buildQuotaCardHtml(snapshot, { timeZone, now });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-card-"));
  const htmlPath = path.join(tmpDir, "card.html");
  const pngPath = outPath || path.join(tmpDir, "card.png");

  try {
    fs.writeFileSync(htmlPath, html, "utf8");
    const fileUrl = `file://${htmlPath.replace(/\\/g, "/")}`;

    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--force-device-scale-factor=2",
      `--window-size=${width},${height}`,
      `--screenshot=${pngPath}`,
      fileUrl,
    ];

    await execFileAsync(browserBin, args, {
      timeout: 30000,
      windowsHide: true,
    });

    if (!fs.existsSync(pngPath)) return null;
    const buf = fs.readFileSync(pngPath);
    return buf;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
