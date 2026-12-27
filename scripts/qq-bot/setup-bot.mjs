#!/usr/bin/env node
/**
 * One-time local configuration helper for the NapCatQQ / OneBot auto-reply & 17:00 push bot.
 * Saves ~/.quota-pulse/bot-config.json (reusing GitHub PAT already saved in ~/.quota-pulse/config.json).
 *
 * Usage:
 *   node scripts/qq-bot/setup-bot.mjs --qq 你的QQ号 [--onebot http://127.0.0.1:3000] [--token NapCat的Token] [--passphrase 加密口令] [--test]
 */

import fs from "node:fs";
import { BOT_CONFIG_FILE, CONFIG_DIR, SYNC_CONFIG_FILE, fetchLatestDashboardBundle } from "./server.mjs";
import { buildOneBotMessagePayload, formatQqNotificationMessage } from "../notify.mjs";

function parseArgs(argv) {
  const args = {
    qq: "",
    groupId: "",
    onebotUrl: "http://127.0.0.1:3000",
    onebotToken: "",
    onebotSecret: "",
    port: 8787,
    dailyHour: 17,
    passphrase: "",
    dashboardUrl: "https://sharkbeemaker.github.io/Quota-Dashboard/",
    test: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--qq" && argv[i + 1]) args.qq = argv[++i];
    else if (a === "--group" && argv[i + 1]) args.groupId = argv[++i];
    else if (a === "--onebot" && argv[i + 1]) args.onebotUrl = argv[++i];
    else if (a === "--token" && argv[i + 1]) args.onebotToken = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.onebotSecret = argv[++i];
    else if (a === "--port" && argv[i + 1]) args.port = Number(argv[++i]) || 8787;
    else if (a === "--daily-hour" && argv[i + 1]) args.dailyHour = argv[++i];
    else if (a === "--passphrase" && argv[i + 1]) args.passphrase = argv[++i];
    else if (a === "--url" && argv[i + 1]) args.dashboardUrl = argv[++i];
    else if (a === "--test") args.test = true;
  }
  return args;
}

function readJsonSafe(p) {
  try {
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
  } catch {
    return {};
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const existing = readJsonSafe(BOT_CONFIG_FILE);
  const syncCfg = readJsonSafe(SYNC_CONFIG_FILE);

  const qq = (args.qq || existing.qq || "").trim();
  if (!qq && !args.groupId && !existing.groupId) {
    console.error("用法：node scripts/qq-bot/setup-bot.mjs --qq 你的QQ号 [--onebot http://127.0.0.1:3000] [--token NapCat的Token] [--test]");
    process.exit(1);
  }

  const cfg = {
    qq,
    allowUsers: qq ? [qq] : existing.allowUsers || [],
    groupId: args.groupId || existing.groupId || "",
    onebotUrl: args.onebotUrl || existing.onebotUrl || "http://127.0.0.1:3000",
    onebotToken: args.onebotToken || existing.onebotToken || "",
    onebotSecret: args.onebotSecret || existing.onebotSecret || "",
    port: args.port || existing.port || 8787,
    dailyHour: args.dailyHour ?? existing.dailyHour ?? 17,
    dashboardUrl: args.dashboardUrl || existing.dashboardUrl || "https://sharkbeemaker.github.io/Quota-Dashboard/",
    passphrase: args.passphrase || existing.passphrase || "",
    ghPat: existing.ghPat || syncCfg.pat || "",
    repo: existing.repo || syncCfg.repo || "sharkbeemaker/Quota-Dashboard",
    preferImage: true,
  };

  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(BOT_CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });

  console.log(`[setup-bot] 已保存 NapCatQQ 机器人配置至 ${BOT_CONFIG_FILE}`);
  console.log(`[setup-bot] 下一步：`);
  console.log(`  1. 在 NapCat WebUI -> 网络配置：`);
  console.log(`     • 新建「HTTP 服务器」端口 3000（如改了端口请加 --onebot http://127.0.0.1:端口）`);
  console.log(`     • 新建「HTTP 客户端」上报地址填：http://127.0.0.1:${cfg.port}/onebot`);
  console.log(`  2. 启动自动回复与每天 17:00 推图服务：npm run bot`);

  if (args.test) {
    console.log("[setup-bot] 正在测试向你的 QQ 发送一张实时高清 PNG 额度卡片…");
    const bundle = await fetchLatestDashboardBundle({
      dashboardUrl: cfg.dashboardUrl,
      passphrase: cfg.passphrase,
      preferImage: true,
    });
    const textFallback = formatQqNotificationMessage({
      snapshot: bundle.snapshot,
      events: [{ type: "test", title: "测试", detail: "" }],
      dashboardUrl: cfg.dashboardUrl,
      forQmsg: false,
    });
    const msg = buildOneBotMessagePayload({
      textMessage: textFallback,
      imageBase64: bundle.imageBase64,
      dashboardUrl: cfg.dashboardUrl,
    });

    const headers = { "Content-Type": "application/json" };
    if (cfg.onebotToken) headers.Authorization = `Bearer ${cfg.onebotToken}`;
    const endpoint = `${cfg.onebotUrl.replace(/\/+$/, "")}/send_private_msg`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ user_id: Number(cfg.qq), message: msg }),
    });
    if (!res.ok) {
      throw new Error(`OneBot 发送失败 (HTTP ${res.status})，请确认 NapCat 的 HTTP 服务器已启动在 ${cfg.onebotUrl}`);
    }
    console.log(`[setup-bot] ✅ 已发送${bundle.imageBase64 ? "高清 PNG 卡片图 + 链接" : "文字卡片"}至 QQ ${cfg.qq}！`);
  }
}

main().catch((err) => {
  console.error("[setup-bot] 失败:", err.message);
  process.exit(1);
});
