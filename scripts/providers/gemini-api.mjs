/**
 * Gemini Developer API / Google AI Studio quota collector.
 *
 * RPD (Requests Per Day) quotas reset daily at Midnight Pacific Time (America/Los_Angeles 00:00, DST-aware).
 *
 * Supports two progressive levels of telemetry:
 *   1. Precision GCP Mode (GEMINI_API_GCP_SA_JSON + optional GEMINI_API_PROJECT_ID):
 *      Signs a Google Service Account JWT (pure Node.js crypto, zero dependencies) and queries:
 *        - Cloud Service Usage API (`consumerQuotaMetrics` for `generativelanguage.googleapis.com`)
 *        - Cloud Monitoring API (`serviceruntime.googleapis.com/api/request_count` since Pacific midnight)
 *      Yielding real daily request consumption, effective limits, and remaining percentage.
 *   2. Lightweight API Key Mode (GEMINI_API_KEY + optional GEMINI_API_TIER / GEMINI_API_DAILY_LIMIT):
 *      Performs a zero-token-cost GET /v1beta/models health check, discovers available Gemini models,
 *      and provides exact live countdown to Pacific Midnight RPD reset.
 */

import crypto from "node:crypto";
import { createProviderResult, createQuotaWindow } from "../lib/schema.mjs";
import { getCurrentPacificMidnight, getNextPacificMidnight } from "../lib/time.mjs";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GENERATIVE_LANG_SERVICE = "generativelanguage.googleapis.com";

const TIER_REFERENCE = {
  free: { label: "AI Studio Free", defaultRpd: 250, note: "免费层级（RPD 每日太平洋午夜重置）" },
  tier1: { label: "Paid Tier 1", defaultRpd: 10000, note: "付费 Tier 1" },
  tier2: { label: "Paid Tier 2", defaultRpd: 50000, note: "付费 Tier 2" },
  tier3: { label: "Paid Tier 3", defaultRpd: 100000, note: "付费 Tier 3" },
};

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

function base64UrlEncode(input) {
  return Buffer.from(input).toString("base64url");
}

function signServiceAccountJwt(sa, scopes) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: sa.token_uri || GOOGLE_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const unsigned = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(sa.private_key, "base64url");
  return `${unsigned}.${signature}`;
}

async function getGoogleAccessToken(sa, fetchImpl = fetch) {
  const assertion = signServiceAccountJwt(sa, [
    "https://www.googleapis.com/auth/monitoring.read",
    "https://www.googleapis.com/auth/cloud-platform.read-only",
  ]);

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetchImpl(sa.token_uri || GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Google Service Account 鉴权失败 (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!data?.access_token) {
    throw new Error("Google OAuth 返回缺少 access_token");
  }
  return data.access_token;
}

/**
 * Parse effective daily & per-minute quota limits from Service Usage consumerQuotaMetrics.
 */
export function parseServiceUsageQuotas(metricsPayload) {
  const metrics = Array.isArray(metricsPayload?.metrics) ? metricsPayload.metrics : [];
  let maxDailyLimit = null;
  let maxMinuteLimit = null;
  const perModelDaily = [];

  for (const metric of metrics) {
    const metricName = String(metric?.metric || "");
    if (!metricName.includes("generate_content") && !metricName.includes("request")) continue;

    const limits = Array.isArray(metric?.consumerQuotaLimits) ? metric.consumerQuotaLimits : [];
    for (const lim of limits) {
      const unit = String(lim?.unit || "");
      const buckets = Array.isArray(lim?.quotaBuckets) ? lim.quotaBuckets : [];
      for (const b of buckets) {
        const rawVal = Number(b?.effectiveLimit ?? b?.defaultLimit);
        if (!Number.isFinite(rawVal) || rawVal <= 0) continue;

        const modelDim = b?.dimensions?.model || b?.dimensions?.base_model || null;
        if (unit.includes("/d/")) {
          if (modelDim) {
            perModelDaily.push({ model: modelDim, limit: rawVal, metric: metricName });
          } else {
            maxDailyLimit = maxDailyLimit == null ? rawVal : Math.max(maxDailyLimit, rawVal);
          }
        } else if (unit.includes("/min/")) {
          if (!modelDim) {
            maxMinuteLimit = maxMinuteLimit == null ? rawVal : Math.max(maxMinuteLimit, rawVal);
          }
        }
      }
    }
  }

  return { maxDailyLimit, maxMinuteLimit, perModelDaily };
}

/**
 * Sum Cloud Monitoring timeSeries points for today's cumulative Gemini API request count.
 */
export function sumMonitoringRequestCount(tsPayload) {
  const series = Array.isArray(tsPayload?.timeSeries) ? tsPayload.timeSeries : [];
  let totalRequests = 0;
  let error429Count = 0;

  for (const s of series) {
    const code = String(s?.metric?.labels?.response_code || "");
    const points = Array.isArray(s?.points) ? s.points : [];
    let seriesSum = 0;
    for (const pt of points) {
      const val = Number(pt?.value?.int64Value ?? pt?.value?.doubleValue ?? 0);
      if (Number.isFinite(val)) seriesSum += val;
    }
    totalRequests += seriesSum;
    if (code === "429") error429Count += seriesSum;
  }

  return { totalRequests: Math.round(totalRequests), error429Count: Math.round(error429Count) };
}

async function fetchGcpQuotaAndUsage(sa, projectId, now, fetchImpl = fetch) {
  const accessToken = await getGoogleAccessToken(sa, fetchImpl);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const dayStart = getCurrentPacificMidnight(now);
  const endIso = now.toISOString();
  const startIso = dayStart.toISOString();

  // 1. Fetch effective limits from Service Usage API (best-effort)
  let limits = { maxDailyLimit: null, maxMinuteLimit: null, perModelDaily: [] };
  try {
    const suUrl = `https://serviceusage.googleapis.com/v1beta1/projects/${encodeURIComponent(projectId)}/services/${GENERATIVE_LANG_SERVICE}/consumerQuotaMetrics?pageSize=100`;
    const suRes = await fetchImpl(suUrl, { headers, signal: AbortSignal.timeout(15000) });
    if (suRes.ok) {
      limits = parseServiceUsageQuotas(await suRes.json());
    }
  } catch {
    // Non-fatal; Monitoring API can still supply usage count
  }

  // 2. Fetch request count since Pacific midnight from Cloud Monitoring API
  const filter = `metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.labels.service="${GENERATIVE_LANG_SERVICE}"`;
  const monParams = new URLSearchParams({
    filter,
    "interval.startTime": startIso,
    "interval.endTime": endIso,
    "aggregation.alignmentPeriod": "3600s",
    "aggregation.perSeriesAligner": "ALIGN_SUM",
  });
  const monUrl = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries?${monParams.toString()}`;
  const monRes = await fetchImpl(monUrl, { headers, signal: AbortSignal.timeout(15000) });
  if (!monRes.ok) {
    throw new Error(`Cloud Monitoring 查询失败 (HTTP ${monRes.status})，请确认服务账号已授予 Monitoring Viewer 权限`);
  }
  const usage = sumMonitoringRequestCount(await monRes.json());

  return { limits, usage };
}

async function probeApiKeyModels(apiKey, fetchImpl = fetch) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });

  if (res.status === 400 || res.status === 401 || res.status === 403) {
    const err = new Error(`GEMINI_API_KEY 无效或无权限 (HTTP ${res.status})`);
    err.isAuthFailure = true;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("Gemini API Key 当前触发速率限制 (HTTP 429)");
    err.isRateLimit = true;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`Gemini API 探测返回 HTTP ${res.status}`);
  }

  const data = await res.json();
  const models = Array.isArray(data?.models) ? data.models : [];
  const geminiModels = models
    .map((m) => String(m?.name || "").replace(/^models\//, ""))
    .filter((name) => name.startsWith("gemini-"));

  return {
    totalModels: models.length,
    geminiModelsCount: geminiModels.length,
    featuredModels: geminiModels.slice(0, 4),
  };
}

export async function collectGeminiApi({ env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const nowIso = now.toISOString();
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  const rawSa = (env.GEMINI_API_GCP_SA_JSON || "").trim();
  const tierKey = (env.GEMINI_API_TIER || "free").trim().toLowerCase();
  const tierInfo = TIER_REFERENCE[tierKey] || TIER_REFERENCE.free;
  const customDailyLimit = Number(env.GEMINI_API_DAILY_LIMIT);

  if (!apiKey && !rawSa) {
    return createProviderResult({
      id: "gemini-api",
      name: "Gemini API / AI Studio",
      category: "developer-api",
      status: "unconfigured",
      source: "ai-studio",
      fetchedAt: nowIso,
      setupHint:
        "配置 GEMINI_API_KEY（检测连通性与每日太平洋午夜 RPD 重置倒计时）；如需精确已用次数与剩余百分比，可补充只读 GCP 服务账号 GEMINI_API_GCP_SA_JSON。",
    });
  }

  const nextResetIso = getNextPacificMidnight(now).toISOString();
  const windows = [];
  const extras = {
    resetTimezone: "America/Los_Angeles (00:00 PT)",
  };

  let source = "api-key-probe";
  let keyProbeError = null;

  try {
    // Optional zero-cost API key probe
    if (apiKey) {
      try {
        const probe = await probeApiKeyModels(apiKey, fetchImpl);
        extras.keyHealthy = true;
        extras.availableModelsCount = probe.geminiModelsCount;
        extras.featuredModels = probe.featuredModels;
      } catch (err) {
        if (!rawSa) throw err;
        keyProbeError = err.message;
        extras.keyHealthy = false;
      }
    }

    // Precision GCP Monitoring + Service Usage mode
    if (rawSa) {
      const sa = decodeJsonOrBase64(rawSa);
      if (!sa || !sa.client_email || !sa.private_key) {
        throw new Error("GEMINI_API_GCP_SA_JSON 格式无效（缺少 client_email 或 private_key）");
      }
      const projectId = (env.GEMINI_API_PROJECT_ID || sa.project_id || "").trim();
      if (!projectId) {
        throw new Error("未指定 GEMINI_API_PROJECT_ID 且服务账号 JSON 中不含 project_id");
      }

      source = "gcp-monitoring";
      const { limits, usage } = await fetchGcpQuotaAndUsage(sa, projectId, now, fetchImpl);

      const effectiveDailyLimit =
        (Number.isFinite(customDailyLimit) && customDailyLimit > 0 ? customDailyLimit : null) ||
        limits.maxDailyLimit ||
        tierInfo.defaultRpd;

      const remainingPercent = Math.max(0, Math.min(100, ((effectiveDailyLimit - usage.totalRequests) / effectiveDailyLimit) * 100));

      windows.push(
        createQuotaWindow({
          id: "gemini-api-rpd",
          label: "每日请求配额 (RPD)",
          group: "AI Studio 项目配额",
          remainingPercent,
          usedCount: usage.totalRequests,
          limitCount: effectiveDailyLimit,
          unit: "次请求",
          resetsAt: nextResetIso,
          windowSeconds: 86400,
          resetDescription: "太平洋时间 00:00 每日重置",
        }),
      );

      if (limits.maxMinuteLimit) {
        extras.rpmLimit = limits.maxMinuteLimit;
      }
      if (usage.error429Count > 0) {
        extras.rateLimitHitsToday = usage.error429Count;
      }
      if (limits.perModelDaily.length > 0) {
        extras.discoveredModelLimits = limits.perModelDaily.slice(0, 5);
      }
    } else {
      // Lightweight mode: show healthy key status + exact Pacific Midnight reset window
      const refLimit =
        Number.isFinite(customDailyLimit) && customDailyLimit > 0 ? customDailyLimit : tierInfo.defaultRpd;
      windows.push(
        createQuotaWindow({
          id: "gemini-api-rpd-clock",
          label: "每日配额重置周期 (RPD)",
          group: tierInfo.label,
          remainingPercent: null,
          limitCount: refLimit,
          unit: "次/日 (参考上限)",
          resetsAt: nextResetIso,
          windowSeconds: 86400,
          resetDescription: "Google AI Studio 不向纯 API Key 暴露已用次数，配置只读 GCP 服务账号可解锁精确百分比",
        }),
      );
    }

    return createProviderResult({
      id: "gemini-api",
      name: "Gemini API / AI Studio",
      category: "developer-api",
      status: "ok",
      source,
      plan: tierInfo.label,
      fetchedAt: nowIso,
      windows,
      extras,
      message: keyProbeError,
    });
  } catch (err) {
    const status = err.isAuthFailure ? "auth_expired" : err.isRateLimit ? "rate_limited" : "error";
    return createProviderResult({
      id: "gemini-api",
      name: "Gemini API / AI Studio",
      category: "developer-api",
      status,
      source,
      plan: tierInfo.label,
      fetchedAt: nowIso,
      windows: [
        createQuotaWindow({
          id: "gemini-api-rpd-clock",
          label: "每日配额重置倒计时 (RPD)",
          group: tierInfo.label,
          remainingPercent: null,
          resetsAt: nextResetIso,
          windowSeconds: 86400,
        }),
      ],
      message: err.message || "Gemini API 查询失败",
    });
  }
}
