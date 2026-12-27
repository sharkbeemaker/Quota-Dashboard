import test from "node:test";
import assert from "node:assert/strict";
import { collectCodex, parseCodexUsageResponse } from "../scripts/providers/codex.mjs";
import { collectAntigravity, parseAntigravityUsagePayload } from "../scripts/providers/antigravity.mjs";
import { collectGeminiWeb, parseGeminiWebResponse } from "../scripts/providers/gemini-web.mjs";
import { collectGeminiApi, parseServiceUsageQuotas, sumMonitoringRequestCount } from "../scripts/providers/gemini-api.mjs";
import { getCurrentPacificMidnight, getNextPacificMidnight } from "../scripts/lib/time.mjs";

test("Codex: parses primary 5h, weekly, additional model limits, and credits", () => {
  const sample = {
    account_id: "acct_secret_123",
    plan_type: "plus",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 38,
        reset_at: 1798400000,
        limit_window_seconds: 18000,
      },
      secondary_window: {
        used_percent: 56,
        reset_at: 1798900000,
        limit_window_seconds: 604800,
      },
    },
    additional_rate_limits: [
      {
        limit_name: "Codex Spark",
        rate_limit: {
          primary_window: {
            used_percent: 12,
            reset_at: 1798403600,
            limit_window_seconds: 18000,
          },
        },
      },
    ],
    credits: {
      has_credits: true,
      unlimited: false,
      balance: "14.25",
    },
  };

  const parsed = parseCodexUsageResponse(sample, { credits: [{ status: "available" }, { status: "used" }] });
  assert.equal(parsed.plan, "Plus");
  assert.equal(parsed.windows.length, 3);
  assert.equal(parsed.windows[0].remainingPercent, 62);
  assert.equal(parsed.windows[0].label, "5 小时窗口");
  assert.equal(parsed.windows[1].remainingPercent, 44);
  assert.equal(parsed.windows[1].label, "7 天周额度");
  assert.equal(parsed.windows[2].remainingPercent, 88);
  assert.match(parsed.windows[2].label, /Codex Spark/);
  assert.equal(parsed.extras.credits.balance, 14.25);
  assert.equal(parsed.extras.resetCreditsCount, 1);
});

test("Codex: auto-refreshes expired JWT and stages rotated CODEX_AUTH_JSON secret", async () => {
  // Craft an expired unsigned JWT (exp = 1000)
  const expPayload = Buffer.from(JSON.stringify({ exp: 1000 })).toString("base64url");
  const expiredJwt = `eyJhbGciOiJub25lIn0.${expPayload}.sig`;

  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || "GET" });
    if (url.includes("auth.openai.com/oauth/token")) {
      return new Response(
        JSON.stringify({ access_token: "fresh_token_abc", refresh_token: "new_refresh_xyz" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/wham/usage")) {
      assert.equal(opts.headers.Authorization, "Bearer fresh_token_abc");
      return new Response(
        JSON.stringify({
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 20, reset_after_seconds: 7200, limit_window_seconds: 18000 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  };

  const authJson = JSON.stringify({
    tokens: { access_token: expiredJwt, refresh_token: "old_refresh_123", account_id: "ws_1" },
  });

  const { result, rotatedSecret } = await collectCodex({
    env: { CODEX_AUTH_JSON: authJson },
    fetchImpl: mockFetch,
  });

  assert.equal(result.status, "ok");
  assert.equal(result.plan, "Pro");
  assert.equal(result.windows[0].remainingPercent, 80);
  assert.ok(rotatedSecret);
  assert.equal(rotatedSecret.name, "CODEX_AUTH_JSON");
  const saved = JSON.parse(rotatedSecret.value);
  assert.equal(saved.tokens.refresh_token, "new_refresh_xyz");
  assert.equal(calls[0].method, "POST");
});

test("Antigravity: parses official agy usage --json command envelope (snake_case & camelCase)", () => {
  const cliReport = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        plan_name: "Google AI Pro",
        groups: [
          {
            display_name: "Gemini Models",
            buckets: [
              {
                bucketId: "gemini_weekly",
                displayName: "Weekly Limit Remaining",
                remainingFraction: 0.72,
                resetTime: "2027-01-01T00:00:00Z",
                window: "weekly",
              },
              {
                bucket_id: "gemini_5h",
                display_name: "Five Hour Limit Remaining",
                remaining_fraction: 0.34,
                reset_time: "2026-12-27T18:00:00Z",
              },
            ],
          },
        ],
      },
    },
  };

  const parsed = parseAntigravityUsagePayload(cliReport);
  assert.equal(parsed.plan, "Google AI Pro");
  assert.equal(parsed.windows.length, 2);
  // Sorted 5h before weekly, cleaned into concise Chinese labels
  assert.equal(parsed.windows[0].label, "Gemini · 5 小时窗口");
  assert.equal(parsed.windows[0].remainingPercent, 34);
  assert.equal(parsed.windows[0].windowSeconds, 18000);
  assert.equal(parsed.windows[1].label, "Gemini · 7 天周额度");
  assert.equal(parsed.windows[1].remainingPercent, 72);
  assert.equal(parsed.windows[1].windowSeconds, 604800);
});

test("Antigravity: preserves previous dispatched snapshot across cloud cron ticks", async () => {
  const prev = {
    id: "antigravity",
    name: "Google Antigravity",
    category: "coding-agent",
    status: "ok",
    source: "agy-snapshot",
    plan: "Google AI Pro",
    fetchedAt: new Date(Date.now() - 30 * 60000).toISOString(),
    windows: [
      { id: "agy-g5h", label: "Gemini · 5 小时窗口", remainingPercent: 55, resetsAt: new Date(Date.now() + 7200000).toISOString() },
    ],
  };

  const res = await collectAntigravity({ env: {}, previousProvider: prev });
  assert.equal(res.status, "ok");
  assert.equal(res.windows[0].remainingPercent, 55);
});

test("Gemini Web: strips XSSI prefix and parses deferred GXU_FIVE_HOURLY and GXU_WEEKLY pools", () => {
  const rawBody = `)]}'\n` + JSON.stringify([
    { data: { viewer: { status: "OK" } } },
    {
      data: {
        viewer: {
          if_can_see_usage_limits: {
            rpcs: {
              getUsageInfo: {
                subscriptionTier: "TIER1",
                pools: [
                  {
                    poolType: "GXU_FIVE_HOURLY",
                    percentageUsed: 0.235,
                    gxu: { windowRefreshesAt: "2026-12-27T17:30:00Z" },
                  },
                  {
                    poolType: "GXU_WEEKLY",
                    percentageUsed: 0.41,
                    gxu: { windowRefreshesAt: "2027-01-02T00:00:00Z" },
                  },
                ],
              },
            },
          },
        },
      },
    },
  ]);

  const parsed = parseGeminiWebResponse(rawBody);
  assert.equal(parsed.kind, "ok");
  assert.equal(parsed.plan, "Google AI Pro");
  assert.equal(parsed.windows.length, 2);
  assert.equal(parsed.windows[0].remainingPercent, 76.5);
  assert.equal(parsed.windows[1].remainingPercent, 59);
});

test("Gemini Web: detects Google login redirect as auth_expired", async () => {
  const mockFetch = async () =>
    new Response("", {
      status: 302,
      headers: { location: "https://accounts.google.com/ServiceLogin" },
    });

  const res = await collectGeminiWeb({
    env: { GEMINI_WEB_COOKIE: "__Secure-1PSID=expired" },
    fetchImpl: mockFetch,
  });
  assert.equal(res.status, "auth_expired");
});

test("Gemini API: calculates Pacific Time midnight accurately across PST (winter) and PDT (summer)", () => {
  // Winter PST (UTC-8): 2026-12-27T13:00:00Z is 2026-12-27 05:00 PST -> next midnight is 2026-12-28T08:00:00Z
  const winterNow = new Date("2026-12-27T13:00:00Z");
  assert.equal(getCurrentPacificMidnight(winterNow).toISOString(), "2026-12-27T08:00:00.000Z");
  assert.equal(getNextPacificMidnight(winterNow).toISOString(), "2026-12-28T08:00:00.000Z");

  // Summer PDT (UTC-7): 2026-07-15T13:00:00Z is 2026-07-15 06:00 PDT -> next midnight is 2026-07-16T07:00:00Z
  const summerNow = new Date("2026-07-15T13:00:00Z");
  assert.equal(getCurrentPacificMidnight(summerNow).toISOString(), "2026-07-15T07:00:00.000Z");
  assert.equal(getNextPacificMidnight(summerNow).toISOString(), "2026-07-16T07:00:00.000Z");
});

test("Gemini API: parses Service Usage limits, Monitoring usage, and lightweight API key health", async () => {
  const limits = parseServiceUsageQuotas({
    metrics: [
      {
        metric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
        consumerQuotaLimits: [
          { unit: "1/d/{project}", quotaBuckets: [{ effectiveLimit: "250" }] },
          { unit: "1/min/{project}", quotaBuckets: [{ effectiveLimit: "15" }] },
        ],
      },
    ],
  });
  assert.equal(limits.maxDailyLimit, 250);
  assert.equal(limits.maxMinuteLimit, 15);

  const usage = sumMonitoringRequestCount({
    timeSeries: [
      { metric: { labels: { response_code: "200" } }, points: [{ value: { int64Value: "42" } }, { value: { int64Value: "18" } }] },
      { metric: { labels: { response_code: "429" } }, points: [{ value: { int64Value: "3" } }] },
    ],
  });
  assert.equal(usage.totalRequests, 63);
  assert.equal(usage.error429Count, 3);

  const mockFetch = async () =>
    new Response(
      JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const res = await collectGeminiApi({
    env: { GEMINI_API_KEY: "AIzaFakeKeyForUnitTestOnly1234567890" },
    fetchImpl: mockFetch,
    now: new Date("2026-12-27T13:00:00Z"),
  });
  assert.equal(res.status, "ok");
  assert.equal(res.extras.availableModelsCount, 2);
  assert.equal(res.windows[0].resetsAt, "2026-12-28T08:00:00.000Z");
});
