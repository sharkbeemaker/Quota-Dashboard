/**
 * Generates realistic, relative-time demo snapshot and 24-hour history data
 * used for local development and first-time GitHub Pages deployment before secrets are added.
 */

import { SCHEMA_VERSION, buildSummary, createProviderResult, createQuotaWindow } from "./schema.mjs";
import { getNextPacificMidnight } from "./time.mjs";

export function createDemoSnapshot(now = new Date()) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const inMinutes = (m) => new Date(nowMs + m * 60000).toISOString();
  const inHours = (h) => new Date(nowMs + h * 3600000).toISOString();
  const pacificResetIso = getNextPacificMidnight(now).toISOString();

  const providers = [
    createProviderResult({
      id: "codex",
      name: "OpenAI Codex",
      category: "coding-agent",
      status: "ok",
      source: "demo",
      plan: "Plus",
      fetchedAt: nowIso,
      windows: [
        createQuotaWindow({
          id: "codex-primary",
          label: "5 小时窗口",
          group: "核心配额",
          remainingPercent: 62,
          resetsAt: inMinutes(134),
          windowSeconds: 18000,
        }),
        createQuotaWindow({
          id: "codex-secondary",
          label: "7 天周额度",
          group: "核心配额",
          remainingPercent: 44,
          resetsAt: inHours(78.5),
          windowSeconds: 604800,
        }),
        createQuotaWindow({
          id: "codex-spark-primary",
          label: "Codex Spark · 5 小时窗口",
          group: "扩展模型",
          remainingPercent: 88,
          resetsAt: inMinutes(212),
          windowSeconds: 18000,
        }),
      ],
      extras: {
        credits: { hasCredits: true, unlimited: false, balance: 12.5 },
        resetCreditsCount: 1,
      },
    }),

    createProviderResult({
      id: "antigravity",
      name: "Google Antigravity",
      category: "coding-agent",
      status: "ok",
      source: "demo",
      plan: "Google AI Pro",
      fetchedAt: nowIso,
      windows: [
        createQuotaWindow({
          id: "agy-gemini-5h",
          label: "Gemini · 5 小时窗口",
          group: "Gemini 模型组",
          remainingPercent: 28,
          resetsAt: inMinutes(47),
          windowSeconds: 18000,
        }),
        createQuotaWindow({
          id: "agy-gemini-weekly",
          label: "Gemini · 7 天周额度",
          group: "Gemini 模型组",
          remainingPercent: 71,
          resetsAt: inHours(116),
          windowSeconds: 604800,
        }),
        createQuotaWindow({
          id: "agy-partner-5h",
          label: "Claude / GPT · 5 小时窗口",
          group: "第三方模型组",
          remainingPercent: 80,
          resetsAt: inMinutes(185),
          windowSeconds: 18000,
        }),
        createQuotaWindow({
          id: "agy-partner-weekly",
          label: "Claude / GPT · 7 天周额度",
          group: "第三方模型组",
          remainingPercent: 56,
          resetsAt: inHours(92),
          windowSeconds: 604800,
        }),
      ],
    }),

    createProviderResult({
      id: "gemini-web",
      name: "Gemini App 网页端",
      category: "web-agent",
      status: "ok",
      source: "demo",
      plan: "Google AI Pro",
      fetchedAt: nowIso,
      windows: [
        createQuotaWindow({
          id: "gemini-web-5h",
          label: "5 小时窗口",
          group: "Gemini App",
          remainingPercent: 84,
          resetsAt: inMinutes(246),
          windowSeconds: 18000,
        }),
        createQuotaWindow({
          id: "gemini-web-weekly",
          label: "7 天周额度",
          group: "Gemini App",
          remainingPercent: 67,
          resetsAt: inHours(102),
          windowSeconds: 604800,
        }),
      ],
    }),

    createProviderResult({
      id: "gemini-api",
      name: "Gemini API / AI Studio",
      category: "developer-api",
      status: "ok",
      source: "demo",
      plan: "AI Studio Free",
      fetchedAt: nowIso,
      windows: [
        createQuotaWindow({
          id: "gemini-api-rpd",
          label: "每日请求配额 (RPD)",
          group: "AI Studio 项目配额",
          remainingPercent: 76.4,
          usedCount: 59,
          limitCount: 250,
          unit: "次请求",
          resetsAt: pacificResetIso,
          windowSeconds: 86400,
          resetDescription: "太平洋时间 00:00 每日重置",
        }),
      ],
      extras: {
        keyHealthy: true,
        availableModelsCount: 14,
        rpmLimit: 15,
        resetTimezone: "America/Los_Angeles (00:00 PT)",
      },
    }),
  ];

  return {
    schemaVersion: SCHEMA_VERSION,
    demo: true,
    generatedAt: nowIso,
    pollIntervalMinutes: 15,
    providers,
    summary: buildSummary(providers, now),
    notifications: {
      configuredChannels: ["OneBot / NapCat (示例)", "Qmsg 酱 (示例)"],
      lastSentAt: new Date(nowMs - 42 * 60000).toISOString(),
      lastEvents: ["示例数据：配置 GitHub Secrets 后自动切换为真实云端采集"],
      lastSuccess: true,
    },
  };
}

export function createDemoHistory(now = new Date()) {
  const nowMs = now.getTime();
  const points = [];
  // 24 hours of 30-minute intervals (48 points) showing realistic burn & reset sawtooth
  const steps = 48;
  for (let i = steps; i >= 0; i--) {
    const t = new Date(nowMs - i * 30 * 60000);
    const idx = steps - i;

    // Codex 5h sawtooth: resets around step 18 and 38
    const codexPhase = idx < 18 ? 92 - idx * 4.2 : idx < 38 ? 100 - (idx - 18) * 3.8 : 100 - (idx - 38) * 3.8;
    // Antigravity Gemini 5h sawtooth: resets around step 24
    const agyPhase = idx < 24 ? 85 - idx * 3.1 : 100 - (idx - 24) * 3.0;
    // Gemini Web steady gentle decline
    const webPhase = idx < 32 ? 96 - idx * 1.4 : 100 - (idx - 32) * 1.0;
    // Gemini API daily burn
    const apiPhase = Math.max(76.4, 100 - idx * 0.49);

    points.push({
      t: t.toISOString(),
      v: {
        codex: Math.max(4, Math.min(100, Math.round(codexPhase * 10) / 10)),
        antigravity: Math.max(8, Math.min(100, Math.round(agyPhase * 10) / 10)),
        "gemini-web": Math.max(20, Math.min(100, Math.round(webPhase * 10) / 10)),
        "gemini-api": Math.max(10, Math.min(100, Math.round(apiPhase * 10) / 10)),
      },
    });
  }
  return { schemaVersion: SCHEMA_VERSION, demo: true, points };
}
