# pocketagents-plugin-relay（多机接力）

**[PocketAgents](https://github.com/oscarka/pocketagents) 官方多机协作与编排插件（多机接力）** —— 让**多台电脑上的 Antigravity / Claude Code / Codex** 自动组成 **Builder（开发机）↔ Verifier（录屏验收机）** 跨机接力闭环，内置硬轮次上限、有证据才打回、无人值守 Chrome 录屏审校，以及手机端一屏启动与锁屏拍板。

> **插件分类**：🤝 多机协作与编排 · **插件 ID**：`relay` · **手机显示名**：`多机接力`  
> [English](./README.md)

两种形态共用同一份零依赖持久化 SQLite 黑板（新安装默认存于 `~/.pocketagents-relay/board.db`；若本机已有旧目录 `~/.agent-communicate/board.db` 会自动沿用，升级插件不丢历史记录）：

1. **PocketAgents 插件 + 跨机接力服务模式（推荐，多机全自动闭环）**：接入 PocketAgents Hub，实现跨电脑自动唤醒接棒、手机端一屏启动台与进度卡片、一键拍板与锁屏推送提醒。
2. **本地 MCP Stdio 模式（零第三方依赖）**：通过 `mcp_config.json` 暴露 10 个黑板与验收获证工具（含 `record_ui_session` 无人值守录屏截图；人工审批工具仅限人类在网页/手机/CLI 操作，不对 AI 开放）。

---

## 内置 6 道防空转与验证边界（全部写死在服务端代码里）

1. **第 0 轮范围冻结门禁（`WAITING_SCOPE_CONFIRM`）**：收到模糊大目标（如「让移动端核心页面更清晰、更易分享」）后，先生成 2~4 条可验证验收标准 + 至少 2 条明确不做项（`non_goals`），推到手机等你 1 键确认后才开跑编码，防止方向跑偏。
2. **硬轮次上限（`PAUSED_MAX_ROUNDS`）**：默认最多 10 轮（可选 4 / 6 / 10 / 15 轮），满轮直接锁死并推手机通知，超轮请求会被代码强行拒绝。
3. **强制客观证据拦截（`EVIDENCE_REQUIRED`）**：`P0 / P1` 必须附具体录屏时间戳、截图路径、Console/HTTP 报错或复现步骤；无证据的空话挑刺会被黑板直接拒收且不消耗轮次、不发给 Builder。
4. **P2 吹毛求疵禁阻塞（`P2_CANNOT_BLOCK`）**：若 Verifier 仅剩 `P2` 偏好意见仍试图打回，插件自动放行为 `APPROVED`（保留 P2 备注），杜绝为命名/微调空转。
5. **Builder 零改动空转刹车（`no_progress_streak`）**：连续 2 轮重复相同 `commit_sha` 或零文件改动，自动熔断叫人，不浪费后面轮次。
6. **Verifier 无收敛平台期刹车（`plateau_streak`）与人类优先权**：连续两轮阻塞问题数未下降或重复报同一个 `P0/P1`，提前熔断并推送手机；另外你在手机手动插话时（`/api/events/user-spoke`）自动暂停接力避免打架。

---

## 快速安装与接入 PocketAgents

### 1. 手机端一键安全安装（推荐）

1. 打开手机端 **PocketAgents → 设置 → 扩展插件 → ➕ 从 GitHub 安装**；
2. 填入仓库地址：`https://github.com/oscarka/pocketagents-plugin-relay`，点击 **「安全预检」**；
3. 核对提交哈希并确认后，自动同步安装手机端 **🔁 多机接力台** 与电脑端 MCP 黑板、无人值守录屏引擎及 `relay-builder` / `relay-verifier` 协作技能；
4. 在 `多机接力` 卡片内点 **⚡ 一键同步**，把同一套组件一键同步到你的第二台电脑。

### 2. 启动跨机自动接力服务（解锁自动唤醒接棒与网页录屏大屏）

```bash
cp .env.example .env
# 填入 POCKETAGENTS_HUB_URL 与 PocketAgents 生成的 POCKETAGENTS_INBOUND_TOKEN

POCKETAGENTS_HUB_URL="http://127.0.0.1:8080" \
POCKETAGENTS_PLUGIN_ID="relay" \
POCKETAGENTS_INBOUND_TOKEN="pa_plg_你的token" \
npm run plugin
# 默认监听 http://127.0.0.1:8789
```

在 PocketAgents **设置 → 扩展插件 → 外部 HTTP 扩展服务 → ➕ 新增插件** 中填入：
- **插件 ID**：`relay`
- **插件地址**：`http://127.0.0.1:8789`（若与 Hub 同机，或填你的公网 HTTPS 地址）
- **工作区白名单 `allowedWorkspaces`**：`["my-app"]`
- **鉴权密钥**：默认自动保存在 `~/.pocketagents-relay/plugin-access.token`（权限 `0600`），也可通过 `PLUGIN_ACCESS_TOKEN` 显式指定。
- 开启 **允许反向投递（`allowReverseDispatch`）**，复制自动生成的 `inboundToken` 填回上方环境变量。
- 点击「测连通」，显示 **`多机接力 (Multi-Host Relay) · 在线`** 即就绪。

---

## 两种启动方式（共用同一张接力板，不用来回切电脑）

- **方式 A · 浏览器可视化接力大屏（推荐）**：打开 **`http://127.0.0.1:8789`** → 点 **`🚀 新建协作任务`** → 一屏下拉选 Builder（开发机）与 Verifier（验收机）、点选最大轮数、填大白话目标 → 点 **`🚀 开始执行`**。网页里可直接看每轮进展、在线播放每轮录屏 `recording.mp4`、点看截图大图并随时底部插话。
- **方式 B · PocketAgents 手机聊天栏**：在任意对话底部点 **`🧩 插件`** → 选择 **`🔁 多机接力`** → 一屏选好开发机、验收机、轮数和目标即可开跑。

---

## 命令行检查与自动化测试

```bash
# 运行全部单元 + MCP Stdio E2E + PocketAgents 多机联调测试（Node >= 22.13）
npm test

# 无人值守录制任意页面的手机端操作视频 (.mp4) + 关键帧截图 (.png) + 遥测报告 (report.json)
npm run record -- ./path/to/scenario.json

# 命令行随时查看接力状态 / 人工介入
npm run board -- list
npm run board -- show <topic_id>
npm run board -- intervene <topic_id> --action approve --message "收工"
```

## License

MIT
