#!/usr/bin/env node
/**
 * Cross-platform (Windows / macOS / Linux) Google Antigravity quota reporter.
 * Zero external dependencies (no jq or curl required) — uses only Node.js 20+ built-ins.
 *
 * Reads `agy usage --json`, detects whether quota actually changed compared to the local cache
 * (to avoid redundant GitHub Actions runs), and dispatches `antigravity-snapshot` to GitHub.
 *
 * Usage:
 *   node scripts/local/sync-antigravity.mjs [--force] [--repo owner/repo] [--pat ghp_...]
 *
 * Config resolution order:
 *   1. CLI flags (--repo, --pat)
 *   2. Environment variables (QUOTA_REPO / GITHUB_REPOSITORY, GH_PAT / GITHUB_TOKEN)
 *   3. Local config file (~/.quota-pulse/config.json, written by install-antigravity-sync.mjs)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

export const CONFIG_DIR = path.join(os.homedir(), ".quota-pulse");
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
export const CACHE_FILE = path.join(CONFIG_DIR, "antigravity-last.json");
export const PID_FILE = path.join(CONFIG_DIR, "watcher.pid");
export const LOG_FILE = path.join(CONFIG_DIR, "sync.log");
const HEARTBEAT_MS = 6 * 3600 * 1000; // Re-sync at least every 6h even if unchanged

function parseArgs(argv) {
  const args = { force: false, repo: "", pat: "", agyPath: "", watchMinutes: 0 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force" || a === "-f") args.force = true;
    else if (a === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (a === "--pat" && argv[i + 1]) args.pat = argv[++i];
    else if (a === "--agy" && argv[i + 1]) args.agyPath = argv[++i];
    else if (a === "--watch" && argv[i + 1]) args.watchMinutes = Math.max(2, Number(argv[++i]) || 5);
  }
  return args;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function hashSnapshot(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export function shouldDispatchSnapshot(snapshot, lastCache, { force = false, nowMs = Date.now() } = {}) {
  const hash = hashSnapshot(snapshot);
  if (force || !lastCache || !lastCache.hash) {
    return { dispatch: true, reason: force ? "forced" : "initial", hash };
  }
  if (lastCache.hash !== hash) {
    return { dispatch: true, reason: "changed", hash };
  }
  const lastMs = Number(lastCache.sentAtMs || 0);
  if (nowMs - lastMs >= HEARTBEAT_MS) {
    return { dispatch: true, reason: "heartbeat", hash };
  }
  return { dispatch: false, reason: "unchanged", hash };
}

export function getDefaultAgyCandidates({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    const appData = env.APPDATA || path.join(homedir, "AppData", "Roaming");
    return [
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(localAppData, "agy", "bin", "agy.cmd"),
      path.join(homedir, ".local", "bin", "agy.exe"),
      path.join(appData, "npm", "agy.cmd"),
    ];
  }
  return [
    path.join(homedir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
}

export function resolveAgyBinary(explicitPath, { platform = process.platform, env = process.env, homedir = os.homedir(), existsSync = fs.existsSync } = {}) {
  const trimmed = (explicitPath || "").trim();
  if (trimmed) return trimmed;

  for (const candidate of getDefaultAgyCandidates({ platform, env, homedir })) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  // Fallback to searching PATH directories directly so we can detect missing `agy` cleanly without GBK cmd.exe noise
  const pathEnv = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"];
  for (const dir of pathEnv.split(sep)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, "");
    if (!cleanDir) continue;
    for (const name of names) {
      const full = path.join(cleanDir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function buildAgyInvocation(agyBin, platform = process.platform, comSpec = process.env.ComSpec) {
  const bin = (agyBin || "agy").trim();
  if (platform === "win32") {
    // Direct .exe execution does not require cmd.exe; .cmd/.bat/bare command names must go through ComSpec
    // to avoid Node.js CVE-2024-27980 `spawn EINVAL` on Windows.
    if (/\.exe$/i.test(bin)) {
      return { file: bin, args: ["usage", "--json"] };
    }
    return {
      file: comSpec || "cmd.exe",
      args: ["/d", "/c", bin, "usage", "--json"],
    };
  }
  return { file: bin, args: ["usage", "--json"] };
}

export function parseAgyStdout(stdout) {
  const cleaned = String(stdout || "").replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    throw new Error("agy usage --json 返回空输出（请先运行 agy login 完成 Google 账号登录）");
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    // Fallback: extract JSON object if CLI printed a leading notice line
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`agy usage --json 输出非合法 JSON: ${cleaned.slice(0, 120)}`);
  }
}

async function runAgyUsage(agyBin) {
  const resolved = resolveAgyBinary(agyBin);
  if (!resolved) {
    const err = new Error(
      "本机未检测到 Antigravity CLI (agy)。请先运行官方安装命令：\n" +
        (process.platform === "win32"
          ? "  irm https://antigravity.google/cli/install.ps1 | iex\n  安装后重开 PowerShell 并执行 agy login 登录 Google 账号。"
          : "  curl -fsSL https://antigravity.google/cli/install.sh | bash\n  安装后执行 agy login 登录 Google 账号。"),
    );
    err.code = "AGY_NOT_FOUND";
    throw err;
  }

  const { file, args } = buildAgyInvocation(resolved);
  const { stdout } = await execFileAsync(file, args, {
    timeout: 45000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      BROWSER: "false",
    },
  });
  return parseAgyStdout(stdout);
}

export async function dispatchAntigravitySnapshot({ repo, pat, snapshot, fetchImpl = fetch }) {
  const url = `https://api.github.com/repos/${repo}/dispatches`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${pat}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "quota-pulse-local-sync/1.0",
    },
    body: JSON.stringify({
      event_type: "antigravity-snapshot",
      client_payload: {
        snapshot: {
          ...snapshot,
          captured_at: new Date().toISOString(),
        },
      },
    }),
    signal: AbortSignal.timeout(20000),
  });

  if (res.status !== 204 && !res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub dispatch 失败 (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
}

function appendSyncLog(line) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const stamped = `[${new Date().toISOString()}] ${line}\n`;
    fs.appendFileSync(LOG_FILE, stamped, "utf8");
    // Keep log file compact (~100 lines max)
    const content = fs.readFileSync(LOG_FILE, "utf8");
    const lines = content.split("\n");
    if (lines.length > 120) {
      fs.writeFileSync(LOG_FILE, lines.slice(-100).join("\n"), "utf8");
    }
  } catch {
    // Ignore log write failure
  }
}

async function runSyncOnce({ repo, pat, agyPath, force = false, quiet = false }) {
  const snapshot = await runAgyUsage(agyPath);
  const lastCache = readJsonSafe(CACHE_FILE);
  const decision = shouldDispatchSnapshot(snapshot, lastCache, { force });

  if (!decision.dispatch) {
    const msg = "[sync-antigravity] Antigravity 额度无变化，跳过本次上报（节省 GitHub Actions 额度）。";
    if (!quiet) console.log(msg);
    appendSyncLog("skip unchanged");
    return { dispatched: false, reason: "unchanged" };
  }

  await dispatchAntigravitySnapshot({ repo, pat, snapshot });

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(
    CACHE_FILE,
    JSON.stringify({ hash: decision.hash, sentAtMs: Date.now(), reason: decision.reason }, null, 2) + "\n",
    { mode: 0o600 },
  );

  const okMsg = `[sync-antigravity] 已上报最新 Antigravity 快照至 ${repo} (原因: ${decision.reason})。`;
  if (!quiet) console.log(okMsg);
  appendSyncLog(`dispatched (${decision.reason}) -> ${repo}`);
  return { dispatched: true, reason: decision.reason };
}

function claimWatcherPid() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
      if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid) {
        try {
          process.kill(oldPid);
        } catch {
          // Old watcher already stopped
        }
      }
    }
  } catch {
    // ignore
  }
  fs.writeFileSync(PID_FILE, `${process.pid}\n`, "utf8");
}

async function main() {
  const args = parseArgs(process.argv);
  const saved = readJsonSafe(CONFIG_FILE) || {};

  const repo = (args.repo || process.env.QUOTA_REPO || saved.repo || "sharkbeemaker/Quota-Dashboard").trim();
  const pat = (args.pat || process.env.GH_PAT || process.env.GITHUB_TOKEN || saved.pat || "").trim();
  const agyPath = (args.agyPath || process.env.ANTIGRAVITY_CLI_PATH || saved.agyPath || "").trim();

  if (!pat) {
    console.error("[sync-antigravity] 缺少 GitHub PAT。请先运行一次性安装脚本：node scripts/local/install-antigravity-sync.mjs --pat <你的PAT>");
    process.exit(1);
  }

  if (args.watchMinutes > 0) {
    claimWatcherPid();
    const intervalMs = args.watchMinutes * 60 * 1000;
    appendSyncLog(`watcher started (pid=${process.pid}, interval=${args.watchMinutes}m)`);

    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        // Reload config on each tick so PAT updates take effect without restarting watcher
        const latestCfg = readJsonSafe(CONFIG_FILE) || {};
        await runSyncOnce({
          repo: (args.repo || latestCfg.repo || repo).trim(),
          pat: (args.pat || latestCfg.pat || pat).trim(),
          agyPath: (args.agyPath || latestCfg.agyPath || agyPath).trim(),
          force: false,
          quiet: true,
        });
      } catch (err) {
        appendSyncLog(`error: ${err.message}`);
      } finally {
        running = false;
      }
    };

    // Wait one interval before first background tick (installer runs an immediate test sync synchronously)
    setInterval(tick, intervalMs);
    return;
  }

  try {
    await runSyncOnce({ repo, pat, agyPath, force: args.force, quiet: false });
  } catch (err) {
    appendSyncLog(`error: ${err.message}`);
    console.error(`[sync-antigravity] 同步失败：${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    appendSyncLog(`fatal: ${err.message}`);
    console.error("[sync-antigravity] 错误:", err.message);
    process.exit(1);
  });
}
