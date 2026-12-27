# Quota Pulse · 个人 AI Agent 额度与刷新倒计时监控台

基于 **GitHub Pages + GitHub Actions** 构建的零服务器、纯静态个人 AI Agent 额度监控与 **QQ 推送提醒**系统，支持安装到手机主屏幕（PWA），实时追踪各 Agent 的**剩余额度**与**距离刷新的精确倒计时**。

## 核心特性

- **四大 Agent 统一监控**：
  - **OpenAI Codex**：自动查询 `5 小时窗口`、`7 天周额度`、扩展模型额度（如 Spark）及 Credits / Reset Credits，支持 OAuth Token 自动刷新与自动回写轮换后的 Refresh Token。
  - **Google Antigravity**：遵循官方 `agy usage --json` 标准接口解析 Gemini / Claude / GPT 多组 `5 小时` 与 `7 天周额度` 及刷新时间，支持 `repository_dispatch` 一行推送或自托管 Runner 直采。
  - **Gemini App 网页端**（`gemini.google.com/usage`）：查询 `5 小时窗口` (`GXU_FIVE_HOURLY`) 与 `7 天周额度` (`GXU_WEEKLY`) 及订阅等级。
  - **Gemini API / AI Studio**：支持零 Token 消耗的 API Key 连通性检测 + 精确到秒的 **太平洋时间午夜 (00:00 PT) RPD 刷新倒计时**；可选接入只读 GCP 服务账号（Cloud Monitoring + Service Usage）获取精确每日已用次数与剩余百分比。
- **实时精准倒计时 & 消耗节奏线**：页面每秒本地精确跳动倒计时，并在进度条上标出当前时间窗线性消耗参考线，一眼看出消耗偏快还是余量充裕。
- **QQ 手机端智能推送**：内置 **OneBot v11 / NapCat / Lagrange**（私聊/群聊）与 **Qmsg 酱**（自动过滤 URL 防封）双通道，带周期防刷屏去重，支持低额度预警、即将刷新提醒、额度恢复通知、定时播报及网页端一键测试。
- **隐私端到端加密**：即使 GitHub Pages 页面公网可访问，也可配置 `DASHBOARD_PASSPHRASE` 启用 **AES-256-GCM** 加密，网页端需输入口令在浏览器本地解密；所有 JSON 输出均自动脱敏，绝不含邮箱、Token 或账号 ID。
- **干净的分支隔离**：高频定时快照保存在独立的 `quota-data` 孤儿分支中，`main` 分支保持整洁。

---

## 快速上线步骤

### 1. 开启 GitHub Pages

1. 打开仓库的 **Settings → Pages**。
2. 在 **Build and deployment → Source** 中选择 **GitHub Actions**。
3. 推送 `main` 后，工作流会自动部署网站到 `https://sharkbeemaker.github.io/Quota-Dashboard/`（私有仓库开启 Pages 需 GitHub Pro/Team/Enterprise 账号）。

> 首次部署未填任何 Secret 时，网站会自动展示带实时倒计时的**示例预览模式**，填好 Secret 后自动切换为真实云端数据。

---

### 2. 配置 GitHub Actions Secrets（按需填入）

打开仓库的 **Settings → Secrets and variables → Actions → Secrets**，按你需要的监控源添加：

#### ① OpenAI Codex

| Secret 名称 | 必填 | 说明 |
| --- | --- | --- |
| `CODEX_AUTH_JSON` | 推荐 | 直接复制本机 `~/.codex/auth.json` 的完整内容（支持原始 JSON 或 Base64） |
| `GH_SECRETS_PAT` | 可选推荐 | 具备本仓库 `Secrets: Read and write` 权限的 Fine-Grained PAT。OpenAI 刷新访问令牌时会轮换 `refresh_token`，配置此项后工作流会自动回写最新的 `CODEX_AUTH_JSON`，实现长期免维护 |
| `CODEX_ACCESS_TOKEN` | 备选 | 若不使用 `CODEX_AUTH_JSON`，可单独填 Access Token（可搭配 `CODEX_REFRESH_TOKEN` / `CODEX_ACCOUNT_ID`） |

#### ② Gemini App 网页端 (`gemini.google.com/usage`)

| Secret 名称 | 必填 | 说明 |
| --- | --- | --- |
| `GEMINI_WEB_COOKIE` | 推荐 | 浏览器登录 `https://gemini.google.com/usage` → 打开 DevTools → Network → 找到 `executeQuery` 或主文档请求 → 复制 Request Headers 中的完整 `Cookie` 值 |
| `GEMINI_WEB_ACCOUNT_INDEX` *(Variable)* | 可选 | 浏览器多 Google 账号时指定 `/u/N` 槽位数字（`0`–`9`），默认自动探测 |

#### ③ Gemini API / AI Studio

| Secret 名称 | 必填 | 说明 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 推荐 | Google AI Studio API Key（零 Token 消耗检测连通性 + 精确太平洋午夜 RPD 重置倒计时） |
| `GEMINI_API_GCP_SA_JSON` | 可选高精度 | 若想看到精确的「今日已用次数 / 每日上限 / 剩余百分比」，在对应 GCP 项目创建一个只读服务账号（授予 `Monitoring Viewer` 与 `Service Usage Consumer` 角色），将 JSON 密钥填入此 Secret |
| `GEMINI_API_PROJECT_ID` *(Variable)* | 可选 | GCP 项目 ID（若服务账号 JSON 内已含 `project_id` 可留空） |
| `GEMINI_API_TIER` *(Variable)* | 可选 | `free`（默认） / `tier1` / `tier2` / `tier3` |
| `GEMINI_API_DAILY_LIMIT` *(Variable)* | 可选 | 手动指定参考每日请求上限（如 `250` 或 `1000`） |

#### ④ Google Antigravity

Google Antigravity 个人账号登录依赖本机钥匙串，官方仅开放 `agy usage --json` 脚本接口。**只需在每台常用电脑上运行一次安装脚本，之后就会在后台静默自动同步，不需要每次手动敲命令**：

1. **一次性安装后台自动同步（Windows / macOS / Linux 通用，推荐）**：
   先准备一个具备本仓库 `Contents: Read and write` 权限的 GitHub Fine-Grained PAT，然后在电脑上运行一次（零依赖，只需 Node.js 20+）：
   ```bash
   node scripts/local/install-antigravity-sync.mjs --pat 你的GitHub_PAT
   ```
   - **Windows**：自动注册隐藏窗口的计划任务（`QuotaPulseAntigravitySync`，每 15 分钟无黑框后台同步）。
   - **macOS**：自动注册 `LaunchAgent`（开机自启，每 15 分钟后台同步）。
   - **Linux**：自动写入 `crontab` 定时任务。
   - **智能防浪费**：脚本内置 SHA-256 变更检测——如果额度没变就不触发 Actions（每 6 小时仅做一次心跳保活）；安装时脚本会把独立副本拷入 `~/.quota-pulse/`，以后即使移动或删除本地仓库目录也照常生效。换新电脑时同样只跑一次即可。
   - **卸载定时任务**：`node scripts/local/install-antigravity-sync.mjs --uninstall`
2. **手动单次上报 / 粘贴更新**：随时运行 `node scripts/local/sync-antigravity.mjs --force`，或在 GitHub Actions → `Poll AI Quotas & Deploy Pages` → `Run workflow` 中粘贴 `agy usage --json` 输出。
3. **自托管 Runner 直采**：如果你使用自己的电脑/服务器作为 GitHub Self-Hosted Runner 并已执行 `agy login`，可在 Variables 中设置 `ANTIGRAVITY_CLI_ENABLED=true`。

---

### 3. 配置手机 QQ 推送（二选一或同时启用）

#### 方案 A：Qmsg 酱（最简单，零服务器）

1. 注册并绑定 Qmsg 酱，获取你的 `KEY`。
2. 添加 GitHub Secret：
   - `QQ_QMSG_KEY`：你的 Qmsg 酱 Key
   - `QQ_QMSG_QQ`：（可选）指定接收消息的 QQ 号
3. （可选 Variable）`QQ_QMSG_MODE`：`send`（私聊，默认）或 `group`（群推送）。

#### 方案 B：OneBot v11 / NapCat / Lagrange（支持发完整链接 + 关键词「查/查询」自动回复）

| Secret 名称 | 说明 |
| --- | --- |
| `QQ_ONEBOT_URL` | 正向 HTTP 接口地址（如 `https://your-bot.example.com:3000`） |
| `QQ_ONEBOT_TOKEN` | （可选）OneBot HTTP Access Token（Bearer 鉴权） |
| `QQ_ONEBOT_USER_ID` | 接收私聊推送的 QQ 号 |
| `QQ_ONEBOT_GROUP_ID` | （可选）接收群聊推送的 QQ 群号 |

**开启手机 QQ 发送「查」「查询」「额度」自动回复**：
在部署了 NapCat / OneBot 的电脑或服务器上启动仓库内置的零依赖监听服务（[scripts/qq-bot/server.mjs](scripts/qq-bot/server.mjs)）：
```bash
QQ_BOT_ALLOW_USERS=你的QQ号 \
QQ_ONEBOT_URL=http://127.0.0.1:3000 \
DASHBOARD_PUBLIC_URL=https://sharkbeemaker.github.io/Quota-Dashboard/ \
npm run bot
```
然后在 NapCat 控制台新建一个 **HTTP 客户端（上报）**，把上报地址填为 `http://127.0.0.1:8787/onebot` 即可。手机 QQ 给机器人发「查」「查询」「额度」会秒回进度条卡片 + 网页链接；发「刷新」（配置 `QQ_BOT_GH_PAT` 后）可立刻触发云端重新采集。

#### 推送规则自定义（Settings → Variables）

| Variable 名称 | 默认值 | 说明 |
| --- | --- | --- |
| `NOTIFY_DIGEST_HOURS` | `17` | 每日定时全量播报小时列表（默认每天 17:00 推送一次，如 `9,17`） |
| `NOTIFY_THRESHOLD_ALERTS` | `false` | 设为 `true` 可额外开启低额度 / 即将刷新 / 额度恢复实时提醒 |
| `NOTIFY_LOW_THRESHOLD` | `20` | 开启实时提醒后，剩余 ≤ 该百分比触发预警 |
| `NOTIFY_CRITICAL_THRESHOLD` | `5` | 开启实时提醒后，剩余 ≤ 该百分比触发告急提醒 |
| `NOTIFY_RESET_SOON_MINUTES` | `30` | 开启实时提醒后，距刷新 ≤ 该分钟数触发提醒 |
| `NOTIFY_TIMEZONE` | `Asia/Shanghai` | QQ 通知时间时区 |
| `QQ_QMSG_ALLOW_URL` | `false` | Qmsg 酱公共机器人禁止含 `https://` 网址（默认转为安全格式防封号）；如使用私有托管机器人可设为 `true` 输出原始链接 |

---

### 4. 隐私加密与手机 PWA 安装

- **开启端到端加密**：在 GitHub Secrets 中新增 `DASHBOARD_PASSPHRASE`（任意强口令）。下次工作流运行后，Pages 中仅发布 `quota.enc.json`，打开网页需输入口令在浏览器本地解密，支持勾选「记住设备」。
- **安装为手机 App（PWA）**：
  - **iOS Safari**：打开网站 → 点击底部分享按钮 → **添加到主屏幕**。
  - **Android Chrome / Edge**：打开网站 → 点击右上角菜单 → **安装应用 / 添加到主屏幕**。
- **手机端一键远程采集与测试 QQ 推送**：点击网页右上角「**推送与控制**」，填入本仓库具 `Actions: Write` 权限的 PAT（仅存本机浏览器），即可随时在手机上触发立即抓取或发送 QQ 测试消息。

---

## 本地开发与测试

```bash
# 运行全部单元测试（覆盖 4 个采集器解析、太平洋午夜 DST、AES-GCM 加密、QQ 推送防刷屏）
npm test

# 构建静态站点并启动本地预览 (http://localhost:4173)
npm run build:site
npm run dev
```
