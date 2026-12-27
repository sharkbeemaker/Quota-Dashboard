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
const HEARTBEAT_MS = 6 * 3600 * 1000; // Re-sync at least every 6h even if unchanged

function parseArgs(argv) {
  const args = { force: false, repo: "", pat: "", agyPath: "" };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force" || a === "-f") args.force = true;
    else if (a === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (a === "--pat" && argv[i + 1]) args.pat = argv[++i];
    else if (a === "--agy" && argv[i + 1]) args.agyPath = argv[++i];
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

async function runAgyUsage(agyBin) {
  const bin = agyBin || (process.platform === "win32" ? "agy.cmd" : "agy");
  try {
    const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
      timeout: 45000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: "false",
      },
    });
    return JSON.parse(stdout);
  } catch (err) {
    if (process.platform === "win32" && bin === "agy.cmd" && err.code === "ENOENT") {
      // Fallback to `agy.exe` / `agy` on Windows
      const { stdout } = await execFileAsync("agy", ["usage", "--json"], {
        timeout: 45000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          BROWSER: "false",
        },
      });
      return JSON.parse(stdout);
    }
    throw err;
  }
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

  let snapshot;
  try {
    snapshot = await runAgyUsage(agyPath);
  } catch (err) {
    console.error(`[sync-antigravity] 执行 agy usage --json 失败：${err.message}`);
    process.exit(1);
  }

  const lastCache = readJsonSafe(CACHE_FILE);
  const decision = shouldDispatchSnapshot(snapshot, lastCache, { force: args.force });

  if (!decision.dispatch) {
    console.log("[sync-antigravity] Antigravity 额度无变化，跳过本次上报（节省 GitHub Actions 额度）。");
    return;
  }

  await dispatchAntigravitySnapshot({ repo, pat, snapshot });

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(
    CACHE_FILE,
    JSON.stringify({ hash: decision.hash, sentAtMs: Date.now(), reason: decision.reason }, null, 2) + "\n",
    { mode: 0o600 },
  );

  console.log(`[sync-antigravity] 已上报最新 Antigravity 快照至 ${repo} (原因: ${decision.reason})。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error("[sync-antigravity] 错误:", err.message);
    process.exit(1);
  });
}
