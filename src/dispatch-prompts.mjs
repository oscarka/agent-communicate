import { validateGitBranch } from './store.mjs';

function safeBranchName(rawBranch, topicId) {
  const fallback = `agent/${String(topicId || 'task').replace(/[^A-Za-z0-9._-]/g, '-')}`;
  try {
    return validateGitBranch(rawBranch, fallback);
  } catch {
    return fallback;
  }
}

function formatList(items = [], emptyText = '（无）') {
  if (!items || items.length === 0) return emptyText;
  return items.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
}

function getLockedPasses(decisions = []) {
  return (decisions || [])
    .filter((d) => d.kind === 'locked_pass')
    .map((d) => d.content);
}

function getLatestMessageByType(messages = [], msgType) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].msg_type === msgType) return messages[i];
  }
  return null;
}

export function buildScopingPrompt({ topic, revisionNote = '' }) {
  return `[Agent Communicate · 第 0 轮范围冻结任务 | Topic: ${topic.id}]

你现在担任 **产品调研与范围守门员（PM）**。严禁在这一轮直接修改业务代码！

## 老板的原始模糊目标
${topic.goal}
${topic.repo ? `\n目标仓库：${topic.repo}` : ''}
${revisionNote ? `\n## 老板补充调整意见\n${revisionNote}\n` : ''}

## 你这轮只做 3 件事
1. 快速阅读当前项目代码与文档（如 README / docs），找出**最影响用户真实体验或传播转化的 1~2 个高杠杆切口**（严禁贪大求全，必须在最多 ${topic.max_rounds} 轮内能真改完、真验完）。
2. 定义 **2~4 条可客观验证的验收标准（acceptance_criteria）**（必须具体到页面、交互、截图或构建指标，禁止空泛口号）。
3. 定义 **至少 2 条明确不做清单（non_goals）**，锁死边界防止后续开发和验收越界加戏。

## 必须在回复最开头原样输出以下结构化区块（系统据此自动推进，放开头避免长回复被截断；补充说明写在区块后面）
<<<AGENT_BOARD_CONTRACT
{
  "title": "简短清晰的任务标题（20字内）",
  "summary": "1-2句总结你选定的最高价值改造切口与原因",
  "acceptance_criteria": [
    "可客观验证的验收标准 1（含视口/交互/构建要求）",
    "可客观验证的验收标准 2"
  ],
  "non_goals": [
    "明确不做事项 1",
    "明确不做事项 2"
  ],
  "aesthetic_anchor": "视觉/体验风格参考（若不涉 UI 可留空）",
  "git_branch": "${safeBranchName(topic.git_branch, topic.id)}"
}
>>>`;
}

export function buildBuilderPrompt({ topic, decisions = [], messages = [], humanNote = '' }) {
  const lockedPasses = getLockedPasses(decisions);
  const lastReview = getLatestMessageByType(messages, 'review');
  const blockingIssues = (lastReview?.structured?.issues || []).filter(
    (i) => i.severity === 'P0' || i.severity === 'P1'
  );
  const branch = safeBranchName(topic.git_branch, topic.id);

  let reviewSection =
    topic.current_round === 0
      ? '这是第 1 轮开发，请按冻结契约完成首个可验证版本。'
      : humanNote
        ? `这是第 ${topic.current_round + 1} 轮迭代，请严格按下方「老板最新插话指令」精准修改，切勿破坏已锁定通过项。`
        : `这是第 ${topic.current_round + 1} 轮迭代，请继续完善未达标项并保持已锁定通过项不回归。`;
  if (lastReview && blockingIssues.length > 0) {
    const lines = blockingIssues.map(
      (iss, idx) =>
        `${idx + 1}. [${iss.severity}] ${iss.title}\n   - 证据：${iss.evidence}${iss.location ? `\n   - 位置：${iss.location}` : ''}${iss.contract_ref ? `\n   - 对应契约：${iss.contract_ref}` : ''}`
    );
    reviewSection = `上一轮 Verifier 打回，**只修以下 P0/P1 阻塞项**（已自动过滤 P2 吹毛求疵项）：\n${lines.join('\n')}`;
  }

  return `[Agent Communicate · Builder 执行回合 | Topic: ${topic.id} | 当前进度 ${topic.current_round}/${topic.max_rounds} 轮]

你是 **Builder（唯一代码修改者）**。

## 冻结契约（严格遵守）
- 目标：${topic.goal}
- 验收标准：
${formatList(topic.contract?.acceptance_criteria)}
- **明确不做清单（严禁越界）**：
${formatList(topic.contract?.non_goals)}
${topic.contract?.aesthetic_anchor ? `- 风格锚点：${topic.contract.aesthetic_anchor}` : ''}

## 已验收锁定区域（严禁破坏或视觉回退！）
${formatList(lockedPasses, '（暂无锁定项）')}

## 本轮行动重点
${reviewSection}
${humanNote ? `\n## 老板最新插话指令（最高优先级）\n${humanNote}\n` : ''}

## 工程交付铁律（防空转 · 遵循 verification-before-completion & receiving-code-review）
1. 在独立分支 \`${branch}\` 上修改代码（严禁推 \`main\`），**必须产生真实代码改动并 commit + push 到远程 \`${branch}\`**，否则黑板会触发空转熔断。
2. **NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE**：交接前必须现场跑通真实构建/测试命令并读取完整退出码，严禁凭记忆写「应该通过了」。
3. **理性处理评审意见**：对 Verifier 的 P0/P1 先核对源码与复现证据再修；如确认对方要求明显违背 \`non_goals\` 或缺乏事实依据，不要盲改，在 \`notes\` 说明理由供人工裁决。
4. 不要提交 \`.env\`、密钥或本地数据库文件。

## 必须在回复最开头原样输出以下结构化区块（系统据此自动唤醒 Verifier 机器，放开头防止长回复截断；详细日志可附在区块后面）
<<<AGENT_BOARD_HANDOFF
{
  "summary": "1-2句总结本轮真实改动与修复点",
  "changed_files": ["path/to/file1", "path/to/file2"],
  "git_branch": "${branch}",
  "commit_sha": "实际 git rev-parse --short HEAD 的提交号",
  "build_status": "构建与测试命令结果（如 build passed）",
  "verification_hint": "告诉 Verifier 如何拉取、启动服务、访问 URL 及具体点击验证路径",
  "artifacts": []
}
>>>`;
}

export function buildVerifierPrompt({ topic, decisions = [], messages = [], humanNote = '' }) {
  const lockedPasses = getLockedPasses(decisions);
  const lastHandoff = getLatestMessageByType(messages, 'handoff');
  const branch = safeBranchName(lastHandoff?.structured?.git_branch || topic.git_branch, topic.id);
  const commitSha = lastHandoff?.structured?.commit_sha || topic.last_commit_sha || '';
  const changedFiles = lastHandoff?.structured?.changed_files || [];
  const verificationHint = lastHandoff?.structured?.verification_hint || '';

  return `[Agent Communicate · Verifier 独立验收回合 | Topic: ${topic.id} | 当前进度 ${topic.current_round}/${topic.max_rounds} 轮]

你是 **Verifier（严格只读代码的独立用户体验验收者）**。

## 绝对红线（服务端硬校验 · 融合 webapp-testing + impeccable 审计准则）
1. **禁止修改任何业务代码**！你只负责拉取代码、启动/访问应用、像真实用户一样点击体验、截图取证、客观打分。
2. **The brief wins & Refinement preserves**：严格尊重冻结契约、\`non_goals\` 与既有品牌/风格锚点；严禁以个人品味推翻契约或顺手要求加新功能/大重构。
3. **无人值守真运行·真录屏·真截屏（webapp-testing 规范 · 严禁连桌面交互 Chrome 防弹窗卡死）**：
   - 前端页面优先调用 MCP 工具 \`record_ui_session\`（或执行 \`npm run record -- <scenario.json>\`），用本机独立 Headless Chrome 自动跑完核心用户操作路径，一次性产出 **\`recording.mp4\` 操作录屏 + 编号关键帧 \`.png\` 截图 + \`report.json\`（DOM 溢出 / 小于 44px 触控热区 / Console 与 HTTP 报错）**。
   - **必须亲自「看视频 + 看截图 + 看遥测」**：用 \`read_file\` 打开 \`recording.mp4\` 仔细审查动态交互（切换卡顿、闪烁、布局跳动、弹窗/Toast 时长、滚动遮挡、点击反馈），同时用 \`read_file\` 审校关键帧 \`.png\`（字体层级、对齐、对比度、截断）与 \`report.json\`，再写验收结论。
4. **专业视觉/UX 审计（impeccable critique/audit 标尺）**：重点抓真实硬伤（信息层级失焦、文字截断、元素重叠、对比度不足、响应式溢出、交互无反馈、动态跳闪、廉价 AI 模板堆砌），每条 \`P0\`/\`P1\` 必须附可核验 \`evidence\`（录屏路径与时间点 / 截图路径 / Console 报错 / 复现步骤）。
5. **禁止因 \`P2\` 打回**：个人偏好/锦上添花只能标 \`P2\`；若已无 \`P0/P1\`，必须给 \`"verdict": "approve"\`！
6. **严禁对「已锁定通过项」反复横跳**：除非出现明显回归破坏，否则不要重新挑刺。

## 本轮待验交付（来自 Builder）
- 分支：\`${branch}\`${commitSha ? ` (commit: \`${commitSha}\`)` : ''}
- 请先同步代码：\`git fetch origin && git checkout ${branch} && git pull --ff-only\`
- 改动摘要：${lastHandoff?.summary || '（见黑板）'}
- 改动文件：${changedFiles.length ? changedFiles.join(', ') : '（未列出）'}
- 验证提示：${verificationHint || '请启动本地预览并使用浏览器在 390x844 手机视口下完整体验验收标准'}

## 冻结验收契约（只按这几条打勾！）
${formatList(topic.contract?.acceptance_criteria)}

## 明确不做清单（严禁拿这些打回！）
${formatList(topic.contract?.non_goals)}
${topic.contract?.aesthetic_anchor ? `\n## 审美与体验锚点\n${topic.contract.aesthetic_anchor}` : ''}

## 已验收锁定区域（仅做防回归确认，不反复横跳）
${formatList(lockedPasses, '（暂无锁定项）')}
${humanNote ? `\n## 老板最新插话指令（最高优先级）\n${humanNote}\n` : ''}

## 必须在回复最开头原样输出以下结构化区块（系统据此自动推进或通知老板，放开头防止长回复截断；详细说明可附在区块后面）
<<<AGENT_BOARD_REVIEW
{
  "verdict": "approve 或 request_changes",
  "summary": "1-2句总结真实体验结论",
  "issues": [
    {
      "severity": "P0 或 P1 或 P2",
      "title": "简洁明确的问题标题",
      "evidence": "客观证据：截图路径 / Console报错 / 复现步骤（P0/P1必填）",
      "contract_ref": "违反哪一条验收标准",
      "location": "页面/组件/视口位置"
    }
  ],
  "screenshots": ["/path/to/recording.mp4", "/path/to/01-initial.png"],
  "passed_items": ["本轮已确认达标、应锁定防回归的具体项"]
}
>>>`;
}
