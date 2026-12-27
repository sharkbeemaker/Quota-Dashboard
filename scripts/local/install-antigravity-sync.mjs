#!/usr/bin/env node
/**
 * One-time local installer for automatic Google Antigravity background quota sync.
 * Run ONCE per computer (Windows / macOS / Linux) — installs a native OS scheduled task
 * every 15 minutes so you never need to run the push command manually again.
 *
 * Usage:
 *   node scripts/local/install-antigravity-sync.mjs --pat <github_pat> [--repo sharkbeemaker/Quota-Dashboard] [--interval 15]
 *   node scripts/local/install-antigravity-sync.mjs --uninstall
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, CONFIG_FILE } from "./sync-antigravity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNC_SCRIPT_SRC = path.join(__dirname, "sync-antigravity.mjs");
const INSTALLED_SCRIPT = path.join(CONFIG_DIR, "sync-antigravity.mjs");
const LOG_FILE = path.join(CONFIG_DIR, "sync.log");
const TASK_NAME = "QuotaPulseAntigravitySync";
const LAUNCHD_LABEL = "io.github.quotapulse.antigravity-sync";
const LAUNCHD_PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);

function parseArgs(argv) {
  const args = {
    pat: "",
    repo: "sharkbeemaker/Quota-Dashboard",
    interval: 15,
    agyPath: "",
    uninstall: false,
    skipTest: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pat" && argv[i + 1]) args.pat = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (a === "--interval" && argv[i + 1]) args.interval = Math.max(5, Number(argv[++i]) || 15);
    else if (a === "--agy" && argv[i + 1]) args.agyPath = argv[++i];
    else if (a === "--uninstall") args.uninstall = true;
    else if (a === "--skip-test") args.skipTest = true;
  }
  return args;
}

function installWindows(nodeBin, scriptPath, intervalMin) {
  const vbsPath = path.join(CONFIG_DIR, "run-hidden.vbs");
  // Hidden WScript wrapper prevents a flashing cmd window every 15 minutes on Windows
  const vbs = `Set sh = CreateObject("WScript.Shell")\r\nsh.Run """${nodeBin.replace(/"/g, '""')}"" ""${scriptPath.replace(/"/g, '""')}""", 0, False\r\n`;
  fs.writeFileSync(vbsPath, vbs, "utf8");

  execFileSync(
    "schtasks",
    [
      "/Create",
      "/F",
      "/SC",
      "MINUTE",
      "/MO",
      String(intervalMin),
      "/TN",
      TASK_NAME,
      "/TR",
      `wscript.exe "${vbsPath}"`,
    ],
    { stdio: "inherit" },
  );
  console.log(`[install] 已创建 Windows 计划任务 "${TASK_NAME}"（每 ${intervalMin} 分钟静默后台同步，无黑框弹窗）。`);
}

function uninstallWindows() {
  try {
    execFileSync("schtasks", ["/Delete", "/F", "/TN", TASK_NAME], { stdio: "inherit" });
  } catch {
    // ignore if absent
  }
  console.log(`[uninstall] 已移除 Windows 计划任务 "${TASK_NAME}"。`);
}

function installMacOS(nodeBin, scriptPath, intervalMin) {
  fs.mkdirSync(path.dirname(LAUNCHD_PLIST), { recursive: true });
  const envPath = process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${scriptPath}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${envPath}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${intervalMin * 60}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
`;
  fs.writeFileSync(LAUNCHD_PLIST, plist, "utf8");
  try {
    execFileSync("launchctl", ["unload", LAUNCHD_PLIST], { stdio: "ignore" });
  } catch {
    // ignore
  }
  execFileSync("launchctl", ["load", LAUNCHD_PLIST], { stdio: "inherit" });
  console.log(`[install] 已注册 macOS LaunchAgent "${LAUNCHD_LABEL}"（开机自启，每 ${intervalMin} 分钟后台自动同步）。`);
}

function uninstallMacOS() {
  try {
    execFileSync("launchctl", ["unload", LAUNCHD_PLIST], { stdio: "ignore" });
  } catch {
    // ignore
  }
  if (fs.existsSync(LAUNCHD_PLIST)) fs.unlinkSync(LAUNCHD_PLIST);
  console.log(`[uninstall] 已卸载 macOS LaunchAgent "${LAUNCHD_LABEL}"。`);
}

function installLinuxCron(nodeBin, scriptPath, intervalMin) {
  let existing = "";
  try {
    existing = execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    existing = "";
  }
  const marker = "# quota-pulse-antigravity-sync";
  const cleaned = existing
    .split("\n")
    .filter((line) => line.trim() && !line.includes(marker))
    .join("\n");
  const cronLine = `*/${intervalMin} * * * * PATH=${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"} "${nodeBin}" "${scriptPath}" >> "${LOG_FILE}" 2>&1 ${marker}`;
  const nextCron = (cleaned ? cleaned + "\n" : "") + cronLine + "\n";

  execFileSync("crontab", ["-"], { input: nextCron, stdio: ["pipe", "inherit", "inherit"] });
  console.log(`[install] 已写入 Linux crontab 定时任务（每 ${intervalMin} 分钟后台自动同步，日志: ${LOG_FILE}）。`);
}

function uninstallLinuxCron() {
  let existing = "";
  try {
    existing = execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return;
  }
  const marker = "# quota-pulse-antigravity-sync";
  const cleaned = existing
    .split("\n")
    .filter((line) => !line.includes(marker))
    .join("\n")
    .trim();
  execFileSync("crontab", ["-"], { input: cleaned ? cleaned + "\n" : "", stdio: ["pipe", "inherit", "inherit"] });
  console.log("[uninstall] 已移除 Linux crontab 定时任务。");
}

function main() {
  const args = parseArgs(process.argv);

  if (args.uninstall) {
    if (process.platform === "win32") uninstallWindows();
    else if (process.platform === "darwin") uninstallMacOS();
    else uninstallLinuxCron();
    console.log(`[uninstall] 如需彻底清除配置，可删除目录：${CONFIG_DIR}`);
    return;
  }

  let existingCfg = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      existingCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {};
    }
  } catch {
    existingCfg = {};
  }

  const pat = (args.pat || process.env.GH_PAT || existingCfg.pat || "").trim();
  const repo = (args.repo !== "sharkbeemaker/Quota-Dashboard" ? args.repo : existingCfg.repo || args.repo).trim();
  const agyPath = (args.agyPath || existingCfg.agyPath || "").trim();

  if (!pat) {
    console.error("用法：node scripts/local/install-antigravity-sync.mjs --pat <你的GitHub_PAT> [--repo sharkbeemaker/Quota-Dashboard]");
    console.error("说明：PAT 需要具备本仓库 Contents: Read and write 权限。只需执行一次即可自动注册开机定时同步。");
    process.exit(1);
  }

  // Copy standalone sync script & save config into ~/.quota-pulse/ so it keeps working even if you delete/move the repo folder
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.copyFileSync(SYNC_SCRIPT_SRC, INSTALLED_SCRIPT);
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify(
      {
        repo,
        pat,
        ...(agyPath ? { agyPath } : {}),
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  const nodeBin = process.execPath;
  if (process.platform === "win32") {
    installWindows(nodeBin, INSTALLED_SCRIPT, args.interval);
  } else if (process.platform === "darwin") {
    installMacOS(nodeBin, INSTALLED_SCRIPT, args.interval);
  } else {
    installLinuxCron(nodeBin, INSTALLED_SCRIPT, args.interval);
  }

  if (!args.skipTest) {
    console.log("[install] 正在立即执行首次同步测试…");
    try {
      execFileSync(nodeBin, [INSTALLED_SCRIPT, "--force"], { stdio: "inherit" });
    } catch {
      console.warn("[install] 首次测试未能立即成功（请确认本机已安装 agy 并完成 agy login，之后定时任务会自动重试）。");
    }
  }
}

main();
