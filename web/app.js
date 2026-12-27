import { decryptEnvelopeWeb, encryptEnvelopeWeb } from "./crypto-web.js";
import { HistoryChart } from "./chart.js";

const STORAGE_KEYS = {
  theme: "qp_theme",
  passphrase: "qp_passphrase",
  ghRepo: "qp_gh_repo",
  ghPat: "qp_gh_pat",
};

const SHORT_PROVIDER_NAMES = {
  codex: "Codex",
  antigravity: "Antigravity",
  "gemini-web": "Gemini App",
  "gemini-api": "Gemini API",
};

const PRESET_PUSH_HOURS = [9, 12, 17, 21];

const SECRETS_GUIDE = [
  {
    key: "CODEX_AUTH_JSON",
    providerId: "codex",
    desc: "粘贴本机 ~/.codex/auth.json 内容（支持 Raw JSON 或 Base64），用于云端查询 Codex 5h/周额度并自动刷新 OAuth Token。",
  },
  {
    key: "GH_SECRETS_PAT",
    providerId: "codex",
    desc: "（推荐）具本仓库 Secrets 读写权限的 PAT，用于自动保存手机端每日推送配置以及 Codex Token 轮换回写。",
  },
  {
    key: "GEMINI_WEB_COOKIE",
    providerId: "gemini-web",
    desc: "打开 gemini.google.com/usage 后从开发者工具 Network 请求头复制的 Cookie 字符串，用于查询 Gemini App 5h/周额度。",
  },
  {
    key: "GEMINI_API_KEY",
    providerId: "gemini-api",
    desc: "Google AI Studio API Key，零 Token 消耗检测连通性与可用模型，并显示每日太平洋午夜 RPD 刷新倒计时。",
  },
  {
    key: "GEMINI_API_GCP_SA_JSON",
    providerId: "gemini-api",
    desc: "（可选高精度）只读 GCP 服务账号 JSON（Monitoring Viewer + Service Usage Consumer），解锁精确已用次数与剩余百分比。",
  },
  {
    key: "DASHBOARD_PASSPHRASE",
    providerId: "security",
    desc: "（可选隐私保护）设置后 GitHub Actions 将使用 AES-256-GCM 加密额度 JSON，访问网页需输入此口令在本地解密。",
  },
];

const SOURCE_LABELS = {
  "oauth-api": "OAuth 云端直连",
  "web-graphql": "Gemini 网页 GraphQL",
  "gcp-monitoring": "GCP Monitoring + Service Usage",
  "api-key-probe": "API Key 探针 + 太平洋午夜重置",
  "agy-snapshot": "agy usage --json 快照",
  "agy-cli": "agy CLI 直采",
  demo: "本地示例数据",
};

const state = {
  meta: null,
  snapshot: null,
  history: null,
  filter: "all",
  mobileTab: "overview",
  timerId: null,
  chart: null,
  encrypted: false,
  activePassphrase: "",
  deferredInstallPrompt: null,
  syncPollSeq: 0,
  pushPollSeq: 0,
  pushDraft: {
    initialized: false,
    enabled: true,
    digestHours: [17],
    timeZone: "Asia/Shanghai",
    thresholdAlerts: false,
    activeChannel: "webpush",
    barkInput: "",
    ntfyTopicInput: "",
    clearBark: false,
    clearNtfy: false,
    localWebPushSupported: false,
    localWebPushSubscribed: false,
    pendingWebPushSubscription: null,
    removeWebPushEndpoint: "",
    saving: false,
    feedback: null, // { type: 'ok' | 'err' | 'info', text: string }
  },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const DISPLAY_TIMEZONE = "Asia/Shanghai";

function getLocalTzLabel() {
  return "北京时间 UTC+8";
}

function getBeijingParts(date) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: DISPLAY_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const map = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = Number(part.value);
  }
  return map;
}

function formatHourLabel(h) {
  return `${String(h).padStart(2, "0")}:00`;
}

function formatRelativeAgo(isoString) {
  const ms = Date.parse(isoString || "");
  if (!Number.isFinite(ms)) return "未知时间";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return "刚刚同步";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前同步`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前同步`;
  return `${Math.floor(diffSec / 86400)} 天前同步`;
}

function formatExactResetTime(isoString) {
  const d = new Date(isoString);
  if (!Number.isFinite(d.getTime())) return "--";

  const target = getBeijingParts(d);
  const nowParts = getBeijingParts(new Date());
  const tomorrowParts = getBeijingParts(new Date(Date.now() + 86400000));

  const sameDay =
    target.year === nowParts.year &&
    target.month === nowParts.month &&
    target.day === nowParts.day;

  const isTomorrow =
    target.year === tomorrowParts.year &&
    target.month === tomorrowParts.month &&
    target.day === tomorrowParts.day;

  const hm = `${String(target.hour).padStart(2, "0")}:${String(target.minute).padStart(2, "0")}`;
  if (sameDay) return `今日 ${hm}`;
  if (isTomorrow) return `明日 ${hm}`;
  return `${target.month}月${target.day}日 ${hm}`;
}

function formatCountdownClock(ms) {
  if (ms == null || !Number.isFinite(ms)) return "--:--:--";
  if (ms <= 0) return "00:00:00";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

function formatCountdownZh(ms) {
  if (ms == null || !Number.isFinite(ms)) return "等待同步";
  if (ms <= 0) return "已到达刷新点 · 等待云端同步";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}天 ${hours}小时 ${String(mins).padStart(2, "0")}分`;
  if (hours > 0) return `${hours}小时 ${String(mins).padStart(2, "0")}分 ${String(secs).padStart(2, "0")}秒`;
  if (mins > 0) return `${mins}分 ${String(secs).padStart(2, "0")}秒`;
  return `${secs}秒`;
}

function formatCountdownShort(ms) {
  if (ms == null || !Number.isFinite(ms)) return "待同步";
  if (ms <= 0) return "即将刷新";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}天${hours}时后刷新`;
  if (hours > 0) return `${hours}时${String(mins).padStart(2, "0")}分后刷新`;
  if (mins > 0) return `${mins}分${String(secs).padStart(2, "0")}秒后刷新`;
  return `${secs}秒后刷新`;
}

function getToneClass(rem) {
  if (rem == null) return "tone-neutral";
  if (rem <= 15) return "tone-crit";
  if (rem <= 35) return "tone-warn";
  return "tone-ok";
}

function getStatusPill(status) {
  switch (status) {
    case "ok":
      return { text: "在线正常", cls: "status-ok" };
    case "stale":
      return { text: "快照较旧", cls: "status-warn" };
    case "auth_expired":
      return { text: "凭证过期", cls: "status-crit" };
    case "rate_limited":
      return { text: "触发限流", cls: "status-warn" };
    case "error":
      return { text: "采集异常", cls: "status-crit" };
    default:
      return { text: "待配置", cls: "status-neutral" };
  }
}

function computePace(win, nowMs) {
  if (!win.resetsAt || !win.windowSeconds || win.remainingPercent == null) return null;
  const resetMs = Date.parse(win.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const remainingTimeRatio = Math.max(0, Math.min(1, (resetMs - nowMs) / (win.windowSeconds * 1000)));
  const idealRemainingPct = Math.round(remainingTimeRatio * 100);
  const delta = win.remainingPercent - idealRemainingPct;
  return {
    idealRemainingPct,
    fastBurn: delta < -15,
    label: delta < -15 ? "消耗偏快" : delta > 15 ? "余量充裕" : "节奏均衡",
  };
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

/* ==========================================================================
   Data Fetching & Decryption
   ========================================================================== */

async function fetchJsonNoCache(url) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}_t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`加载 ${url} 失败 (HTTP ${res.status})`);
  return res.json();
}

async function loadDashboardData({ passphrase = null, silent = false } = {}) {
  const reloadBtn = $("btn-reload-data");
  if (reloadBtn) reloadBtn.classList.add("is-spinning");

  try {
    const meta = await fetchJsonNoCache("./data/meta.json");
    state.meta = meta;
    state.encrypted = Boolean(meta.encrypted);

    if (state.encrypted) {
      const savedPass = passphrase || state.activePassphrase || localStorage.getItem(STORAGE_KEYS.passphrase) || "";
      if (!savedPass) {
        showUnlockView();
        return false;
      }

      const [encQuota, encHistory] = await Promise.all([
        fetchJsonNoCache("./data/quota.enc.json"),
        fetchJsonNoCache("./data/history.enc.json").catch(() => null),
      ]);

      try {
        state.snapshot = await decryptEnvelopeWeb(encQuota, savedPass);
        state.history = encHistory ? await decryptEnvelopeWeb(encHistory, savedPass) : { points: [] };
        state.activePassphrase = savedPass;
      } catch {
        state.activePassphrase = "";
        localStorage.removeItem(STORAGE_KEYS.passphrase);
        showUnlockView("口令不正确或加密数据已更新，请重新输入");
        return false;
      }
      hideUnlockView();
    } else {
      hideUnlockView();
      const [quota, history] = await Promise.all([
        fetchJsonNoCache("./data/quota.json"),
        fetchJsonNoCache("./data/history.json").catch(() => ({ points: [] })),
      ]);
      state.snapshot = quota;
      state.history = history;
    }

    syncPushDraftFromMeta(meta.push);
    renderAll();
    startLiveTick();
    startAutoRefreshPoll();
    if (!silent) showToast("已更新最新额度快照");
    return true;
  } catch (err) {
    console.error(err);
    $("sync-meta").textContent = `加载失败：${err.message}`;
    if (!silent) showToast(`加载失败：${err.message}`);
    return false;
  } finally {
    if (reloadBtn) reloadBtn.classList.remove("is-spinning");
  }
}

function showUnlockView(errorMessage = "") {
  $("app-shell").hidden = true;
  $("unlock-view").hidden = false;
  const errEl = $("unlock-error");
  if (errorMessage) {
    errEl.textContent = errorMessage;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
  setTimeout(() => $("passphrase-input")?.focus(), 50);
}

function hideUnlockView() {
  $("unlock-view").hidden = true;
  $("app-shell").hidden = false;
}

/* ==========================================================================
   Rendering
   ========================================================================== */

function renderAll() {
  const snap = state.snapshot;
  if (!snap) return;

  $("demo-badge").hidden = !snap.demo;
  $("demo-banner").hidden = !snap.demo;
  $("enc-badge").hidden = !state.encrypted;
  $("btn-lock").hidden = !state.encrypted;
  $("kpi-tz-badge").textContent = getLocalTzLabel();

  renderHeroStatic();
  renderMobileGlanceGrid();
  renderProviders();
  renderSyncSummaryLog();
  renderSecretsChecklist();
  renderPushSettingsCards();
  if (state.chart) state.chart.setData(state.history);
  tickLiveCountdowns();
}

function renderHeroStatic() {
  const snap = state.snapshot;
  const providers = snap.providers || [];
  const configured = providers.filter((p) => p.status !== "unconfigured").length;
  const healthy = providers.filter((p) => p.status === "ok" || p.status === "stale").length;
  const pollInterval = snap.pollIntervalMinutes || 15;

  $("kpi-health-val").textContent = `${healthy} / ${configured || providers.length}`;
  $("kpi-health-sub").textContent = snap.demo
    ? "示例预览模式 · 配置 Secrets 启用云端采集"
    : `每 ${pollInterval} 分钟云端自动轮询`;

  let lowest = null;
  for (const p of providers) {
    for (const w of p.windows || []) {
      if (w.disabled || w.remainingPercent == null) continue;
      if (!lowest || w.remainingPercent < lowest.remainingPercent) {
        lowest = { providerName: p.name, label: w.label, remainingPercent: w.remainingPercent };
      }
    }
  }

  let lowestStatusText = "等待数据";
  let lowestStatusCls = "status-neutral";
  if (lowest) {
    $("kpi-lowest-val").textContent = `${lowest.remainingPercent}%`;
    if (lowest.remainingPercent <= 15) {
      lowestStatusText = "额度告急";
      lowestStatusCls = "status-crit";
    } else if (lowest.remainingPercent <= 35) {
      lowestStatusText = "注意余量";
      lowestStatusCls = "status-warn";
    } else {
      lowestStatusText = "状态充裕";
      lowestStatusCls = "status-ok";
    }
    $("kpi-lowest-status").textContent = lowestStatusText;
    $("kpi-lowest-status").className = `status-pill ${lowestStatusCls}`;
    $("kpi-lowest-sub").textContent = `${lowest.providerName} · ${lowest.label}`;
  } else {
    $("kpi-lowest-val").textContent = "--";
    $("kpi-lowest-status").textContent = lowestStatusText;
    $("kpi-lowest-status").className = "status-pill status-neutral";
    $("kpi-lowest-sub").textContent = "暂未采集到百分比窗口";
  }

  // Middle KPI tile: Daily push schedule if enabled, else automatic cloud sync status
  const syncValEl = $("kpi-qq-val");
  const syncStatusEl = $("kpi-qq-status");
  const syncSubEl = $("kpi-qq-sub");
  const pushMeta = state.meta?.push;
  if (syncValEl && syncStatusEl && syncSubEl) {
    if (pushMeta?.enabled && pushMeta.channels?.length > 0) {
      const hoursText = (pushMeta.digestHours || [17]).map(formatHourLabel).join(" / ");
      syncValEl.textContent = `每日 ${hoursText}`;
      syncStatusEl.textContent = "定时推送";
      syncStatusEl.className = "status-pill status-ok";
      syncSubEl.textContent = `已接入：${pushMeta.channels.join(" + ")}`;
    } else if (snap.demo) {
      syncValEl.textContent = "示例预览";
      syncStatusEl.textContent = "待接入";
      syncStatusEl.className = "status-pill status-neutral";
      syncSubEl.textContent = "配置 Secrets 后自动开启云端采集";
    } else {
      syncValEl.textContent = `${pollInterval} 分钟自动`;
      syncStatusEl.textContent = "云端运行";
      syncStatusEl.className = "status-pill status-ok";
      syncSubEl.textContent = "页面每 2 分钟 + 切回前台自动刷新";
    }
  }

  renderMobileTrendsKpis(lowest, lowestStatusText, lowestStatusCls, healthy, configured || providers.length, pollInterval);
}

function renderMobileTrendsKpis(lowest, statusText, statusCls, healthy, total, pollInterval) {
  const container = $("mobile-trends-kpis");
  if (!container) return;

  const lowVal = lowest ? `${lowest.remainingPercent}%` : "--";
  const lowSub = lowest ? `${lowest.providerName} · ${lowest.label}` : "暂未采集到百分比窗口";

  container.innerHTML = `
    <div class="kpi-tile">
      <div class="kpi-label">当前最紧缺窗口</div>
      <div class="kpi-value-row">
        <span class="kpi-value tabular">${escapeHtml(lowVal)}</span>
        <span class="status-pill ${statusCls}">${escapeHtml(statusText)}</span>
      </div>
      <div class="kpi-sub muted-text">${escapeHtml(lowSub)}</div>
    </div>
    <div class="kpi-tile">
      <div class="kpi-label">在线采集源</div>
      <div class="kpi-value-row">
        <span class="kpi-value tabular">${healthy} / ${total}</span>
        <span class="tz-chip tabular">${escapeHtml(getLocalTzLabel())}</span>
      </div>
      <div class="kpi-sub muted-text">每 ${pollInterval} 分钟云端自动同步</div>
    </div>
  `;
}

function pickGlanceWindow(provider) {
  const active = (provider.windows || []).filter((w) => !w.disabled);
  if (active.length === 0) return null;
  const withPct = active.filter((w) => w.remainingPercent != null);
  if (withPct.length > 0) {
    return withPct.reduce((best, w) => (w.remainingPercent < best.remainingPercent ? w : best), withPct[0]);
  }
  return active[0];
}

function renderMobileGlanceGrid() {
  const grid = $("mobile-glance-grid");
  if (!grid) return;
  const providers = state.snapshot?.providers || [];
  const nowMs = Date.now();

  grid.innerHTML = "";
  for (const p of providers) {
    const win = pickGlanceWindow(p);
    const shortName = SHORT_PROVIDER_NAMES[p.id] || p.name;

    let valText = "--";
    let toneCls = "tone-neutral";
    let subHtml = `<span class="glance-sub">待配置</span>`;

    if (p.status === "auth_expired" || p.status === "error") {
      valText = p.status === "auth_expired" ? "需更新" : "异常";
      toneCls = "tone-crit";
      subHtml = `<span class="glance-sub">点此查看详情</span>`;
    } else if (win) {
      if (win.remainingPercent != null) {
        valText = `${win.remainingPercent}%`;
        toneCls = getToneClass(win.remainingPercent);
      } else {
        valText = "已连接";
        toneCls = "tone-ok";
      }

      if (win.resetsAt) {
        const diff = Date.parse(win.resetsAt) - nowMs;
        subHtml = `<span class="glance-sub tabular" data-countdown-short-iso="${escapeHtml(win.resetsAt)}">${escapeHtml(formatCountdownShort(diff))}</span>`;
      } else {
        subHtml = `<span class="glance-sub">${escapeHtml(win.label || "在线正常")}</span>`;
      }
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "glance-pill";
    btn.dataset.jumpProvider = p.id;
    btn.innerHTML = `
      <div class="glance-top">
        <span class="glance-name">
          <span class="provider-dot" data-provider="${escapeHtml(p.id)}"></span>
          <span>${escapeHtml(shortName)}</span>
        </span>
        <span class="glance-val tabular ${toneCls}">${escapeHtml(valText)}</span>
      </div>
      ${subHtml}
    `;
    btn.addEventListener("click", () => jumpToProviderCard(p.id));
    grid.appendChild(btn);
  }
}

function jumpToProviderCard(providerId) {
  if (state.filter !== "all") {
    state.filter = "all";
    document.querySelectorAll(".filter-tab").forEach((b) => {
      const active = b.dataset.filter === "all";
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-selected", String(active));
    });
    renderProviders();
    tickLiveCountdowns();
  }

  const card = document.querySelector(`.provider-card[data-provider-id="${CSS.escape(providerId)}"]`);
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  card.classList.remove("is-highlighted");
  void card.offsetWidth;
  card.classList.add("is-highlighted");
  setTimeout(() => card.classList.remove("is-highlighted"), 1300);
}

function renderProviders() {
  const grid = $("providers-grid");
  const providers = (state.snapshot?.providers || []).filter(
    (p) => state.filter === "all" || p.category === state.filter,
  );

  grid.innerHTML = "";
  const nowMs = Date.now();

  for (const p of providers) {
    const pill = getStatusPill(p.status);
    const sourceText = SOURCE_LABELS[p.source] || p.source || "云端采集";

    const card = document.createElement("article");
    card.className = "provider-card";
    card.dataset.providerId = p.id;

    let bodyHtml = "";
    if (p.windows && p.windows.length > 0) {
      bodyHtml += `<div class="windows-list">`;
      for (const w of p.windows) {
        const tone = getToneClass(w.remainingPercent);
        const pctDisplay = w.remainingPercent != null ? `${w.remainingPercent}%` : "已连接";
        const barWidth = w.remainingPercent != null ? Math.max(0, Math.min(100, w.remainingPercent)) : 100;
        const countMeta =
          w.usedCount != null && w.limitCount != null
            ? `<span class="window-submetric tabular">${w.usedCount} / ${w.limitCount}${w.unit ? ` ${escapeHtml(w.unit)}` : ""}</span>`
            : w.limitCount != null
              ? `<span class="window-submetric tabular">上限 ${w.limitCount}${w.unit ? ` ${escapeHtml(w.unit)}` : ""}</span>`
              : "";

        const pace = computePace(w, nowMs);
        const paceMarkerHtml = pace
          ? `<div class="meter-pace-marker" style="left: ${pace.idealRemainingPct}%" title="按时间进度参考余量 ${pace.idealRemainingPct}%"></div>`
          : "";
        const paceTagHtml = pace
          ? `<span class="pace-tag${pace.fastBurn ? " is-fast" : ""}">${pace.label}</span>`
          : "";

        const resetIso = w.resetsAt || "";
        const exactText = resetIso ? `${formatExactResetTime(resetIso)} 刷新` : w.resetDescription || "无固定重置时间";

        bodyHtml += `
          <div class="window-row">
            <div class="window-top">
              <span class="window-label">${escapeHtml(w.label)}</span>
              <div class="window-metric">
                ${countMeta}
                <span class="window-percent tabular ${tone}">${escapeHtml(pctDisplay)}</span>
              </div>
            </div>
            <div class="meter-track" role="progressbar" aria-valuenow="${w.remainingPercent ?? 100}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHtml(p.name)} ${escapeHtml(w.label)}">
              <div class="meter-fill ${tone}" style="width: ${barWidth}%"></div>
              ${paceMarkerHtml}
            </div>
            <div class="window-countdown-row">
              <span class="countdown-live">
                <span class="countdown-prefix">距离刷新</span>
                <span class="tabular" data-countdown-iso="${escapeHtml(resetIso)}">${resetIso ? formatCountdownZh(Date.parse(resetIso) - nowMs) : "--"}</span>
                ${paceTagHtml}
              </span>
              <span class="tabular muted-text">${escapeHtml(exactText)}</span>
            </div>
          </div>
        `;
      }
      bodyHtml += `</div>`;
    }

    if (p.message) {
      const isErr = p.status === "error" || p.status === "auth_expired";
      bodyHtml += `<div class="provider-message${isErr ? " is-error" : ""}">${escapeHtml(p.message)}</div>`;
    } else if (p.status === "unconfigured" && p.setupHint) {
      bodyHtml += `<div class="provider-message">${escapeHtml(p.setupHint)}</div>`;
    }

    const footChips = [];
    if (p.extras?.credits) {
      const c = p.extras.credits;
      if (c.unlimited) footChips.push("Credits: 无限");
      else if (c.balance != null) footChips.push(`Credits 余额: $${c.balance}`);
    }
    if (p.extras?.resetCreditsCount) {
      footChips.push(`可用重置券: ${p.extras.resetCreditsCount} 张`);
    }
    if (p.extras?.rpmLimit) {
      footChips.push(`RPM 上限: ${p.extras.rpmLimit}/分`);
    }
    if (p.extras?.availableModelsCount) {
      footChips.push(`可用模型: ${p.extras.availableModelsCount} 个`);
    }
    if (p.extras?.rateLimitHitsToday > 0) {
      footChips.push(`今日 429 限流: ${p.extras.rateLimitHitsToday} 次`);
    }

    const fetchedStr = p.fetchedAt ? formatRelativeAgo(p.fetchedAt) : "--";

    card.innerHTML = `
      <div class="provider-head">
        <div class="provider-identity">
          <span class="provider-dot" data-provider="${escapeHtml(p.id)}"></span>
          <div class="provider-name-wrap">
            <h3 class="provider-name">
              <span>${escapeHtml(p.name)}</span>
              ${p.plan ? `<span class="plan-chip">${escapeHtml(p.plan)}</span>` : ""}
            </h3>
            <div class="provider-source">${escapeHtml(sourceText)}</div>
          </div>
        </div>
        <span class="status-pill ${pill.cls}">${pill.text}</span>
      </div>
      ${bodyHtml}
      <div class="provider-foot">
        <div class="foot-chips">
          ${footChips.length ? footChips.map((t) => `<span>${escapeHtml(t)}</span>`).join("<span>·</span>") : `<span>${p.status === "unconfigured" ? "未启用" : "实时倒计时已激活"}</span>`}
        </div>
        <span class="tabular" data-fetched-iso="${escapeHtml(p.fetchedAt || "")}">${escapeHtml(fetchedStr)}</span>
      </div>
    `;

    grid.appendChild(card);
  }
}

function tickLiveCountdowns() {
  const snap = state.snapshot;
  if (!snap) return;
  const nowMs = Date.now();

  const relSync = formatRelativeAgo(snap.generatedAt);
  $("sync-meta").textContent = `${relSync} · ${getLocalTzLabel()}`;

  const mobileLastSyncEl = $("mobile-last-sync");
  if (mobileLastSyncEl) {
    mobileLastSyncEl.textContent = snap.generatedAt
      ? `${formatExactResetTime(snap.generatedAt)}（${relSync}）`
      : "--";
  }

  document.querySelectorAll("[data-countdown-iso]").forEach((el) => {
    const iso = el.getAttribute("data-countdown-iso");
    if (!iso) return;
    el.textContent = formatCountdownZh(Date.parse(iso) - nowMs);
  });

  document.querySelectorAll("[data-countdown-short-iso]").forEach((el) => {
    const iso = el.getAttribute("data-countdown-short-iso");
    if (!iso) return;
    el.textContent = formatCountdownShort(Date.parse(iso) - nowMs);
  });

  let soonest = null;
  for (const p of snap.providers || []) {
    if (p.status === "unconfigured") continue;
    for (const w of p.windows || []) {
      if (w.disabled || !w.resetsAt) continue;
      const resetMs = Date.parse(w.resetsAt);
      if (!Number.isFinite(resetMs)) continue;
      const diff = resetMs - nowMs;
      if (diff <= 0) continue;
      if (!soonest || diff < soonest.diff) {
        soonest = {
          providerName: p.name,
          windowLabel: w.label,
          remainingPercent: w.remainingPercent,
          resetsAt: w.resetsAt,
          windowSeconds: w.windowSeconds || 18000,
          diff,
        };
      }
    }
  }

  if (soonest) {
    $("spotlight-provider").textContent = soonest.providerName;
    $("spotlight-countdown").textContent = formatCountdownClock(soonest.diff);
    const remPart = soonest.remainingPercent != null ? ` · 当前剩余 ${soonest.remainingPercent}%` : "";
    $("spotlight-window").textContent = `${soonest.windowLabel}${remPart}`;
    $("spotlight-exact-time").textContent = `将于 ${formatExactResetTime(soonest.resetsAt)} 刷新`;

    const totalMs = soonest.windowSeconds * 1000;
    const elapsedPct = Math.max(2, Math.min(100, ((totalMs - soonest.diff) / totalMs) * 100));
    $("spotlight-progress-fill").style.width = `${elapsedPct.toFixed(1)}%`;
  } else {
    $("spotlight-provider").textContent = "等待同步";
    $("spotlight-countdown").textContent = "00:00:00";
    $("spotlight-window").textContent = "暂无待刷新窗口";
    $("spotlight-exact-time").textContent = "点击底部「刷新」或右上角「云端刷新」触发采集";
    $("spotlight-progress-fill").style.width = "100%";
  }
}

function startLiveTick() {
  if (state.timerId) clearInterval(state.timerId);
  state.timerId = setInterval(tickLiveCountdowns, 1000);
}

let autoRefreshTimer = null;
async function checkForNewCloudSnapshot() {
  if (document.hidden || !state.snapshot) return;
  try {
    const latestMeta = await fetchJsonNoCache("./data/meta.json");
    if (latestMeta?.generatedAt && latestMeta.generatedAt !== state.meta?.generatedAt) {
      await loadDashboardData({ silent: true });
      showToast("已自动同步最新云端额度");
    }
  } catch {
    // Ignore transient network errors
  }
}

function startAutoRefreshPoll() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(checkForNewCloudSnapshot, 2 * 60 * 1000);
}

function renderSyncSummaryLog() {
  const el = $("drawer-sync-log");
  const snap = state.snapshot;
  if (!el || !snap) return;

  const providers = snap.providers || [];
  const healthy = providers.filter((p) => p.status === "ok" || p.status === "stale").length;
  const pushMeta = state.meta?.push;
  const pushDesc =
    pushMeta?.enabled && pushMeta.channels?.length > 0
      ? `每日 ${(pushMeta.digestHours || [17]).map(formatHourLabel).join(" / ")}（${pushMeta.channels.join(" + ")}）`
      : "未开启（可在「定时推送」标签开启）";

  const lines = [
    `<div><strong>最近云端采集：</strong>${escapeHtml(formatExactResetTime(snap.generatedAt))}（${escapeHtml(formatRelativeAgo(snap.generatedAt))}）</div>`,
    `<div><strong>在线采集源：</strong>${healthy} / ${providers.length} 个正常返回</div>`,
    `<div><strong>每日定时推送：</strong>${escapeHtml(pushDesc)}</div>`,
  ];
  el.innerHTML = lines.join("");
}

function renderSecretsChecklist() {
  const container = $("secrets-checklist");
  if (!container) return;
  const providers = state.snapshot?.providers || [];
  const statusById = Object.fromEntries(providers.map((p) => [p.id, p.status]));

  container.innerHTML = SECRETS_GUIDE.map((item) => {
    let badge = `<span class="status-pill status-neutral">可选 / 待配置</span>`;
    if (!state.snapshot?.demo) {
      if (item.providerId === "security") {
        badge = state.encrypted
          ? `<span class="status-pill status-ok">已启用加密</span>`
          : `<span class="status-pill status-neutral">未启用</span>`;
      } else {
        const st = statusById[item.providerId];
        if (st === "ok") badge = `<span class="status-pill status-ok">运行中</span>`;
        else if (st === "auth_expired") badge = `<span class="status-pill status-crit">需更新</span>`;
      }
    }

    return `
      <div class="secret-item">
        <div class="secret-item-head">
          <code>${escapeHtml(item.key)}</code>
          ${badge}
        </div>
        <div class="secret-item-desc">${escapeHtml(item.desc)}</div>
      </div>
    `;
  }).join("");
}

/* ==========================================================================
   Daily Scheduled Mobile Push UI (Web Push + Bark + ntfy)
   ========================================================================== */

function detectBrowserDeviceLabel() {
  const ua = navigator.userAgent || "";
  const isIPad = /iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isIPhone = /iPhone/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isFirefox = /Firefox|FxiOS/i.test(ua);
  const isEdge = /Edg/i.test(ua);
  const isChrome = /Chrome|CriOS/i.test(ua) && !isEdge;
  const isSafari = /Safari/i.test(ua) && !isChrome && !isFirefox && !isEdge;

  const os = isIPad ? "iPad" : isIPhone ? "iPhone" : isAndroid ? "Android" : "桌面";
  const browser = isFirefox ? "Firefox" : isEdge ? "Edge" : isChrome ? "Chrome" : isSafari ? "Safari" : "浏览器";
  return `${os} ${browser}`;
}

function isWebPushSupportedHere() {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window &&
    (window.location.protocol === "https:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
  );
}

function urlBase64ToUint8Array(base64Url) {
  const pad = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const b64 = (base64Url + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function generateRandomNtfyTopic() {
  const bytes = new Uint8Array(6);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `qp-${hex}`;
}

async function detectLocalWebPushSubscription() {
  state.pushDraft.localWebPushSupported = isWebPushSupportedHere();
  if (!state.pushDraft.localWebPushSupported) {
    state.pushDraft.localWebPushSubscribed = false;
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    state.pushDraft.localWebPushSubscribed = Boolean(sub);
    if (sub && !state.pushDraft.pendingWebPushSubscription) {
      const json = sub.toJSON();
      if (json?.endpoint && json?.keys?.p256dh && json?.keys?.auth) {
        state.pushDraft.pendingWebPushSubscription = {
          endpoint: json.endpoint,
          keys: json.keys,
          label: detectBrowserDeviceLabel(),
        };
      }
    }
    renderPushSettingsCards();
  } catch {
    // Ignore unsupported SW context
  }
}

function syncPushDraftFromMeta(pushMeta) {
  const d = state.pushDraft;
  d.localWebPushSupported = isWebPushSupportedHere();

  if (pushMeta) {
    d.enabled = pushMeta.updatedAt ? Boolean(pushMeta.enabled) : true;
    d.digestHours = Array.isArray(pushMeta.digestHours) && pushMeta.digestHours.length > 0 ? [...pushMeta.digestHours] : [17];
    d.timeZone = pushMeta.timeZone || "Asia/Shanghai";
    d.thresholdAlerts = Boolean(pushMeta.thresholdAlerts);
  }

  if (!d.initialized) {
    d.initialized = true;
    if (pushMeta?.hasBark && !pushMeta?.webPushCount) {
      d.activeChannel = "bark";
    } else if (pushMeta?.hasNtfy && !pushMeta?.webPushCount) {
      d.activeChannel = "ntfy";
    } else if (!d.localWebPushSupported) {
      // On iPad Firefox (where iOS restricts Web Push), default straight to Bark (or ntfy)
      const ua = navigator.userAgent || "";
      const isAppleTouch = /iPad|iPhone/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      d.activeChannel = isAppleTouch ? "bark" : "ntfy";
    } else {
      d.activeChannel = "webpush";
    }
  }
}

async function requestLocalWebPushPermission() {
  const pushMeta = state.meta?.push;
  const vapidKey = pushMeta?.vapidPublicKey || "";

  if (!isWebPushSupportedHere()) {
    showToast("当前浏览器不支持网页直推，请改用 Bark 或 ntfy");
    return false;
  }
  if (!vapidKey) {
    state.pushDraft.feedback = {
      type: "info",
      text: "云端推送密钥正在初始化（首次运行后自动生成），请先点击一次下方「保存推送设置」或等待 15 分钟自动采集后再授权本机通知。",
    };
    renderPushSettingsCards();
    return false;
  }

  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      state.pushDraft.feedback = {
        type: "err",
        text: "浏览器未授予通知权限，请在系统或浏览器地址栏设置中允许本站通知后重试。",
      };
      renderPushSettingsCards();
      return false;
    }

    const reg = (await navigator.serviceWorker.ready) || (await navigator.serviceWorker.register("./sw.js"));
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    }

    const json = sub.toJSON();
    if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) {
      throw new Error("浏览器返回的订阅信息不完整");
    }

    state.pushDraft.localWebPushSubscribed = true;
    state.pushDraft.removeWebPushEndpoint = "";
    state.pushDraft.pendingWebPushSubscription = {
      endpoint: json.endpoint,
      keys: json.keys,
      label: detectBrowserDeviceLabel(),
    };
    state.pushDraft.feedback = {
      type: "ok",
      text: `本机（${detectBrowserDeviceLabel()}）已授权推送！请点击下方「保存推送设置」或「保存并测试推送」同步到云端。`,
    };
    renderPushSettingsCards();
    showToast("已获得本机通知授权，请点保存生效");
    return true;
  } catch (err) {
    state.pushDraft.feedback = {
      type: "err",
      text: `授权浏览器推送失败：${err.message}`,
    };
    renderPushSettingsCards();
    return false;
  }
}

async function unsubscribeLocalWebPush() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      state.pushDraft.removeWebPushEndpoint = sub.endpoint;
      await sub.unsubscribe();
    }
    state.pushDraft.localWebPushSubscribed = false;
    state.pushDraft.pendingWebPushSubscription = null;
    state.pushDraft.feedback = {
      type: "info",
      text: "已取消本机浏览器订阅，点击「保存推送设置」即可从云端移除该设备。",
    };
    renderPushSettingsCards();
  } catch (err) {
    showToast(`取消订阅失败：${err.message}`);
  }
}

function buildPushCardMarkup(prefix) {
  const d = state.pushDraft;
  const pushMeta = state.meta?.push || {};
  const allHours = [...new Set([...PRESET_PUSH_HOURS, ...d.digestHours])].sort((a, b) => a - b);

  const boundChannels = pushMeta.channels || [];
  const statusPill =
    pushMeta.enabled && boundChannels.length > 0
      ? `<span class="status-pill status-ok">每日 ${escapeHtml((pushMeta.digestHours || [17]).map(formatHourLabel).join("/"))}</span>`
      : boundChannels.length > 0
        ? `<span class="status-pill status-neutral">已暂停</span>`
        : `<span class="status-pill status-neutral">未配置</span>`;

  const customHourOptions = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${formatHourLabel(h)}</option>`).join("");

  const webPushSectionHtml = d.localWebPushSupported
    ? `
      <div class="push-bound-row">
        <span>本机（${escapeHtml(detectBrowserDeviceLabel())}）</span>
        <span class="status-pill ${d.localWebPushSubscribed ? "status-ok" : "status-neutral"}">
          ${d.localWebPushSubscribed ? "已授权" : "未授权"}
        </span>
      </div>
      <div>云端已绑定：<strong>${pushMeta.webPushCount || 0} 台设备</strong>${pushMeta.webPushDevices?.length ? `（${escapeHtml(pushMeta.webPushDevices.join("、"))}）` : ""}</div>
      <div class="btn-row">
        <button type="button" class="btn btn-secondary btn-sm" data-push-action="authorize-webpush" style="flex:1">
          ${d.localWebPushSubscribed ? "重新绑定本机通知" : "开启本机浏览器通知授权"}
        </button>
        ${d.localWebPushSubscribed ? `<button type="button" class="btn btn-ghost btn-sm" data-push-action="unsub-webpush">取消本机</button>` : ""}
      </div>
      <div style="font-size:0.74rem;">免装任何其他 App，适用于 <strong>Android Firefox</strong>、Chrome/Edge 及 <strong>iPad Safari 桌面 App</strong>。</div>
    `
    : `
      <div><strong>当前浏览器不支持网页直推</strong>（例如 iPad 版 Firefox 受 iOS 系统限制）。</div>
      <div>建议直接切到右侧 <strong>Bark（iPad 原生推送，国内直连极稳）</strong> 或 <strong>ntfy（Android/iPad 通用免费 App）</strong>；或者用 Safari 将本站添加到桌面后再开启直推。</div>
    `;

  const barkSectionHtml = `
    <div class="push-bound-row">
      <span>Bark 原生推送（推荐 iPad / iPhone）</span>
      <span class="status-pill ${pushMeta.hasBark && !d.clearBark ? "status-ok" : "status-neutral"}">
        ${pushMeta.hasBark && !d.clearBark ? "已绑定" : "未绑定"}
      </span>
    </div>
    <div>在 App Store 安装免费应用 <strong>Bark</strong>，复制你的推送链接粘贴到下方（点击推送可直接打开本看板）：</div>
    <input
      type="url"
      class="text-input mono"
      data-push-field="barkInput"
      value="${escapeHtml(d.barkInput)}"
      placeholder="${pushMeta.hasBark && !d.clearBark ? "已安全保存在云端（留空即保持不变）" : "https://api.day.app/你的Key"}"
      autocomplete="off"
    />
    ${pushMeta.hasBark && !d.clearBark ? `<button type="button" class="btn btn-ghost btn-sm" data-push-action="clear-bark" style="align-self:flex-start;">解绑 Bark</button>` : ""}
  `;

  const ntfySectionHtml = `
    <div class="push-bound-row">
      <span>ntfy 免费推送（Android + iPad 通用）</span>
      <span class="status-pill ${pushMeta.hasNtfy && !d.clearNtfy ? "status-ok" : "status-neutral"}">
        ${pushMeta.hasNtfy && !d.clearNtfy ? "已绑定" : "未绑定"}
      </span>
    </div>
    <div>安装开源免费应用 <strong>ntfy</strong>（无需注册），在手机和 iPad 同时订阅下方私密频道名：</div>
    <input
      type="text"
      class="text-input mono"
      data-push-field="ntfyTopicInput"
      value="${escapeHtml(d.ntfyTopicInput)}"
      placeholder="${pushMeta.hasNtfy && !d.clearNtfy ? "已安全保存在云端（留空即保持不变）" : "例如 qp-a7f3c91b2e84"}"
      autocomplete="off"
    />
    <div class="btn-row">
      <button type="button" class="btn btn-secondary btn-sm" data-push-action="gen-ntfy" style="flex:1">随机生成私密频道</button>
      <button type="button" class="btn btn-secondary btn-sm" data-push-action="copy-ntfy">复制频道名</button>
      ${pushMeta.hasNtfy && !d.clearNtfy ? `<button type="button" class="btn btn-ghost btn-sm" data-push-action="clear-ntfy">解绑</button>` : ""}
    </div>
  `;

  const feedbackHtml = d.feedback
    ? `<div class="push-feedback ${d.feedback.type === "ok" ? "is-ok" : d.feedback.type === "err" ? "is-err" : ""}">${escapeHtml(d.feedback.text)}</div>`
    : "";

  return `
    <div class="mobile-panel-card" data-push-card="${prefix}">
      <div class="mobile-panel-head">
        <div class="push-head-row">
          <h2>每日定时推送</h2>
          ${statusPill}
        </div>
        <p class="muted-text">每天在指定时间自动将 4 项 AI 剩余额度与刷新倒计时推送到手机 / iPad，无需聊天机器人。</p>
      </div>

      <div class="push-toggle-row">
        <div class="push-toggle-copy">
          <span class="push-toggle-title">开启每日定时推送</span>
          <span class="push-toggle-sub">关闭后仅在后台静默刷新网页，不打扰</span>
        </div>
        <label class="switch" aria-label="开启每日定时推送">
          <input type="checkbox" data-push-toggle="enabled" ${d.enabled ? "checked" : ""} />
          <span class="switch-slider"></span>
        </label>
      </div>

      <div class="push-section-block">
        <div class="field-label" style="margin-bottom:0;">每日推送时间（北京时间 UTC+8，可多选）</div>
        <div class="hour-chip-grid">
          ${allHours
            .map(
              (h) => `
            <button type="button" class="hour-chip${d.digestHours.includes(h) ? " is-active" : ""}" data-push-hour="${h}">
              ${formatHourLabel(h)}
            </button>`,
            )
            .join("")}
        </div>
        <div class="push-custom-hour-row">
          <select class="select-input" data-push-select="customHour" aria-label="选择自定义整点">
            ${customHourOptions}
          </select>
          <button type="button" class="btn btn-secondary btn-sm" data-push-action="add-hour">+ 添加时段</button>
        </div>
      </div>

      <div class="push-section-block">
        <div class="field-label" style="margin-bottom:0;">推送方式（支持同时绑定多个）</div>
        <div class="push-channel-tabs" role="tablist">
          <button type="button" class="push-channel-tab${d.activeChannel === "webpush" ? " is-active" : ""}" data-push-channel="webpush">浏览器直推</button>
          <button type="button" class="push-channel-tab${d.activeChannel === "bark" ? " is-active" : ""}" data-push-channel="bark">Bark (iPad)</button>
          <button type="button" class="push-channel-tab${d.activeChannel === "ntfy" ? " is-active" : ""}" data-push-channel="ntfy">ntfy (通用)</button>
        </div>

        <div class="push-channel-pane" ${d.activeChannel !== "webpush" ? "hidden" : ""}>${webPushSectionHtml}</div>
        <div class="push-channel-pane" ${d.activeChannel !== "bark" ? "hidden" : ""}>${barkSectionHtml}</div>
        <div class="push-channel-pane" ${d.activeChannel !== "ntfy" ? "hidden" : ""}>${ntfySectionHtml}</div>
      </div>

      <label class="checkbox-row">
        <input type="checkbox" data-push-toggle="thresholdAlerts" ${d.thresholdAlerts ? "checked" : ""} />
        <span>同时在任意额度低于 20% 或刷新恢复时额外提醒</span>
      </label>

      <div class="btn-row">
        <button type="button" class="btn btn-primary" data-push-action="save" style="flex:1" ${d.saving ? "disabled" : ""}>
          ${d.saving ? "正在保存…" : "保存推送设置"}
        </button>
        <button type="button" class="btn btn-secondary" data-push-action="save-and-test" ${d.saving ? "disabled" : ""}>
          测试推送
        </button>
      </div>

      ${feedbackHtml}
    </div>
  `;
}

function wirePushCardEvents(container, source) {
  container.querySelector('[data-push-toggle="enabled"]')?.addEventListener("change", (e) => {
    state.pushDraft.enabled = Boolean(e.target.checked);
    renderPushSettingsCards();
  });

  container.querySelector('[data-push-toggle="thresholdAlerts"]')?.addEventListener("change", (e) => {
    state.pushDraft.thresholdAlerts = Boolean(e.target.checked);
    renderPushSettingsCards();
  });

  container.querySelectorAll("[data-push-hour]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const h = Number(btn.dataset.pushHour);
      const list = state.pushDraft.digestHours;
      if (list.includes(h)) {
        if (list.length <= 1) {
          showToast("至少保留一个每日推送时间");
          return;
        }
        state.pushDraft.digestHours = list.filter((x) => x !== h);
      } else {
        state.pushDraft.digestHours = [...list, h].sort((a, b) => a - b);
      }
      renderPushSettingsCards();
    });
  });

  container.querySelector('[data-push-action="add-hour"]')?.addEventListener("click", () => {
    const sel = container.querySelector('[data-push-select="customHour"]');
    const h = Number(sel?.value);
    if (Number.isInteger(h) && h >= 0 && h <= 23) {
      if (!state.pushDraft.digestHours.includes(h)) {
        state.pushDraft.digestHours = [...state.pushDraft.digestHours, h].sort((a, b) => a - b);
      }
      renderPushSettingsCards();
    }
  });

  container.querySelectorAll("[data-push-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pushDraft.activeChannel = btn.dataset.pushChannel || "webpush";
      renderPushSettingsCards();
    });
  });

  container.querySelector('[data-push-field="barkInput"]')?.addEventListener("input", (e) => {
    state.pushDraft.barkInput = e.target.value;
    if (e.target.value.trim()) state.pushDraft.clearBark = false;
  });

  container.querySelector('[data-push-field="ntfyTopicInput"]')?.addEventListener("input", (e) => {
    state.pushDraft.ntfyTopicInput = e.target.value;
    if (e.target.value.trim()) state.pushDraft.clearNtfy = false;
  });

  container.querySelector('[data-push-action="authorize-webpush"]')?.addEventListener("click", () => {
    requestLocalWebPushPermission();
  });

  container.querySelector('[data-push-action="unsub-webpush"]')?.addEventListener("click", () => {
    unsubscribeLocalWebPush();
  });

  container.querySelector('[data-push-action="clear-bark"]')?.addEventListener("click", () => {
    state.pushDraft.clearBark = true;
    state.pushDraft.barkInput = "";
    renderPushSettingsCards();
    showToast("已标记解绑 Bark，请点击保存生效");
  });

  container.querySelector('[data-push-action="clear-ntfy"]')?.addEventListener("click", () => {
    state.pushDraft.clearNtfy = true;
    state.pushDraft.ntfyTopicInput = "";
    renderPushSettingsCards();
    showToast("已标记解绑 ntfy，请点击保存生效");
  });

  container.querySelector('[data-push-action="gen-ntfy"]')?.addEventListener("click", () => {
    const topic = generateRandomNtfyTopic();
    state.pushDraft.ntfyTopicInput = topic;
    state.pushDraft.clearNtfy = false;
    renderPushSettingsCards();
    showToast(`已生成私密频道：${topic}`);
  });

  container.querySelector('[data-push-action="copy-ntfy"]')?.addEventListener("click", async () => {
    const val = state.pushDraft.ntfyTopicInput.trim();
    if (!val) {
      showToast("请先输入或点击「随机生成私密频道」");
      return;
    }
    try {
      await navigator.clipboard.writeText(val);
      showToast(`已复制频道名：${val}`);
    } catch {
      showToast("复制失败，请手动长按复制");
    }
  });

  container.querySelector('[data-push-action="save"]')?.addEventListener("click", () => {
    saveDailyPushConfig({ testPush: false, source });
  });

  container.querySelector('[data-push-action="save-and-test"]')?.addEventListener("click", () => {
    saveDailyPushConfig({ testPush: true, source });
  });
}

function renderPushSettingsCards() {
  const mobileMount = $("mobile-push-card-mount");
  const drawerMount = $("drawer-push-card-mount");

  if (mobileMount) {
    mobileMount.innerHTML = buildPushCardMarkup("mobile");
    wirePushCardEvents(mobileMount, "mobile");
  }
  if (drawerMount) {
    drawerMount.innerHTML = buildPushCardMarkup("drawer");
    wirePushCardEvents(drawerMount, "desktop");
  }
}

async function saveDailyPushConfig({ testPush = false, source = "mobile" } = {}) {
  const repo = getSavedGhRepo(source);
  const pat = getSavedGhPat(source);
  const d = state.pushDraft;

  if (!pat) {
    d.feedback = {
      type: "err",
      text: "请先填写并保存本仓库的 GitHub PAT（与电脑 Antigravity 同步共用同一个即可，需 Contents: Write 权限），再保存推送设置。",
    };
    renderPushSettingsCards();
    showToast("请先填写本机 GitHub PAT");
    if (source === "mobile") {
      setTimeout(() => $("m-gh-pat-input")?.focus(), 120);
    } else {
      switchDrawerTab("actions");
      setTimeout(() => $("gh-pat-input")?.focus(), 120);
    }
    return;
  }

  // If user chose Web Push tab and has no channel bound yet, request browser notification permission right away
  const pushMeta = state.meta?.push || {};
  const hasAnyExistingOrNewChannel =
    Boolean(d.pendingWebPushSubscription) ||
    Boolean(d.barkInput.trim()) ||
    Boolean(d.ntfyTopicInput.trim()) ||
    (pushMeta.webPushCount || 0) > 0 ||
    (pushMeta.hasBark && !d.clearBark) ||
    (pushMeta.hasNtfy && !d.clearNtfy);

  if (testPush && !hasAnyExistingOrNewChannel) {
    if (d.activeChannel === "webpush" && d.localWebPushSupported && pushMeta.vapidPublicKey) {
      const ok = await requestLocalWebPushPermission();
      if (!ok) return;
    } else {
      d.feedback = {
        type: "err",
        text: "请先完成至少一种推送方式（开启浏览器直推授权、粘贴 Bark 地址，或生成 ntfy 频道）后再测试推送。",
      };
      renderPushSettingsCards();
      return;
    }
  }

  d.saving = true;
  d.feedback = {
    type: "info",
    text: testPush ? "正在保存推送配置并下发测试通知…" : "正在加密提交每日定时推送配置到云端…",
  };
  renderPushSettingsCards();

  const secretsPayload = {};
  if (d.barkInput.trim()) secretsPayload.barkUrl = d.barkInput.trim();
  if (d.ntfyTopicInput.trim()) {
    secretsPayload.ntfyTopic = d.ntfyTopicInput.trim();
    secretsPayload.ntfyServer = "https://ntfy.sh";
  }
  if (d.pendingWebPushSubscription) {
    secretsPayload.addWebPushSubscription = d.pendingWebPushSubscription;
  }
  if (d.removeWebPushEndpoint) {
    secretsPayload.removeWebPushEndpoint = d.removeWebPushEndpoint;
  }

  const clientPayload = {
    enabled: d.enabled,
    digestHours: d.digestHours,
    timeZone: d.timeZone || "Asia/Shanghai",
    thresholdAlerts: d.thresholdAlerts,
    clearBark: d.clearBark,
    clearNtfy: d.clearNtfy,
    testPush: Boolean(testPush),
  };

  try {
    if (Object.keys(secretsPayload).length > 0) {
      if (state.encrypted && state.activePassphrase) {
        clientPayload.encryptedSecrets = await encryptEnvelopeWeb(secretsPayload, state.activePassphrase);
      } else {
        Object.assign(clientPayload, secretsPayload);
      }
    }

    const prevGeneratedAt = state.meta?.generatedAt || state.snapshot?.generatedAt || null;
    const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${pat}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        event_type: "update-push-config",
        client_payload: clientPayload,
      }),
    });

    if (res.status !== 204 && !res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.message || `HTTP ${res.status}`);
    }

    // Clear one-shot inputs after dispatch
    d.barkInput = "";
    d.ntfyTopicInput = "";
    d.clearBark = false;
    d.clearNtfy = false;
    d.removeWebPushEndpoint = "";
    d.saving = false;
    d.feedback = {
      type: "info",
      text: testPush
        ? "指令已下发！云端正在加密保存并发送测试通知（通常 35–60 秒送达手机）…"
        : "指令已下发！云端正在加密写入配置并同步状态（约 35–60 秒自动更新）…",
    };
    renderPushSettingsCards();
    showToast(testPush ? "已触发保存并测试推送" : "已提交每日推送配置");

    // Auto-poll meta.json until updated
    const myPoll = ++state.pushPollSeq;
    const startedAt = Date.now();
    while (Date.now() - startedAt < 120 * 1000) {
      await new Promise((r) => setTimeout(r, 5000));
      if (myPoll !== state.pushPollSeq) return;
      try {
        const latestMeta = await fetchJsonNoCache("./data/meta.json");
        if (latestMeta?.generatedAt && latestMeta.generatedAt !== prevGeneratedAt) {
          await loadDashboardData({ silent: true });
          state.pushDraft.feedback = {
            type: "ok",
            text: testPush
              ? "配置已安全生效并发送测试推送！请检查手机 / iPad 通知栏。"
              : `每日定时推送设置已生效！（每日 ${state.pushDraft.digestHours.map(formatHourLabel).join(" / ")}）`,
          };
          renderPushSettingsCards();
          showToast(testPush ? "测试推送已发出！" : "每日定时推送设置已生效！");
          return;
        }
      } catch {
        // Keep waiting
      }
    }
  } catch (err) {
    d.saving = false;
    d.feedback = {
      type: "err",
      text: `保存失败：${err.message}（请确认本机 PAT 具备本仓库 Contents: Read and write 权限）`,
    };
    renderPushSettingsCards();
    showToast(`保存失败：${err.message}`);
  }
}

/* ==========================================================================
   Remote GitHub Actions Trigger + Live 3-Step Auto-Polling Tracker
   ========================================================================== */

function inferDefaultRepoSlug() {
  const saved = localStorage.getItem(STORAGE_KEYS.ghRepo);
  if (saved) return saved;
  const host = window.location.hostname;
  if (host.endsWith(".github.io")) {
    const owner = host.replace(/\.github\.io$/, "");
    const firstSeg = window.location.pathname.split("/").filter(Boolean)[0];
    if (owner && firstSeg) return `${owner}/${firstSeg}`;
  }
  return "sharkbeemaker/Quota-Dashboard";
}

function getSavedGhRepo(source) {
  return (
    (source === "mobile" ? $("m-gh-repo-input")?.value : $("gh-repo-input")?.value) ||
    localStorage.getItem(STORAGE_KEYS.ghRepo) ||
    inferDefaultRepoSlug()
  ).trim();
}

function getSavedGhPat(source) {
  return (
    (source === "mobile" ? $("m-gh-pat-input")?.value : $("gh-pat-input")?.value) ||
    localStorage.getItem(STORAGE_KEYS.ghPat) ||
    ""
  ).trim();
}

function syncGhInputsFromStorage() {
  const repo = inferDefaultRepoSlug();
  const pat = localStorage.getItem(STORAGE_KEYS.ghPat) || "";
  if ($("gh-repo-input")) $("gh-repo-input").value = repo;
  if ($("gh-pat-input")) $("gh-pat-input").value = pat;
  if ($("m-gh-repo-input")) $("m-gh-repo-input").value = repo;
  if ($("m-gh-pat-input")) $("m-gh-pat-input").value = pat;
}

function saveGhConfig(repoVal, patVal) {
  const repo = (repoVal || "").trim() || inferDefaultRepoSlug();
  const pat = (patVal || "").trim();
  localStorage.setItem(STORAGE_KEYS.ghRepo, repo);
  if (pat) localStorage.setItem(STORAGE_KEYS.ghPat, pat);
  else localStorage.removeItem(STORAGE_KEYS.ghPat);
  syncGhInputsFromStorage();
  showToast("已保存至本机浏览器");
}

function clearGhConfig() {
  localStorage.removeItem(STORAGE_KEYS.ghPat);
  syncGhInputsFromStorage();
  showToast("已清除本地 Token");
}

function setMobileSyncTracker({ visible = true, step = 1, doneAll = false, title = "", detail = "" }) {
  const box = $("mobile-sync-status");
  if (!box) return;
  box.hidden = !visible;
  if (!visible) return;
  if ($("mobile-sync-title")) $("mobile-sync-title").textContent = title;
  if ($("mobile-sync-detail")) $("mobile-sync-detail").textContent = detail;

  box.querySelectorAll(".sync-step").forEach((el) => {
    const n = Number(el.dataset.step);
    el.classList.remove("is-active", "is-done");
    if (doneAll || n < step) el.classList.add("is-done");
    else if (n === step) el.classList.add("is-active");
  });
}

async function pollUntilNewSnapshot({ prevGeneratedAt, repo, pollToken }) {
  const startedAt = Date.now();
  const maxWaitMs = 120 * 1000;
  const intervalMs = 5000;

  while (Date.now() - startedAt < maxWaitMs) {
    await new Promise((r) => setTimeout(r, intervalMs));
    if (pollToken !== state.syncPollSeq) return;

    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    setMobileSyncTracker({
      visible: true,
      step: 2,
      title: "云端正在采集 4 项最新额度并发布…",
      detail: `已等待 ${elapsedSec} 秒（通常 35–60 秒自动完成）`,
    });

    try {
      const latestMeta = await fetchJsonNoCache("./data/meta.json");
      if (latestMeta?.generatedAt && latestMeta.generatedAt !== prevGeneratedAt) {
        if (pollToken !== state.syncPollSeq) return;
        await loadDashboardData({ silent: true });
        setMobileSyncTracker({
          visible: true,
          step: 3,
          doneAll: true,
          title: "已更新至最新云端额度！",
          detail: `本次采集耗时约 ${elapsedSec} 秒，所有卡片与倒计时已刷新。`,
        });
        const fb = $("dispatch-feedback");
        if (fb) {
          fb.hidden = false;
          fb.className = "feedback-box is-ok";
          fb.textContent = `云端采集与部署已完成（耗时 ${elapsedSec} 秒），页面已自动刷新至最新额度！`;
        }
        showToast("已更新至最新额度！");
        return;
      }
    } catch {
      // Keep polling
    }
  }

  if (pollToken !== state.syncPollSeq) return;
  setMobileSyncTracker({
    visible: true,
    step: 2,
    title: "云端部署稍慢，页面稍后会自动同步",
    detail: "你也可以点上方「仅重新拉取云端最新快照」手动检查。",
  });
  const fb = $("dispatch-feedback");
  if (fb) {
    fb.hidden = false;
    fb.className = "feedback-box";
    fb.innerHTML = `云端任务可能仍在排队或发布，页面将在后台自动检测更新。<br /><a href="https://github.com/${escapeHtml(repo)}/actions" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">前往 GitHub Actions 查看实时状态 ↗</a>`;
  }
}

async function triggerCloudRefresh({ source = "desktop" } = {}) {
  const repo = getSavedGhRepo(source);
  const pat = getSavedGhPat(source);
  const fb = $("dispatch-feedback");

  if (!pat) {
    if (source === "mobile") {
      switchMobileTab("settings");
      showToast("请先在此填写 GitHub PAT（仅存本机），保存后即可一键刷新");
      setTimeout(() => $("m-gh-pat-input")?.focus(), 180);
    } else if (fb) {
      fb.hidden = false;
      fb.className = "feedback-box is-err";
      fb.textContent = "请先在上方填写具有本仓库 Contents: Write 或 Actions: Write 权限的 GitHub PAT。";
    }
    return;
  }

  const triggerButtons = [$("btn-trigger-collect"), $("btn-mobile-live-refresh")].filter(Boolean);
  triggerButtons.forEach((b) => (b.disabled = true));

  const prevGeneratedAt = state.meta?.generatedAt || state.snapshot?.generatedAt || null;
  const pollToken = ++state.syncPollSeq;

  setMobileSyncTracker({
    visible: true,
    step: 1,
    title: "正在向 GitHub Actions 发送指令…",
    detail: `目标仓库：${repo}`,
  });

  if (fb) {
    fb.hidden = false;
    fb.className = "feedback-box";
    fb.textContent = "正在向 GitHub Actions 发送触发指令…";
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${pat}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };

  try {
    // Try repository_dispatch (works with Contents: Write PAT shared with Antigravity sync), fallback to workflow_dispatch
    let res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event_type: "manual-refresh", client_payload: { source } }),
    });

    if (res.status === 403 || res.status === 404) {
      res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/poll-quota.yml/dispatches`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ref: "main", inputs: { notify_mode: "smart" } }),
      });
    }

    if (res.status === 204 || res.ok) {
      setMobileSyncTracker({
        visible: true,
        step: 2,
        title: "已下发云端采集，正在等待新快照…",
        detail: "通常 35–60 秒完成，无需手动刷新，就绪后自动更新。",
      });
      if (fb) {
        fb.className = "feedback-box is-ok";
        fb.innerHTML = `已成功触发云端采集！页面正在自动监听最新快照（通常 35–60 秒后自动刷新）。<br /><a href="https://github.com/${escapeHtml(repo)}/actions" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">前往 GitHub Actions 查看实时进度 ↗</a>`;
      }
      showToast("已触发云端采集，完成后自动刷新");
      pollUntilNewSnapshot({ prevGeneratedAt, repo, pollToken });
    } else {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.message || `HTTP ${res.status}`);
    }
  } catch (err) {
    setMobileSyncTracker({
      visible: true,
      step: 1,
      title: "触发失败",
      detail: `${err.message}（请检查仓库名及 PAT 权限）`,
    });
    if (fb) {
      fb.className = "feedback-box is-err";
      fb.textContent = `触发失败：${err.message}（请检查仓库名及 PAT 权限）`;
    }
    showToast(`触发失败：${err.message}`);
  } finally {
    triggerButtons.forEach((b) => (b.disabled = false));
  }
}

/* ==========================================================================
   Mobile Navigation, Theme, PWA Install & Event Wiring
   ========================================================================== */

function switchMobileTab(tabName) {
  state.mobileTab = tabName;
  document.body.dataset.mobileTab = tabName;

  document.querySelectorAll(".mobile-tab[data-nav-tab]").forEach((btn) => {
    const active = btn.dataset.navTab === tabName;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  window.scrollTo({ top: 0, behavior: "instant" });

  if (tabName === "trends" && state.chart) {
    requestAnimationFrame(() => state.chart.render());
    setTimeout(() => state.chart?.render(), 80);
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(STORAGE_KEYS.theme, theme);

  const metaTheme = $("meta-theme-color");
  if (metaTheme) metaTheme.setAttribute("content", theme === "dark" ? "#0E1013" : "#F6F5F0");

  if ($("theme-icon-sun")) $("theme-icon-sun").hidden = theme === "dark";
  if ($("theme-icon-moon")) $("theme-icon-moon").hidden = theme !== "dark";

  const lightBtn = $("btn-m-theme-light");
  const darkBtn = $("btn-m-theme-dark");
  if (lightBtn && darkBtn) {
    lightBtn.className = `btn ${theme === "light" ? "btn-primary" : "btn-secondary"}`;
    darkBtn.className = `btn ${theme === "dark" ? "btn-primary" : "btn-secondary"}`;
  }

  if (state.chart) state.chart.render();
}

function openDrawer(defaultTab = "actions") {
  $("drawer-backdrop").hidden = false;
  $("control-drawer").hidden = false;
  switchDrawerTab(defaultTab);
}

function closeDrawer() {
  $("drawer-backdrop").hidden = true;
  $("control-drawer").hidden = true;
}

function switchDrawerTab(tabName) {
  document.querySelectorAll(".drawer-tab").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.drawerTab === tabName);
  });
  document.querySelectorAll(".drawer-panel").forEach((panel) => {
    panel.hidden = panel.id !== `drawer-panel-${tabName}`;
  });
}

function setupPwaInstall() {
  const isStandalone =
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
    window.navigator.standalone === true;

  const guide = $("pwa-install-guide");
  if (isStandalone && guide) {
    const badge = document.createElement("div");
    badge.style.cssText =
      "margin-bottom:8px;padding:6px 10px;border-radius:8px;background:var(--ok-bg);color:var(--ok-fg);font-weight:600;";
    badge.textContent = "当前已作为桌面独立 App 运行";
    guide.prepend(badge);
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    const installBtn = $("btn-pwa-install");
    if (installBtn && !isStandalone) {
      installBtn.hidden = false;
    }
  });

  window.addEventListener("appinstalled", () => {
    state.deferredInstallPrompt = null;
    if ($("btn-pwa-install")) $("btn-pwa-install").hidden = true;
    showToast("Quota Pulse 已添加到手机桌面！");
  });

  $("btn-pwa-install")?.addEventListener("click", async () => {
    const promptEvt = state.deferredInstallPrompt;
    if (!promptEvt) return;
    promptEvt.prompt();
    const { outcome } = await promptEvt.userChoice.catch(() => ({ outcome: "dismissed" }));
    if (outcome === "accepted") {
      state.deferredInstallPrompt = null;
      $("btn-pwa-install").hidden = true;
    }
  });
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost")) {
    navigator.serviceWorker
      .register("./sw.js")
      .then(() => detectLocalWebPushSubscription())
      .catch(() => {});
  }
}

function init() {
  const currentTheme = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(currentTheme);

  state.chart = new HistoryChart({
    stageEl: $("chart-stage"),
    legendEl: $("chart-legend"),
  });

  syncGhInputsFromStorage();

  $("btn-theme-toggle")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    applyTheme(cur === "dark" ? "light" : "dark");
  });
  $("btn-m-theme-light")?.addEventListener("click", () => applyTheme("light"));
  $("btn-m-theme-dark")?.addEventListener("click", () => applyTheme("dark"));

  $("btn-reload-data")?.addEventListener("click", () => loadDashboardData({ silent: false }));
  $("btn-mobile-pull-cache")?.addEventListener("click", () => loadDashboardData({ silent: false }));

  document.querySelectorAll(".mobile-tab[data-nav-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchMobileTab(btn.dataset.navTab || "overview"));
  });

  document.querySelectorAll(".filter-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filter = btn.dataset.filter || "all";
      document.querySelectorAll(".filter-tab").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", String(active));
      });
      renderProviders();
      tickLiveCountdowns();
    });
  });

  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      state.chart.setRange(btn.dataset.range || "24h");
    });
  });

  $("btn-open-drawer")?.addEventListener("click", () => openDrawer("actions"));
  $("btn-open-setup")?.addEventListener("click", () => openDrawer("secrets"));
  $("btn-m-open-secrets")?.addEventListener("click", () => openDrawer("secrets"));
  $("btn-close-drawer")?.addEventListener("click", closeDrawer);
  $("drawer-backdrop")?.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  document.querySelectorAll(".drawer-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchDrawerTab(btn.dataset.drawerTab));
  });

  $("btn-save-gh")?.addEventListener("click", () => {
    saveGhConfig($("gh-repo-input")?.value, $("gh-pat-input")?.value);
  });
  $("btn-clear-gh")?.addEventListener("click", clearGhConfig);

  $("btn-m-save-gh")?.addEventListener("click", () => {
    saveGhConfig($("m-gh-repo-input")?.value, $("m-gh-pat-input")?.value);
  });
  $("btn-m-clear-gh")?.addEventListener("click", clearGhConfig);

  $("btn-trigger-collect")?.addEventListener("click", () => triggerCloudRefresh({ source: "desktop" }));
  $("btn-mobile-live-refresh")?.addEventListener("click", () => triggerCloudRefresh({ source: "mobile" }));

  $("btn-copy-agy-cmd")?.addEventListener("click", async () => {
    const repo = inferDefaultRepoSlug();
    const cmd = $("agy-sync-snippet").textContent.replace("sharkbeemaker/Quota-Dashboard", repo);
    try {
      await navigator.clipboard.writeText(cmd);
      showToast("已复制 Antigravity 同步命令");
    } catch {
      showToast("复制失败，请手动选中复制");
    }
  });

  $("unlock-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pass = $("passphrase-input").value;
    const remember = $("remember-passphrase").checked;
    if (!pass) return;
    $("unlock-submit").disabled = true;
    const ok = await loadDashboardData({ passphrase: pass, silent: true });
    $("unlock-submit").disabled = false;
    if (ok) {
      if (remember) localStorage.setItem(STORAGE_KEYS.passphrase, pass);
      else localStorage.removeItem(STORAGE_KEYS.passphrase);
      $("passphrase-input").value = "";
      showToast("解密成功");
    }
  });

  $("btn-lock")?.addEventListener("click", () => {
    state.activePassphrase = "";
    localStorage.removeItem(STORAGE_KEYS.passphrase);
    state.snapshot = null;
    state.history = null;
    showUnlockView();
    showToast("已锁定面板");
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      checkForNewCloudSnapshot();
    }
  });

  setupPwaInstall();
  registerServiceWorker();
  detectLocalWebPushSubscription();
  loadDashboardData({ silent: true });
}

document.addEventListener("DOMContentLoaded", init);
