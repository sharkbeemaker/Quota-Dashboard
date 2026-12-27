/**
 * OpenAI Codex quota collector (GitHub Actions cloud-ready).
 *
 * Supported Secrets / Environment Variables:
 *   - CODEX_AUTH_JSON: Raw JSON or base64-encoded contents of ~/.codex/auth.json
 *   - CODEX_ACCESS_TOKEN: Direct OAuth access token (alternative to CODEX_AUTH_JSON)
 *   - CODEX_REFRESH_TOKEN: Optional OAuth refresh token for automatic renewal
 *   - CODEX_ACCOUNT_ID: Optional ChatGPT-Account-Id workspace header
 *   - CODEX_BASE_URL: Optional override (default: https://chatgpt.com/backend-api)
 */

import { createProviderResult, createQuotaWindow, clampPercent } from "../lib/schema.mjs";
import { toIsoOrNull } from "../lib/time.mjs";

const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const PLAN_LABELS = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  education: "Education",
  edu: "Edu",
  free_workspace: "Free Workspace",
};

function decodeJsonOrBase64(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, "base64").toString("utf8");
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}

export function extractCodexCredentials(env = process.env) {
  let authObj = null;
  if (env.CODEX_AUTH_JSON) {
    authObj = decodeJsonOrBase64(env.CODEX_AUTH_JSON);
    if (!authObj) {
      return { error: "CODEX_AUTH_JSON 格式无效（请粘贴原始 ~/.codex/auth.json 或其 Base64 编码）" };
    }
  }

  const tokens = authObj?.tokens || authObj || {};
  const accessToken = (env.CODEX_ACCESS_TOKEN || tokens.access_token || "").trim();
  const refreshToken = (env.CODEX_REFRESH_TOKEN || tokens.refresh_token || "").trim();
  const accountId = (env.CODEX_ACCOUNT_ID || tokens.account_id || "").trim();

  if (!accessToken && !refreshToken) {
    return null;
  }

  return {
    accessToken,
    refreshToken,
    accountId,
    authObj,
    baseUrl: (env.CODEX_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    clientId: (env.CODEX_OAUTH_CLIENT_ID || CODEX_OAUTH_CLIENT_ID).trim(),
  };
}

function getJwtExpiryMs(jwt) {
  if (!jwt || typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

async function refreshCodexToken(creds, fetchImpl = fetch) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: creds.clientId,
    refresh_token: creds.refreshToken,
  });

  const res = await fetchImpl(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let code = "";
    try {
      const parsed = JSON.parse(errText);
      code = parsed?.error?.code || parsed?.error || "";
    } catch {
      // ignore non-JSON body
    }
    const err = new Error(`Codex OAuth Token 刷新失败 (HTTP ${res.status}${code ? `: ${code}` : ""})`);
    err.isAuthFailure = res.status === 400 || res.status === 401 || res.status === 403;
    throw err;
  }

  const data = await res.json();
  if (!data?.access_token) {
    const err = new Error("Codex OAuth 刷新返回缺少 access_token");
    err.isAuthFailure = true;
    throw err;
  }

  const updatedAuth = {
    ...(creds.authObj || {}),
    last_refresh: new Date().toISOString(),
    tokens: {
      ...(creds.authObj?.tokens || {}),
      access_token: data.access_token,
      refresh_token: data.refresh_token || creds.refreshToken,
      ...(data.id_token ? { id_token: data.id_token } : {}),
      ...(creds.accountId ? { account_id: creds.accountId } : {}),
    },
  };

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || creds.refreshToken,
    updatedAuthJson: JSON.stringify(updatedAuth),
  };
}

function windowLabelFromSeconds(seconds, fallback) {
  if (!seconds || typeof seconds !== "number") return fallback;
  if (seconds <= 3600 * 6 && seconds >= 3600 * 4) return "5 小时窗口";
  if (seconds >= 86400 * 6 && seconds <= 86400 * 8) return "7 天周额度";
  if (seconds >= 86400 * 28 && seconds <= 86400 * 32) return "30 天月额度";
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时窗口`;
  return `${Math.round(seconds / 86400)} 天窗口`;
}

function normalizeWindow(raw, id, fallbackLabel, group = "主额度") {
  if (!raw || typeof raw !== "object") return null;
  const usedPercent = typeof raw.used_percent === "number" ? raw.used_percent : null;
  if (usedPercent == null) return null;

  const limitSeconds = typeof raw.limit_window_seconds === "number" ? raw.limit_window_seconds : null;
  let resetsAt = toIsoOrNull(raw.reset_at);
  if (!resetsAt && typeof raw.reset_after_seconds === "number" && raw.reset_after_seconds > 0) {
    resetsAt = new Date(Date.now() + raw.reset_after_seconds * 1000).toISOString();
  }

  return createQuotaWindow({
    id,
    label: windowLabelFromSeconds(limitSeconds, fallbackLabel),
    group,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt,
    windowSeconds: limitSeconds,
  });
}

export function parseCodexUsageResponse(usageData, creditsData = null) {
  if (!usageData || typeof usageData !== "object") {
    throw new Error("Codex 接口返回数据为空或格式异常");
  }

  const windows = [];
  const rl = usageData.rate_limit;

  if (rl && typeof rl === "object") {
    const primary = normalizeWindow(rl.primary_window, "codex-primary", "5 小时窗口", "核心配额");
    if (primary) windows.push(primary);

    const secondary = normalizeWindow(rl.secondary_window, "codex-secondary", "7 天周额度", "核心配额");
    if (secondary) windows.push(secondary);
  }

  // Model-specific additional rate limits (e.g. GPT-5.3-Codex-Spark)
  if (Array.isArray(usageData.additional_rate_limits)) {
    for (let i = 0; i < usageData.additional_rate_limits.length; i++) {
      const item = usageData.additional_rate_limits[i];
      if (!item || typeof item !== "object" || !item.rate_limit) continue;
      const name = (item.limit_name || item.metered_feature || `扩展模型 ${i + 1}`).trim();
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `extra-${i}`;
      const p = normalizeWindow(item.rate_limit.primary_window, `codex-${slug}-primary`, `${name} · 5h`, name);
      if (p) {
        p.label = `${name} · ${p.label}`;
        windows.push(p);
      }
      const s = normalizeWindow(item.rate_limit.secondary_window, `codex-${slug}-secondary`, `${name} · 周额度`, name);
      if (s) {
        s.label = `${name} · ${s.label}`;
        windows.push(s);
      }
    }
  }

  // Monthly / spend control individual limit if reported
  const indLimit =
    usageData.individual_limit ||
    usageData.individualLimit ||
    usageData.rate_limit?.individual_limit ||
    usageData.spend_control?.individual_limit ||
    usageData.spendControl?.individualLimit;
  if (indLimit && typeof indLimit === "object") {
    const rem =
      typeof indLimit.remaining_percent === "number"
        ? indLimit.remaining_percent
        : typeof indLimit.remainingPercent === "number"
          ? indLimit.remainingPercent
          : null;
    if (rem != null || (typeof indLimit.used === "number" && typeof indLimit.limit === "number" && indLimit.limit > 0)) {
      windows.push(
        createQuotaWindow({
          id: "codex-spend-limit",
          label: "月度个人额度",
          group: "消费控制",
          remainingPercent: rem,
          usedCount: typeof indLimit.used === "number" ? indLimit.used : null,
          limitCount: typeof indLimit.limit === "number" ? indLimit.limit : null,
          resetsAt: toIsoOrNull(indLimit.reset_at ?? indLimit.resets_at ?? indLimit.resetsAt),
          windowSeconds: 2592000,
        }),
      );
    }
  }

  const rawPlan = String(usageData.plan_type || "").toLowerCase();
  const plan = PLAN_LABELS[rawPlan] || (rawPlan ? rawPlan.toUpperCase() : null);

  const extras = {};
  if (usageData.credits && typeof usageData.credits === "object") {
    const balanceNum =
      typeof usageData.credits.balance === "number"
        ? usageData.credits.balance
        : typeof usageData.credits.balance === "string"
          ? Number.parseFloat(usageData.credits.balance)
          : null;
    extras.credits = {
      hasCredits: Boolean(usageData.credits.has_credits),
      unlimited: Boolean(usageData.credits.unlimited),
      balance: Number.isFinite(balanceNum) ? Math.round(balanceNum * 100) / 100 : null,
    };
  }

  if (creditsData && typeof creditsData === "object") {
    const list = Array.isArray(creditsData.credits)
      ? creditsData.credits
      : Array.isArray(creditsData.reset_credits)
        ? creditsData.reset_credits
        : [];
    const available = list.filter((c) => !c?.status || String(c.status).toLowerCase() === "available");
    if (available.length > 0) {
      extras.resetCreditsCount = available.length;
    }
  }

  if (rl && typeof rl.allowed === "boolean") {
    extras.limitReached = !rl.allowed || Boolean(rl.limit_reached);
  }

  // Calculate remaining percent cleanly if windows exist
  return {
    plan,
    windows,
    extras,
    lowestRemaining: windows.reduce((acc, w) => {
      if (w.remainingPercent == null) return acc;
      return acc == null ? w.remainingPercent : Math.min(acc, clampPercent(w.remainingPercent));
    }, null),
  };
}

async function fetchUsageEndpoint(baseUrl, accessToken, accountId, fetchImpl = fetch) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": "quota-dashboard/1.0",
  };
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId;
  }

  const res = await fetchImpl(`${baseUrl}/wham/usage`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(20000),
  });

  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Codex OAuth 凭证已失效 (HTTP ${res.status})，请更新 CODEX_AUTH_JSON Secret`);
    err.status = res.status;
    err.isAuthFailure = true;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("Codex 额度接口请求过于频繁 (HTTP 429)");
    err.status = 429;
    err.isRateLimit = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Codex 接口返回 HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const usageJson = await res.json();

  // Best-effort reset credits lookup
  let creditsJson = null;
  try {
    const cRes = await fetchImpl(`${baseUrl}/wham/rate-limit-reset-credits`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (cRes.ok) {
      creditsJson = await cRes.json();
    }
  } catch {
    // Non-critical endpoint; ignore failures
  }

  return { usageJson, creditsJson };
}

export async function collectCodex({ env = process.env, fetchImpl = fetch } = {}) {
  const nowIso = new Date().toISOString();
  const creds = extractCodexCredentials(env);

  if (!creds) {
    return {
      result: createProviderResult({
        id: "codex",
        name: "OpenAI Codex",
        category: "coding-agent",
        status: "unconfigured",
        fetchedAt: nowIso,
        setupHint: "在 GitHub Secrets 中配置 CODEX_AUTH_JSON（粘贴本机 ~/.codex/auth.json 内容）即可启用自动采集。",
      }),
      rotatedSecret: null,
    };
  }

  if (creds.error) {
    return {
      result: createProviderResult({
        id: "codex",
        name: "OpenAI Codex",
        category: "coding-agent",
        status: "error",
        fetchedAt: nowIso,
        message: creds.error,
      }),
      rotatedSecret: null,
    };
  }

  let accessToken = creds.accessToken;
  let rotatedSecret = null;

  try {
    const expMs = getJwtExpiryMs(accessToken);
    const needsRefresh = !accessToken || (expMs != null && expMs - Date.now() < 5 * 60 * 1000);

    if (needsRefresh && creds.refreshToken) {
      const refreshed = await refreshCodexToken(creds, fetchImpl);
      accessToken = refreshed.accessToken;
      rotatedSecret = {
        name: "CODEX_AUTH_JSON",
        value: refreshed.updatedAuthJson,
      };
    }

    let payload;
    try {
      payload = await fetchUsageEndpoint(creds.baseUrl, accessToken, creds.accountId, fetchImpl);
    } catch (err) {
      // Retry once after token refresh if server rejected the access token
      if (err.isAuthFailure && creds.refreshToken && !rotatedSecret) {
        const refreshed = await refreshCodexToken(creds, fetchImpl);
        accessToken = refreshed.accessToken;
        rotatedSecret = {
          name: "CODEX_AUTH_JSON",
          value: refreshed.updatedAuthJson,
        };
        payload = await fetchUsageEndpoint(creds.baseUrl, accessToken, creds.accountId, fetchImpl);
      } else {
        throw err;
      }
    }

    const parsed = parseCodexUsageResponse(payload.usageJson, payload.creditsJson);

    return {
      result: createProviderResult({
        id: "codex",
        name: "OpenAI Codex",
        category: "coding-agent",
        status: "ok",
        source: "oauth-api",
        plan: parsed.plan,
        fetchedAt: nowIso,
        windows: parsed.windows,
        extras: parsed.extras,
      }),
      rotatedSecret,
    };
  } catch (err) {
    const status = err.isAuthFailure ? "auth_expired" : err.isRateLimit ? "rate_limited" : "error";
    return {
      result: createProviderResult({
        id: "codex",
        name: "OpenAI Codex",
        category: "coding-agent",
        status,
        source: "oauth-api",
        fetchedAt: nowIso,
        message: err.message || "Codex 额度查询失败",
      }),
      rotatedSecret: null,
    };
  }
}
