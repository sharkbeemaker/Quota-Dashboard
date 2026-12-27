/**
 * Gemini App Web (gemini.google.com/usage) quota collector.
 *
 * Queries the 5-hour (GXU_FIVE_HOURLY) and Weekly (GXU_WEEKLY) usage pools shown on
 * https://gemini.google.com/usage using the user's browser Cookie header stored in GitHub Secrets.
 *
 * Supported Secrets / Environment Variables:
 *   - GEMINI_WEB_COOKIE: Cookie header copied from gemini.google.com/usage
 *   - GEMINI_WEB_ACCOUNT_INDEX: Optional Google account slot index (0-9 for /u/N)
 */

import { createProviderResult, createQuotaWindow } from "../lib/schema.mjs";
import { toIsoOrNull } from "../lib/time.mjs";

const GEMINI_DOMAIN = "gemini.google.com";
const USAGE_QUERY_SIGNATURE = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
const USAGE_QUERY_VARIABLES = JSON.stringify({
  g1Request: { entrypoints: ["GEMINI_USAGE_SETTINGS_UPGRADE_BANNER"] },
  workspaceRequest: { recommendationsForSurfaceRequests: [] },
  includeUsageLimits: true,
});

const TIER_LABELS = {
  TIER1: "Google AI Pro",
  TIER2: "Google AI Ultra",
  PRO: "Google AI Pro",
  ULTRA: "Google AI Ultra",
  PLUS: "Google AI Plus",
  FREE: "Free",
};

function asObj(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function locateUsageInfo(viewer) {
  const fields = asObj(viewer);
  const limits = fields.if_can_see_usage_limits;
  if (limits !== null && typeof limits === "object" && !Array.isArray(limits)) {
    const val = asObj(asObj(limits).rpcs).getUsageInfo;
    if (val !== undefined) return { location: "nested", value: val };
  }
  const legacy = asObj(fields.rpcs).getUsageInfo;
  return legacy === undefined ? undefined : { location: "legacy", value: legacy };
}

function isDeniedNullContainer(entry) {
  const viewer = asObj(asObj(entry.data).viewer);
  if (!Object.hasOwn(viewer, "if_can_see_usage_limits") || viewer.if_can_see_usage_limits !== null) {
    return false;
  }
  const errors = Array.isArray(entry.errors) ? entry.errors.map(asObj) : [];
  const denied = errors.filter(
    (err) => Array.isArray(err.path) && err.path[0] === "viewer" && err.path[1] === "if_can_see_usage_limits",
  );
  return denied.length > 0 && denied.every((err) => [7, 16].includes(asObj(asObj(err.extensions).status).code));
}

export function parseGeminiWebResponse(bodyText) {
  const cleaned = String(bodyText || "")
    .trim()
    .replace(/^\)\]\}'\s*/, "");

  let results;
  try {
    results = JSON.parse(cleaned);
  } catch {
    return { kind: "parse_error", message: "Gemini 网页接口返回非 JSON 内容，可能 Cookie 已失效" };
  }

  if (!Array.isArray(results)) {
    return { kind: "parse_error", message: "Gemini 网页接口返回结构已变更" };
  }

  const viewerEntries = results.map(asObj).filter((entry) => Object.hasOwn(asObj(entry.data), "viewer"));
  if (viewerEntries.length === 0) {
    return { kind: "parse_error", message: "Gemini 网页接口缺少 viewer 数据" };
  }

  const entry =
    viewerEntries.find((e) => locateUsageInfo(asObj(e.data).viewer) !== undefined) ||
    viewerEntries.find((e) => isDeniedNullContainer(e)) ||
    viewerEntries[0];

  const viewer = asObj(entry.data).viewer;
  if (viewer === null || Object.keys(viewer).length === 0) {
    return { kind: "auth_expired", message: "Gemini Cookie 已过期，请重新从 gemini.google.com/usage 复制" };
  }

  const located = locateUsageInfo(viewer);
  if (!located) {
    if (isDeniedNullContainer(entry)) {
      return { kind: "account_denied", message: "当前 Google 账号槽位无权查看额度" };
    }
    return { kind: "parse_error", message: "未在响应中找到 getUsageInfo 字段" };
  }

  if (located.value === null) {
    const errors = Array.isArray(entry.errors) ? entry.errors.map(asObj) : [];
    const expectedPath =
      located.location === "nested"
        ? '["viewer","if_can_see_usage_limits","rpcs","getUsageInfo"]'
        : '["viewer","rpcs","getUsageInfo"]';
    const matching = errors.filter((e) => JSON.stringify(e.path) === expectedPath);
    if (matching.length > 0 && matching.every((e) => [7, 16].includes(asObj(asObj(e.extensions).status).code))) {
      return { kind: "account_denied", message: "该账号槽位未登录或无额度面板" };
    }
    return { kind: "parse_error", message: "Gemini 额度信息返回空值" };
  }

  const usage = asObj(located.value);
  if (!Array.isArray(usage.pools)) {
    return { kind: "parse_error", message: "Gemini 响应缺少 pools 列表" };
  }

  const pools = usage.pools.map(asObj);
  const windows = [];

  const extractPool = (poolType, id, label, windowSeconds) => {
    const pool = pools.find((p) => p.poolType === poolType);
    if (!pool) return;
    const fraction = pool.percentageUsed;
    if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0) return;

    const usedPercent = Math.min(100, fraction <= 1.0001 ? fraction * 100 : fraction);
    const rawReset = asObj(pool.gxu).windowRefreshesAt;
    const resetsAt = typeof rawReset === "string" ? toIsoOrNull(rawReset) : null;

    windows.push(
      createQuotaWindow({
        id,
        label,
        group: "Gemini App",
        usedPercent,
        remainingPercent: 100 - usedPercent,
        resetsAt,
        windowSeconds,
      }),
    );
  };

  extractPool("GXU_FIVE_HOURLY", "gemini-web-5h", "5 小时窗口", 18000);
  extractPool("GXU_WEEKLY", "gemini-web-weekly", "7 天周额度", 604800);

  if (windows.length === 0) {
    return { kind: "unavailable", message: "当前 Google 账号未返回 5 小时或周额度窗口" };
  }

  const rawTier = String(usage.subscriptionTier || "").toUpperCase();
  const plan = TIER_LABELS[rawTier] || (rawTier ? rawTier : null);

  return {
    kind: "ok",
    plan,
    windows,
  };
}

export async function collectGeminiWeb({ env = process.env, fetchImpl = fetch } = {}) {
  const nowIso = new Date().toISOString();
  const cookie = (env.GEMINI_WEB_COOKIE || "").trim();

  if (!cookie) {
    return createProviderResult({
      id: "gemini-web",
      name: "Gemini App 网页端",
      category: "web-agent",
      status: "unconfigured",
      source: "web-graphql",
      fetchedAt: nowIso,
      setupHint: "在 GitHub Secrets 中配置 GEMINI_WEB_COOKIE（打开 gemini.google.com/usage 后从浏览器开发者工具复制请求头中的 Cookie）。",
    });
  }

  const index = (env.GEMINI_WEB_ACCOUNT_INDEX || "").trim();
  if (index && !/^\d$/.test(index)) {
    return createProviderResult({
      id: "gemini-web",
      name: "Gemini App 网页端",
      category: "web-agent",
      status: "error",
      source: "web-graphql",
      fetchedAt: nowIso,
      message: "GEMINI_WEB_ACCOUNT_INDEX 必须是 0–9 的单个数字",
    });
  }

  const prefixes = index ? [`/u/${index}`] : ["", "/u/1", "/u/2", "/u/3"];
  let lastAuthIssue = null;

  try {
    for (const prefix of prefixes) {
      const url =
        `https://${GEMINI_DOMAIN}${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery` +
        `?query_signature=${encodeURIComponent(USAGE_QUERY_SIGNATURE)}&variables=${encodeURIComponent(USAGE_QUERY_VARIABLES)}`;

      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Cookie: cookie,
          Referer: `https://${GEMINI_DOMAIN}/usage`,
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
          Accept: "application/json, text/plain, */*",
        },
        signal: AbortSignal.timeout(20000),
      });

      const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") || "" : "";

      if (/^https:\/\/(?:www\.)?google\.com\/sorry(?:\/|[?#]|$)/i.test(location)) {
        return createProviderResult({
          id: "gemini-web",
          name: "Gemini App 网页端",
          category: "web-agent",
          status: "rate_limited",
          source: "web-graphql",
          fetchedAt: nowIso,
          message: "Google 触发安全验证，请在浏览器打开 gemini.google.com/usage 完成验证后更新 Cookie",
        });
      }

      if (
        /^https:\/\/accounts\.google\.com(?:\/|$)/i.test(location) ||
        res.status === 401 ||
        res.status === 403
      ) {
        lastAuthIssue = "Gemini 网页 Cookie 已失效或被登出，请重新复制 GEMINI_WEB_COOKIE";
        break;
      }

      if (res.status === 429) {
        return createProviderResult({
          id: "gemini-web",
          name: "Gemini App 网页端",
          category: "web-agent",
          status: "rate_limited",
          source: "web-graphql",
          fetchedAt: nowIso,
          message: "Gemini 网页额度接口触发频率限制 (HTTP 429)",
        });
      }

      if (res.status !== 200) {
        return createProviderResult({
          id: "gemini-web",
          name: "Gemini App 网页端",
          category: "web-agent",
          status: "error",
          source: "web-graphql",
          fetchedAt: nowIso,
          message: `Gemini 网页接口返回 HTTP ${res.status}`,
        });
      }

      const bodyText = await res.text();
      if (bodyText.trimStart().startsWith("<")) {
        lastAuthIssue = "Gemini 返回了登录页面 HTML，Cookie 可能已过期";
        break;
      }

      const parsed = parseGeminiWebResponse(bodyText);
      if (parsed.kind === "ok") {
        return createProviderResult({
          id: "gemini-web",
          name: "Gemini App 网页端",
          category: "web-agent",
          status: "ok",
          source: "web-graphql",
          plan: parsed.plan,
          fetchedAt: nowIso,
          windows: parsed.windows,
          extras: prefix ? { accountSlot: prefix } : null,
        });
      }

      if (parsed.kind === "account_denied") {
        lastAuthIssue = parsed.message;
        continue;
      }

      return createProviderResult({
        id: "gemini-web",
        name: "Gemini App 网页端",
        category: "web-agent",
        status: parsed.kind === "auth_expired" ? "auth_expired" : "error",
        source: "web-graphql",
        fetchedAt: nowIso,
        message: parsed.message,
      });
    }

    return createProviderResult({
      id: "gemini-web",
      name: "Gemini App 网页端",
      category: "web-agent",
      status: "auth_expired",
      source: "web-graphql",
      fetchedAt: nowIso,
      message: lastAuthIssue || "Gemini Cookie 已过期，请重新登录 gemini.google.com/usage 更新 Secret",
    });
  } catch (err) {
    return createProviderResult({
      id: "gemini-web",
      name: "Gemini App 网页端",
      category: "web-agent",
      status: "error",
      source: "web-graphql",
      fetchedAt: nowIso,
      message: err.message || "Gemini App 网页额度查询异常",
    });
  }
}
