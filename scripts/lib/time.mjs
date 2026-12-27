/**
 * Time & countdown helpers shared across collectors, notifier, and tests.
 * Handles Pacific Time midnight (DST-aware PST/PDT) for Gemini API RPD reset.
 */

export function parseIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Unix timestamp: seconds if < 1e12, else milliseconds
    if (value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseIsoDate(Number(trimmed));
    }
    const d = new Date(trimmed);
    if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return null;
    return d;
  }
  return null;
}

export function toIsoOrNull(value) {
  const d = parseIsoDate(value);
  return d ? d.toISOString() : null;
}

/**
 * Returns the exact UTC Date of the next midnight (00:00:00) in America/Los_Angeles
 * (handles PST UTC-8 and PDT UTC-7 transitions accurately via Intl).
 */
export function getNextPacificMidnight(now = new Date()) {
  const parts = getTimeZoneParts(now, "America/Los_Angeles");
  // Next calendar day in Pacific Time
  const targetUtcDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1, 8, 0, 0));
  return zonedMidnightToUtc(
    targetUtcDate.getUTCFullYear(),
    targetUtcDate.getUTCMonth() + 1,
    targetUtcDate.getUTCDate(),
    "America/Los_Angeles",
  );
}

/**
 * Returns the exact UTC Date of the most recent midnight (00:00:00) in America/Los_Angeles.
 */
export function getCurrentPacificMidnight(now = new Date()) {
  const parts = getTimeZoneParts(now, "America/Los_Angeles");
  return zonedMidnightToUtc(parts.year, parts.month, parts.day, "America/Los_Angeles");
}

function getTimeZoneParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = Number(part.value);
  }
  return map;
}

function zonedMidnightToUtc(year, month, day, timeZone) {
  // Start with UTC midnight as an initial guess, then iteratively adjust offset
  let guessMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 3; i++) {
    const p = getTimeZoneParts(new Date(guessMs), timeZone);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const desiredAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
    const diff = desiredAsUtc - localAsUtc;
    if (diff === 0) break;
    guessMs += diff;
  }
  return new Date(guessMs);
}

/**
 * Human-readable Chinese countdown string for notifications & logs.
 */
export function formatDurationZh(ms) {
  if (ms == null || !Number.isFinite(ms)) return "未知";
  if (ms <= 0) return "即将刷新";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return `${days}天 ${hours}小时 ${mins}分`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  if (mins > 0) return `${mins}分 ${secs}秒`;
  return `${secs}秒`;
}

export function formatTimeInZone(isoOrDate, timeZone = "Asia/Shanghai") {
  const d = parseIsoDate(isoOrDate);
  if (!d) return "--";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(5, 16).replace("T", " ");
  }
}

export function getHourInZone(date = new Date(), timeZone = "Asia/Shanghai") {
  try {
    return getTimeZoneParts(date, timeZone).hour;
  } catch {
    return date.getUTCHours();
  }
}

export function getDateKeyInZone(date = new Date(), timeZone = "Asia/Shanghai") {
  try {
    const p = getTimeZoneParts(date, timeZone);
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
