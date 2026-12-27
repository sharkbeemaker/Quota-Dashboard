import { decryptEnvelopeWeb } from "./crypto-web.js";
import { HistoryChart } from "./chart.js";

const STORAGE_KEYS = {
  theme: "qp_theme",
  passphrase: "qp_passphrase",
  ghRepo: "qp_gh_repo",
  ghPat: "qp_gh_pat",
};

const SECRETS_GUIDE = [
  {
    key: "CODEX_AUTH_JSON",
    providerId: "codex",
    desc: "粘贴本机 ~/.codex/auth.json 内容（支持 Raw JSON 或 Base64），用于云端查询 Codex 5h/周额度并自动刷新 OAuth Token。",
  },
  {
    key: "GH_SECRETS_PAT",
    providerId: "codex",
    desc: "（可选推荐）具本仓库 Secrets 读写权限的 PAT，用于在 OpenAI 轮换 Codex Refresh Token 后自动回写 CODEX_AUTH_JSON。",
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
    key: "QQ_ONEBOT_URL / QQ_ONEBOT_USER_ID",
    providerId: "qq",
    desc: "OneBot v11 / NapCat 正向 HTTP 地址及接收私聊 QQ 号（或 QQ_ONEBOT_GROUP_ID 群号，可选 QQ_ONEBOT_TOKEN）。",
  },
  {
    key: "QQ_QMSG_KEY",
    providerId: "qq",
    desc: "Qmsg 酱推送 Key（可选 QQ_QMSG_QQ / QQ_QMSG_MODE=send|group），免自建服务器即可推送到手机 QQ。",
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
  timerId: null,
  chart: null,
  encrypted: false,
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

function getLocalTzLabel() {
  const offsetMin = -new Date().getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, "0")}`;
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
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();

  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return `今日 ${hm}`;
  if (isTomorrow) return `明日 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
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

/**
 * Computes ideal remaining % if quota were burned linearly across the window.
 * If remainingPercent is much lower than idealRemainingPercent, user is burning faster than pace.
 */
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
  }, 3000);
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
      const savedPass = passphrase || localStorage.getItem(STORAGE_KEYS.passphrase) || "";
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
      } catch {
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
  renderProviders();
  renderNotificationsLog();
  renderSecretsChecklist();
  if (state.chart) state.chart.setData(state.history);
  tickLiveCountdowns();
}

function renderHeroStatic() {
  const snap = state.snapshot;
  const providers = snap.providers || [];
  const configured = providers.filter((p) => p.status !== "unconfigured").length;
  const healthy = providers.filter((p) => p.status === "ok" || p.status === "stale").length;

  $("kpi-health-val").textContent = `${healthy} / ${configured || providers.length}`;
  $("kpi-health-sub").textContent = snap.demo
    ? "示例预览模式 · 配置 Secrets 启用云端采集"
    : `每 ${snap.pollIntervalMinutes || 15} 分钟云端自动轮询`;

  // Lowest window
  let lowest = null;
  for (const p of providers) {
    for (const w of p.windows || []) {
      if (w.disabled || w.remainingPercent == null) continue;
      if (!lowest || w.remainingPercent < lowest.remainingPercent) {
        lowest = { providerName: p.name, label: w.label, remainingPercent: w.remainingPercent };
      }
    }
  }

  if (lowest) {
    $("kpi-lowest-val").textContent = `${lowest.remainingPercent}%`;
    const statusEl = $("kpi-lowest-status");
    if (lowest.remainingPercent <= 15) {
      statusEl.textContent = "额度告急";
      statusEl.className = "status-pill status-crit";
    } else if (lowest.remainingPercent <= 35) {
      statusEl.textContent = "注意余量";
      statusEl.className = "status-pill status-warn";
    } else {
      statusEl.textContent = "状态充裕";
      statusEl.className = "status-pill status-ok";
    }
    $("kpi-lowest-sub").textContent = `${lowest.providerName} · ${lowest.label}`;
  } else {
    $("kpi-lowest-val").textContent = "--";
    $("kpi-lowest-status").textContent = "等待数据";
    $("kpi-lowest-status").className = "status-pill status-neutral";
    $("kpi-lowest-sub").textContent = "暂未采集到百分比窗口";
  }

  // QQ push status
  const n = snap.notifications || {};
  const channels = Array.isArray(n.configuredChannels) ? n.configuredChannels : [];
  const qqStatusEl = $("kpi-qq-status");
  if (channels.length > 0) {
    $("kpi-qq-val").textContent = channels[0];
    if (n.lastSentAt) {
      qqStatusEl.textContent = n.lastSuccess === false ? "上次失败" : "已就绪";
      qqStatusEl.className = `status-pill ${n.lastSuccess === false ? "status-crit" : "status-ok"}`;
      $("kpi-qq-sub").textContent = `${formatRelativeAgo(n.lastSentAt)} · ${(n.lastEvents || [])[0] || "已送达"}`;
    } else {
      qqStatusEl.textContent = "待命监听";
      qqStatusEl.className = "status-pill status-ok";
      $("kpi-qq-sub").textContent = `已接入 ${channels.join(" + ")}`;
    }
  } else {
    $("kpi-qq-val").textContent = "QQ 未接入";
    qqStatusEl.textContent = "待配置";
    qqStatusEl.className = "status-pill status-neutral";
    $("kpi-qq-sub").textContent = "支持 OneBot / NapCat 与 Qmsg 酱";
  }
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

    // Extras footer chips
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

  // Update header relative sync time
  $("sync-meta").textContent = `${formatRelativeAgo(snap.generatedAt)} · ${getLocalTzLabel()}`;

  // Update every window countdown element in-place (zero DOM re-mount, ultra smooth!)
  document.querySelectorAll("[data-countdown-iso]").forEach((el) => {
    const iso = el.getAttribute("data-countdown-iso");
    if (!iso) return;
    const ms = Date.parse(iso) - nowMs;
    el.textContent = formatCountdownZh(ms);
  });

  // Update Spotlight: find soonest upcoming reset across ALL active providers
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
    $("spotlight-exact-time").textContent = "点击右上角「推送与控制」触发云端采集";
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
    // Ignore transient network errors during background check
  }
}

function startAutoRefreshPoll() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(checkForNewCloudSnapshot, 2 * 60 * 1000);
}

function renderNotificationsLog() {
  const el = $("drawer-qq-log");
  const n = state.snapshot?.notifications;
  if (!el) return;
  if (!n || (!n.lastSentAt && (!n.configuredChannels || n.configuredChannels.length === 0))) {
    el.textContent = "尚未配置 QQ 推送渠道（请在 GitHub Secrets 中设置 QQ_ONEBOT_URL 或 QQ_QMSG_KEY）。";
    return;
  }

  const lines = [];
  lines.push(`<div><strong>已接入渠道：</strong>${escapeHtml((n.configuredChannels || []).join("、") || "无")}</div>`);
  if (n.lastSentAt) {
    lines.push(`<div><strong>最近推送：</strong>${escapeHtml(formatExactResetTime(n.lastSentAt))}（${escapeHtml(formatRelativeAgo(n.lastSentAt))}）</div>`);
    lines.push(`<div><strong>触发原因：</strong>${escapeHtml((n.lastEvents || []).join(" / ") || "定时汇总")}</div>`);
    lines.push(`<div><strong>送达状态：</strong>${n.lastSuccess === false ? "发送失败（请检查 Actions 日志）" : "已成功送达"}</div>`);
  } else {
    lines.push(`<div><strong>状态：</strong>已就绪，触发低额度 / 即将刷新 / 额度恢复时自动推送 QQ。</div>`);
  }
  el.innerHTML = lines.join("");
}

function renderSecretsChecklist() {
  const container = $("secrets-checklist");
  if (!container) return;
  const providers = state.snapshot?.providers || [];
  const statusById = Object.fromEntries(providers.map((p) => [p.id, p.status]));
  const qqConfigured = (state.snapshot?.notifications?.configuredChannels || []).length > 0 && !state.snapshot?.demo;

  container.innerHTML = SECRETS_GUIDE.map((item) => {
    let badge = `<span class="status-pill status-neutral">可选 / 待配置</span>`;
    if (!state.snapshot?.demo) {
      if (item.providerId === "security") {
        badge = state.encrypted
          ? `<span class="status-pill status-ok">已启用加密</span>`
          : `<span class="status-pill status-neutral">未启用</span>`;
      } else if (item.providerId === "qq") {
        badge = qqConfigured
          ? `<span class="status-pill status-ok">已接入</span>`
          : `<span class="status-pill status-neutral">未接入</span>`;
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
   Remote GitHub Actions Trigger (workflow_dispatch)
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

async function triggerWorkflowDispatch(notifyMode) {
  const repo = ($("gh-repo-input").value || inferDefaultRepoSlug()).trim();
  const pat = ($("gh-pat-input").value || localStorage.getItem(STORAGE_KEYS.ghPat) || "").trim();
  const fb = $("dispatch-feedback");

  if (!pat) {
    fb.hidden = false;
    fb.className = "feedback-box is-err";
    fb.textContent = "请先在上方填写具有本仓库 Actions: Read and write 权限的 GitHub PAT。";
    return;
  }

  const buttons = document.querySelectorAll(".action-trigger-btn");
  buttons.forEach((b) => (b.disabled = true));
  fb.hidden = false;
  fb.className = "feedback-box";
  fb.textContent = "正在向 GitHub Actions 发送触发指令…";

  try {
    const url = `https://api.github.com/repos/${repo}/actions/workflows/poll-quota.yml/dispatches`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${pat}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          notify_mode: notifyMode,
        },
      }),
    });

    if (res.status === 204 || res.ok) {
      fb.className = "feedback-box is-ok";
      fb.innerHTML = `已成功触发云端工作流（模式：<code>${escapeHtml(notifyMode)}</code>）！预计 30–60 秒后完成采集、QQ 推送与 GitHub Pages 刷新。<br /><a href="https://github.com/${escapeHtml(repo)}/actions" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">前往 GitHub Actions 查看实时进度 ↗</a>`;
      showToast("已触发云端采集任务");
    } else {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.message || `HTTP ${res.status}`);
    }
  } catch (err) {
    fb.className = "feedback-box is-err";
    fb.textContent = `触发失败：${err.message}（请检查仓库名、分支 main 及 PAT 的 Actions 写权限）`;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

/* ==========================================================================
   Theme, Drawer & Event Wiring
   ========================================================================== */

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(STORAGE_KEYS.theme, theme);
  $("theme-icon-sun").hidden = theme === "dark";
  $("theme-icon-moon").hidden = theme !== "dark";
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

function registerServiceWorker() {
  if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

function init() {
  // Sync theme icon state
  const currentTheme = document.documentElement.getAttribute("data-theme") || "light";
  $("theme-icon-sun").hidden = currentTheme === "dark";
  $("theme-icon-moon").hidden = currentTheme !== "dark";

  state.chart = new HistoryChart({
    stageEl: $("chart-stage"),
    legendEl: $("chart-legend"),
  });

  // Pre-fill GitHub trigger settings
  $("gh-repo-input").value = inferDefaultRepoSlug();
  $("gh-pat-input").value = localStorage.getItem(STORAGE_KEYS.ghPat) || "";

  // Theme toggle
  $("btn-theme-toggle").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    applyTheme(cur === "dark" ? "light" : "dark");
  });

  // Reload data
  $("btn-reload-data").addEventListener("click", () => loadDashboardData({ silent: false }));

  // Filter tabs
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

  // Chart range switch
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      state.chart.setRange(btn.dataset.range || "24h");
    });
  });

  // Drawer controls
  $("btn-open-drawer").addEventListener("click", () => openDrawer("actions"));
  $("btn-open-setup").addEventListener("click", () => openDrawer("secrets"));
  $("btn-close-drawer").addEventListener("click", closeDrawer);
  $("drawer-backdrop").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  document.querySelectorAll(".drawer-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchDrawerTab(btn.dataset.drawerTab));
  });

  // Save/Clear PAT
  $("btn-save-gh").addEventListener("click", () => {
    localStorage.setItem(STORAGE_KEYS.ghRepo, $("gh-repo-input").value.trim());
    localStorage.setItem(STORAGE_KEYS.ghPat, $("gh-pat-input").value.trim());
    showToast("已保存至本机浏览器");
  });

  $("btn-clear-gh").addEventListener("click", () => {
    localStorage.removeItem(STORAGE_KEYS.ghPat);
    $("gh-pat-input").value = "";
    showToast("已清除本地 Token");
  });

  // Remote Actions dispatch buttons
  $("btn-trigger-collect").addEventListener("click", () => triggerWorkflowDispatch("smart"));
  $("btn-trigger-qq-digest").addEventListener("click", () => triggerWorkflowDispatch("digest"));
  $("btn-trigger-qq-test").addEventListener("click", () => triggerWorkflowDispatch("test"));

  // Copy Antigravity command
  $("btn-copy-agy-cmd").addEventListener("click", async () => {
    const repo = inferDefaultRepoSlug();
    const cmd = $("agy-sync-snippet").textContent.replace("sharkbeemaker/Quota-Dashboard", repo);
    try {
      await navigator.clipboard.writeText(cmd);
      showToast("已复制 Antigravity 同步命令");
    } catch {
      showToast("复制失败，请手动选中复制");
    }
  });

  // Unlock form
  $("unlock-form").addEventListener("submit", async (e) => {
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

  // Lock button
  $("btn-lock").addEventListener("click", () => {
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

  registerServiceWorker();
  loadDashboardData({ silent: true });
}

document.addEventListener("DOMContentLoaded", init);
