/**
 * Lightweight, dependency-free responsive SVG history chart with hover crosshair tooltip.
 */

const SERIES_META = [
  { id: "codex", label: "OpenAI Codex", colorVar: "--prov-codex" },
  { id: "antigravity", label: "Google Antigravity", colorVar: "--prov-antigravity" },
  { id: "gemini-web", label: "Gemini App", colorVar: "--prov-gemini-web" },
  { id: "gemini-api", label: "Gemini API", colorVar: "--prov-gemini-api" },
];

const CHART_TIMEZONE = "Asia/Shanghai";

function formatShortTime(ts, range) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return "";
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone: CHART_TIMEZONE,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  if (range === "7d") {
    return `${parts.month}/${parts.day} ${parts.hour}:00`;
  }
  return `${parts.hour}:${parts.minute}`;
}

export class HistoryChart {
  constructor({ stageEl, legendEl }) {
    this.stageEl = stageEl;
    this.legendEl = legendEl;
    this.range = "24h";
    this.hiddenSeries = new Set();
    this.points = [];
    this.lastWidth = 0;
    this.renderLegend();

    if (typeof ResizeObserver !== "undefined" && this.stageEl) {
      this.ro = new ResizeObserver((entries) => {
        const w = Math.round(entries[0]?.contentRect?.width || 0);
        if (w > 120 && Math.abs(w - this.lastWidth) >= 12) {
          this.render();
        }
      });
      this.ro.observe(this.stageEl);
    }
  }

  setRange(range) {
    this.range = range;
    this.render();
  }

  setData(historyPayload) {
    this.points = Array.isArray(historyPayload?.points) ? historyPayload.points : [];
    this.renderLegend();
    this.render();
  }

  getColor(colorVar) {
    const val = getComputedStyle(document.documentElement).getPropertyValue(colorVar).trim();
    return val || "#2563EB";
  }

  renderLegend() {
    if (!this.legendEl) return;
    this.legendEl.innerHTML = "";
    for (const s of SERIES_META) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `legend-chip${this.hiddenSeries.has(s.id) ? " is-muted" : ""}`;
      btn.innerHTML = `<span class="legend-swatch" style="background: var(${s.colorVar})"></span><span>${s.label}</span>`;
      btn.addEventListener("click", () => {
        if (this.hiddenSeries.has(s.id)) this.hiddenSeries.delete(s.id);
        else this.hiddenSeries.add(s.id);
        this.renderLegend();
        this.render();
      });
      this.legendEl.appendChild(btn);
    }
  }

  render() {
    if (!this.stageEl) return;
    const nowMs = Date.now();
    const windowMs = this.range === "7d" ? 7 * 86400000 : 24 * 3600000;
    const filtered = this.points
      .map((p) => ({ ...p, ms: Date.parse(p.t) }))
      .filter((p) => Number.isFinite(p.ms) && p.ms >= nowMs - windowMs)
      .sort((a, b) => a.ms - b.ms);

    const activeSeries = SERIES_META.filter(
      (s) => !this.hiddenSeries.has(s.id) && filtered.some((p) => typeof p.v?.[s.id] === "number"),
    );

    if (filtered.length < 2 || activeSeries.length === 0) {
      this.stageEl.innerHTML = `<div class="chart-empty muted-text">历史采样点尚不足 2 条，云端每 15 分钟自动累积趋势曲线</div>`;
      return;
    }

    const measuredW = Math.round(this.stageEl.clientWidth || 0);
    const width = Math.max(280, measuredW || 860);
    this.lastWidth = width;
    const isNarrow = width < 480;
    const height = isNarrow ? 210 : 240;
    const pad = { top: 14, right: 12, bottom: 28, left: 38 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const minT = filtered[0].ms;
    const maxT = Math.max(filtered[filtered.length - 1].ms, minT + 60000);

    const xOf = (ms) => pad.left + ((ms - minT) / (maxT - minT)) * plotW;
    const yOf = (pct) => pad.top + ((100 - Math.max(0, Math.min(100, pct))) / 100) * plotH;

    const gridYs = [100, 75, 50, 20, 0];
    const gridSvg = gridYs
      .map((pct) => {
        const y = yOf(pct).toFixed(1);
        const cls = pct === 20 ? "chart-threshold-line" : "chart-grid-line";
        return `
          <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" class="${cls}" />
          <text x="${pad.left - 7}" y="${Number(y) + 4}" text-anchor="end" class="chart-axis-text">${pct}%</text>
        `;
      })
      .join("");

    // X-axis ticks (4 on mobile, 5 on desktop)
    const tickCount = isNarrow ? 4 : 5;
    const xTicksSvg = Array.from({ length: tickCount }, (_, i) => {
      const ratio = i / (tickCount - 1);
      const t = minT + ratio * (maxT - minT);
      const x = (pad.left + ratio * plotW).toFixed(1);
      const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
      return `<text x="${x}" y="${height - 8}" text-anchor="${anchor}" class="chart-axis-text">${formatShortTime(t, this.range)}</text>`;
    }).join("");

    // Series polylines + subtle end dots
    const pathsSvg = activeSeries
      .map((s) => {
        const color = this.getColor(s.colorVar);
        const pts = filtered.filter((p) => typeof p.v?.[s.id] === "number");
        if (pts.length === 0) return "";
        const d = pts
          .map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(p.ms).toFixed(1)},${yOf(p.v[s.id]).toFixed(1)}`)
          .join(" ");
        const last = pts[pts.length - 1];
        return `
          <path d="${d}" fill="none" stroke="${color}" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx="${xOf(last.ms).toFixed(1)}" cy="${yOf(last.v[s.id]).toFixed(1)}" r="3.5" fill="${color}" />
        `;
      })
      .join("");

    this.stageEl.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" style="height: ${height}px" role="img" aria-label="Agent 剩余额度趋势图">
        ${gridSvg}
        ${xTicksSvg}
        ${pathsSvg}
        <line id="chart-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${height - pad.bottom}" stroke="var(--text-tertiary)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden" />
        <rect id="chart-hitbox" x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="transparent" />
      </svg>
      <div id="chart-tooltip" class="chart-tooltip" hidden></div>
    `;

    const svg = this.stageEl.querySelector("svg");
    const hitbox = this.stageEl.querySelector("#chart-hitbox");
    const crosshair = this.stageEl.querySelector("#chart-crosshair");
    const tooltip = this.stageEl.querySelector("#chart-tooltip");

    const showAtClientX = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const relX = ((clientX - rect.left) / rect.width) * width;
      const clampedX = Math.max(pad.left, Math.min(width - pad.right, relX));
      const targetMs = minT + ((clampedX - pad.left) / plotW) * (maxT - minT);

      // Find nearest sample point
      let nearest = filtered[0];
      let bestDist = Math.abs(filtered[0].ms - targetMs);
      for (let i = 1; i < filtered.length; i++) {
        const dist = Math.abs(filtered[i].ms - targetMs);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = filtered[i];
        }
      }

      const cx = xOf(nearest.ms);
      crosshair.setAttribute("x1", cx.toFixed(1));
      crosshair.setAttribute("x2", cx.toFixed(1));
      crosshair.setAttribute("visibility", "visible");

      const rows = activeSeries
        .map((s) => {
          const val = nearest.v?.[s.id];
          if (typeof val !== "number") return "";
          return `
            <div class="chart-tooltip-row">
              <span class="chart-tooltip-name">
                <span class="legend-swatch" style="background: var(${s.colorVar})"></span>
                <span>${s.label}</span>
              </span>
              <strong class="tabular">${val}%</strong>
            </div>
          `;
        })
        .join("");

      const dtStr = new Intl.DateTimeFormat("zh-CN", {
        timeZone: CHART_TIMEZONE,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(nearest.ms));

      tooltip.innerHTML = `<div class="chart-tooltip-time">${dtStr} (UTC+8)</div>${rows}`;
      tooltip.hidden = false;

      const pctX = cx / width;
      if (pctX > 0.65) {
        tooltip.style.left = "auto";
        tooltip.style.right = `${Math.max(8, (1 - pctX) * rect.width + 12)}px`;
      } else {
        tooltip.style.right = "auto";
        tooltip.style.left = `${Math.max(8, pctX * rect.width + 12)}px`;
      }
    };

    hitbox.addEventListener("mousemove", (e) => showAtClientX(e.clientX));
    hitbox.addEventListener("touchmove", (e) => {
      if (e.touches[0]) showAtClientX(e.touches[0].clientX);
    }, { passive: true });
    hitbox.addEventListener("mouseleave", () => {
      crosshair.setAttribute("visibility", "hidden");
      tooltip.hidden = true;
    });
  }
}
