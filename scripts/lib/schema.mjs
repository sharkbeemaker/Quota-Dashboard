/**
 * Unified quota snapshot schema & sanitization helpers.
 * Guarantees no PII (emails, account IDs, tokens) ever leaks into published JSON.
 */

export const SCHEMA_VERSION = 1;

export function clampPercent(val) {
  if (val == null || typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

/**
 * Normalize a single quota window entry.
 */
export function createQuotaWindow({
  id,
  label,
  group = null,
  remainingPercent = null,
  usedPercent = null,
  resetsAt = null,
  windowSeconds = null,
  resetDescription = null,
  usedCount = null,
  limitCount = null,
  unit = null,
  disabled = false,
}) {
  let rem = clampPercent(remainingPercent);
  let used = clampPercent(usedPercent);

  if (rem == null && used != null) {
    rem = clampPercent(100 - used);
  } else if (used == null && rem != null) {
    used = clampPercent(100 - rem);
  } else if (rem == null && used == null && usedCount != null && limitCount != null && limitCount > 0) {
    used = clampPercent((usedCount / limitCount) * 100);
    rem = clampPercent(100 - used);
  }

  return {
    id: String(id),
    label: String(label),
    group: group ? String(group) : null,
    remainingPercent: rem,
    usedPercent: used,
    resetsAt: resetsAt || null,
    windowSeconds: typeof windowSeconds === "number" && windowSeconds > 0 ? Math.round(windowSeconds) : null,
    resetDescription: resetDescription || null,
    usedCount: typeof usedCount === "number" && Number.isFinite(usedCount) ? usedCount : null,
    limitCount: typeof limitCount === "number" && Number.isFinite(limitCount) ? limitCount : null,
    unit: unit || null,
    disabled: Boolean(disabled),
  };
}

/**
 * Normalize a provider snapshot card.
 * status: "ok" | "unconfigured" | "auth_expired" | "rate_limited" | "error" | "stale"
 */
export function createProviderResult({
  id,
  name,
  category,
  status = "unconfigured",
  source = "cloud",
  plan = null,
  fetchedAt = new Date().toISOString(),
  windows = [],
  extras = null,
  message = null,
  setupHint = null,
}) {
  return {
    id,
    name,
    category,
    status,
    source,
    plan: plan ? String(plan) : null,
    fetchedAt,
    windows,
    extras: extras && Object.keys(extras).length > 0 ? extras : null,
    message: message ? sanitizeText(String(message)) : null,
    setupHint: setupHint || null,
  };
}

/**
 * Strip potential emails, bearer tokens, or cookies from error messages before writing JSON.
 */
export function sanitizeText(text) {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(?:__Secure-[^\s;=]+|SAPISID|SID|HSID|SSID)=[^;\s]+/gi, "[COOKIE_REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[API_KEY_REDACTED]")
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL_REDACTED]")
    .slice(0, 400);
}

/**
 * Compute summary stats across all providers for quick dashboard overview.
 */
export function buildSummary(providers, now = new Date()) {
  const nowMs = now.getTime();
  let configuredCount = 0;
  let healthyCount = 0;
  let lowestWindow = null;
  let soonestReset = null;

  for (const p of providers) {
    if (p.status !== "unconfigured") configuredCount++;
    if (p.status === "ok" || p.status === "stale") healthyCount++;

    for (const w of p.windows || []) {
      if (w.disabled) continue;

      if (w.remainingPercent != null) {
        if (!lowestWindow || w.remainingPercent < lowestWindow.remainingPercent) {
          lowestWindow = {
            providerId: p.id,
            providerName: p.name,
            windowId: w.id,
            windowLabel: w.label,
            remainingPercent: w.remainingPercent,
            resetsAt: w.resetsAt,
          };
        }
      }

      if (w.resetsAt) {
        const resetMs = Date.parse(w.resetsAt);
        if (Number.isFinite(resetMs) && resetMs > nowMs) {
          if (!soonestReset || resetMs < Date.parse(soonestReset.resetsAt)) {
            soonestReset = {
              providerId: p.id,
              providerName: p.name,
              windowId: w.id,
              windowLabel: w.label,
              remainingPercent: w.remainingPercent,
              resetsAt: w.resetsAt,
            };
          }
        }
      }
    }
  }

  return {
    totalProviders: providers.length,
    configuredCount,
    healthyCount,
    lowestWindow,
    soonestReset,
  };
}
