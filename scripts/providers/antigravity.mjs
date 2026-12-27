/**
 * Google Antigravity quota collector.
 *
 * Uses only documented, ToS-compliant Antigravity CLI interfaces (`agy usage --json` / statusLine snapshots).
 * Supported sources in GitHub Actions (priority order):
 *   1. Fresh snapshot JSON passed via ANTIGRAVITY_SNAPSHOT_JSON (e.g., repository_dispatch or workflow_dispatch)
 *   2. Live `agy usage --json` execution if `agy` CLI is installed and authenticated in the runner
 *   3. Preserved previous snapshot from `quota-data` branch (keeps live countdowns running between dispatches)
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createProviderResult, createQuotaWindow } from "../lib/schema.mjs";
import { toIsoOrNull } from "../lib/time.mjs";

const execFileAsync = promisify(execFile);

function decodeJsonOrBase64(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));
    } catch {
      return null;
    }
  }
}

function inferWindowSeconds(windowHint, displayName, bucketId) {
  const combined = `${windowHint || ""} ${displayName || ""} ${bucketId || ""}`.toLowerCase();
  if (
    combined.includes("5h") ||
    combined.includes("5-hour") ||
    combined.includes("five_hour") ||
    combined.includes("five hour") ||
    combined.includes("5 hour")
  ) {
    return 18000;
  }
  if (combined.includes("week") || combined.includes("7d") || combined.includes("7-day")) {
    return 604800;
  }
  if (combined.includes("month") || combined.includes("30d")) {
    return 2592000;
  }
  if (combined.includes("day") || combined.includes("24h")) {
    return 86400;
  }
  return null;
}

function normalizeGroupName(groupName) {
  const g = (groupName || "").trim();
  if (/^gemini\s+models?$/i.test(g)) return "Gemini";
  if (/^claude\s+and\s+gpt\s+models?$/i.test(g)) return "Claude / GPT";
  return g;
}

function formatBucketLabel(groupName, bucketName, windowHint) {
  const g = normalizeGroupName(groupName);
  const b = (bucketName || "").trim();
  const w = (windowHint || "").trim();

  // Map common English CLI bucket titles to concise Chinese
  let normalizedB = b
    .replace(/\bfive[- ]?hour(?:s)?(?:\s+limit)?(?:\s+remaining)?\b/i, "5 小时窗口")
    .replace(/\b5[- ]?hour(?:s)?(?:\s+limit)?(?:\s+remaining)?\b/i, "5 小时窗口")
    .replace(/\bweekly(?:\s+limit)?(?:\s+remaining)?\b/i, "7 天周额度")
    .replace(/\bdaily(?:\s+limit)?(?:\s+remaining)?\b/i, "每日额度")
    .replace(/\blimit\s+remaining\b/gi, "")
    .replace(/\bremaining\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (g && normalizedB && !normalizedB.toLowerCase().includes(g.toLowerCase())) {
    return `${g} · ${normalizedB}`;
  }
  if (normalizedB) return normalizedB;
  if (g && w) return `${g} · ${w}`;
  return g || "配额窗口";
}

/**
 * Parse documented `agy usage --json` or `agy -p "/usage" --output-format json` payload.
 * Supports both snake_case and camelCase keys and nested/direct groups shapes.
 */
export function parseAntigravityUsagePayload(raw) {
  const data = typeof raw === "string" ? decodeJsonOrBase64(raw) : raw;
  if (!data || typeof data !== "object") {
    throw new Error("Antigravity 额度 JSON 格式无效");
  }

  let payload = null;
  if (data.command && typeof data.command === "object") {
    const status = String(data.status || "").toUpperCase();
    if (status && status !== "SUCCESS") {
      throw new Error(`Antigravity CLI 返回异常状态: ${data.status}`);
    }
    if (data.command.name && data.command.name !== "usage") {
      throw new Error(`非预期的 CLI 命令输出: ${data.command.name}`);
    }
    payload = data.command.data;
  } else {
    payload = data.response || data.summary || data;
  }

  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  if (groups.length === 0) {
    throw new Error("Antigravity 输出中未找到有效的 quota groups");
  }

  const windows = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (!group || typeof group !== "object") continue;
    const rawGroupName = (group.displayName || group.display_name || group.name || `模型组 ${gi + 1}`).trim();
    const groupName = normalizeGroupName(rawGroupName);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const groupWindows = [];

    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi];
      if (!b || typeof b !== "object") continue;

      const bucketId = String(b.bucketId || b.bucket_id || b.id || `agy-${gi}-${bi}`).trim();
      const bucketName = String(b.displayName || b.display_name || b.name || bucketId).trim();
      const windowHint = b.window || null;

      let fraction =
        b.remainingFraction ??
        b.remaining_fraction ??
        b.remaining?.remainingFraction ??
        b.remaining?.remaining_fraction ??
        null;

      if (typeof fraction === "string") {
        const parsed = Number.parseFloat(fraction);
        fraction = Number.isFinite(parsed) ? parsed : null;
      }

      let remainingPercent = null;
      if (typeof fraction === "number" && Number.isFinite(fraction)) {
        // Antigravity returns 0.0 - 1.0 fraction; gracefully handle 0-100 if ever passed
        remainingPercent = fraction <= 1.0001 ? fraction * 100 : fraction;
      } else if (typeof (b.remainingPercent ?? b.remaining_percent) === "number") {
        remainingPercent = b.remainingPercent ?? b.remaining_percent;
      }

      const rawReset = b.resetTime ?? b.reset_time ?? b.resetsAt ?? b.resets_at ?? null;
      const resetsAt = toIsoOrNull(rawReset);

      groupWindows.push(
        createQuotaWindow({
          id: `agy-${bucketId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`,
          label: formatBucketLabel(rawGroupName, bucketName, windowHint),
          group: groupName,
          remainingPercent,
          resetsAt,
          windowSeconds: inferWindowSeconds(windowHint, bucketName, bucketId),
          resetDescription: b.description || null,
          disabled: Boolean(b.disabled),
        }),
      );
    }

    // Sort shorter windows (e.g. 5h) before longer windows (e.g. weekly) for consistent layout
    groupWindows.sort((a, b) => (a.windowSeconds || 9e9) - (b.windowSeconds || 9e9));
    windows.push(...groupWindows);
  }

  if (windows.length === 0) {
    throw new Error("Antigravity groups 中未包含可用额度桶");
  }

  const plan =
    data.plan ||
    payload.plan ||
    payload.planName ||
    payload.plan_name ||
    data.command?.data?.plan ||
    null;

  const capturedAt = toIsoOrNull(data.capturedAt || data.captured_at || data.updatedAt || data.updated_at);

  return {
    plan,
    windows,
    capturedAt,
    description: payload.description || null,
  };
}

async function tryRunAgyCli(env = process.env) {
  const agyBin = (env.ANTIGRAVITY_CLI_PATH || "agy").trim();
  const { stdout } = await execFileAsync(agyBin, ["usage", "--json"], {
    timeout: 45000,
    maxBuffer: 1024 * 1024,
    env: {
      ...env,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      BROWSER: "false",
    },
  });
  return stdout;
}

export async function collectAntigravity({
  env = process.env,
  previousProvider = null,
  runCli = tryRunAgyCli,
} = {}) {
  const nowIso = new Date().toISOString();

  // 1. Fresh snapshot from repository_dispatch / workflow_dispatch / secret
  if (env.ANTIGRAVITY_SNAPSHOT_JSON && env.ANTIGRAVITY_SNAPSHOT_JSON.trim()) {
    try {
      const parsed = parseAntigravityUsagePayload(env.ANTIGRAVITY_SNAPSHOT_JSON);
      return createProviderResult({
        id: "antigravity",
        name: "Google Antigravity",
        category: "coding-agent",
        status: "ok",
        source: "agy-snapshot",
        plan: parsed.plan,
        fetchedAt: parsed.capturedAt || nowIso,
        windows: parsed.windows,
        extras: parsed.description ? { note: parsed.description } : null,
      });
    } catch (err) {
      return createProviderResult({
        id: "antigravity",
        name: "Google Antigravity",
        category: "coding-agent",
        status: "error",
        source: "agy-snapshot",
        fetchedAt: nowIso,
        message: err.message || "Antigravity 快照解析失败",
      });
    }
  }

  // 2. Live `agy usage --json` in runner (e.g., if agy CLI is installed & authenticated in Actions / self-hosted runner)
  if (env.ANTIGRAVITY_CLI_ENABLED === "true" || env.ANTIGRAVITY_CLI_PATH) {
    try {
      const stdout = await runCli(env);
      const parsed = parseAntigravityUsagePayload(stdout);
      return createProviderResult({
        id: "antigravity",
        name: "Google Antigravity",
        category: "coding-agent",
        status: "ok",
        source: "agy-cli",
        plan: parsed.plan,
        fetchedAt: nowIso,
        windows: parsed.windows,
        extras: parsed.description ? { note: parsed.description } : null,
      });
    } catch (err) {
      // Fall back to previous snapshot if we have one, marking stale with diagnostic
      if (previousProvider && Array.isArray(previousProvider.windows) && previousProvider.windows.length > 0) {
        return createProviderResult({
          ...previousProvider,
          status: "stale",
          message: `本轮 agy CLI 采集失败（${err.code === "ENOENT" ? "未安装 agy" : err.message}），已保留上次快照`,
        });
      }
      return createProviderResult({
        id: "antigravity",
        name: "Google Antigravity",
        category: "coding-agent",
        status: "error",
        source: "agy-cli",
        fetchedAt: nowIso,
        message: err.code === "ENOENT" ? "运行环境中未找到 agy CLI" : err.message || "agy usage --json 执行失败",
      });
    }
  }

  // 3. Preserve previously dispatched snapshot (keeps live countdowns intact during cloud cron ticks)
  if (previousProvider && Array.isArray(previousProvider.windows) && previousProvider.windows.length > 0) {
    const prevMs = Date.parse(previousProvider.fetchedAt || "");
    const ageHours = Number.isFinite(prevMs) ? (Date.now() - prevMs) / 3600000 : 999;
    return createProviderResult({
      ...previousProvider,
      status: ageHours > 12 ? "stale" : "ok",
      message: ageHours > 12 ? "快照距今超过 12 小时，可通过本机一行命令或 statusLine 钩子同步最新 agy 额度" : previousProvider.message,
    });
  }

  return createProviderResult({
    id: "antigravity",
    name: "Google Antigravity",
    category: "coding-agent",
    status: "unconfigured",
    source: "agy-cli",
    fetchedAt: nowIso,
    setupHint:
      "Google Antigravity 官方仅支持通过 agy usage --json 查询额度（不支持第三方直接提取个人 OAuth 密钥）。可通过本机单行 webhook 推送 agy usage --json 至本仓库，或在自托管 Runner 启用 ANTIGRAVITY_CLI_ENABLED=true。",
  });
}
