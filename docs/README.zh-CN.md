# opencode-doom-loop-detector

[English](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/README.md) · 中文说明

面向 opencode v2 的死循环检测外置插件。用于识别 Agent 陷入重复工具调用（连续重复、周期轮换、持续报同类错），并通过 opencode 原生的 `doom_loop` 权限询问暂停执行。

opencode v2 的权限 schema 保留了 `doom_loop` 动作，但当前主线暂无触发它的代码。安装本插件即可在不修改 opencode runner 的前提下恢复检测。

## 安装

使用命令行安装：

```bash
opencode plugin add opencode-doom-loop-detector@latest
```

或在 `opencode.jsonc` 中直接声明（opencode 启动时会自动安装缺失的 npm 插件）：

```jsonc
{
  "plugins": ["opencode-doom-loop-detector@latest"]
}
```

无需额外配置，默认阈值开箱即用。

<details>
<summary>使用自定义源码构建（如 PR #61328 分支）时的说明</summary>

官方 `dev` 分支目前不含内置死循环插件。如果你运行的是已内置 `opencode.doom.loop` 的自定义源码构建（例如 PR #61328 分支），请勿同时启用本独立 npm 包——宿主按插件 ID 去重时会优先保留内置版本，导致独立包处于未激活状态。详见 [宿主兼容性说明](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#host-compatibility)。

</details>

## 检测范围

Signal A 与 Signal C 按**签名（工具 + 规范化入参）**独立累计而非按相邻调用统计，因此周期轮换或穿插其他工具都不会重置它们的计数。其中 Signal A 仅在成功输出逐字节相同时递增（输出在变化的正常读-改-测循环不会推高 Signal A 计数）；Signal B 按全局多行新颖度计数（任意工具产出新多行信息都会重置 `bStreak`）；Signal C 跨三段用户轮次累计归一化等价错误；Signal D 检测含 ≥ 2 种不同输出的短输出周期交替。

| 检测器 | 捕获模式 | 默认阈值 |
| :--- | :--- | :--- |
| **同消息守卫** | 单条助手消息内累计发出 3 次相同签名工具调用（无需相邻；同签名 + 规范化入参；沿用 v1 单消息防爆发维度） | 第 3 次发射前权限询问 |
| **Signal A** | 同一工具与规范化入参反复返回逐字节相同输出（shell 忽略叙述性 `description`；文件按 URI+MIME 哈希） | 第 3 次软提醒，累计满 6 次后（第 7 次发射前）权限询问 |
| **Signal B** | 多行输出（剔除空白与分隔行后 ≥ 3 行，比对前归一化数字/时长/时间戳/十六进制 ID）新增行级信息不足（新增行 `< 2` 且新颖占比 `< 50%`） | 第 3、5 次软提醒，满 8 次且 A ≥ 3 后（第 9 次发射前）定点询问，满 12 次后（第 13 次发射前）熔断询问 |
| **Signal C** | 同一工具与规范化入参持续返回等价归一化错误（含重复的相同参数校验失败），按当前段及之前两段模型输出累计（段 0 在首条 user 消息之前，第 3 条 user 消息淘汰段 0） | 第 4 次软提醒，满 6 次失败记账后（第 7 次发射前）权限询问 |
| **Signal D** | 0–2 行短输出陷入多步周期交替（周期 2–16、至少 3 个完整周期且含 ≥ 2 种不同输出），即便入参变化 | 仅软提醒（永不硬拦截） |
| **Unobserved 层** | `question` 工具与仍在后台运行的 `shell`（`metadata.status === "running"`），不进入 A/B/C/D | 满 6 次记账后（第 7 次发射前）一次性权限询问 |

> **豁免说明**：外层 Code Mode 的 `execute` 工具默认豁免，仅对其内部重新进入的真实工具调用记账。

## 工程细节与渐进式参考

完整规格均位于 `docs/design.md`（英文），按主题直达对应段落：

- **检测规则与边界**：为何刻意不对跨方言 shell `command` 做语法改写、文件附件的哈希归一方式，以及两条已知软提醒误报边界（A=3 的有意轮询、D=6 的双文件交替短回执编辑）。→ [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle)
- **权限规则与人工出口**：硬拦截统一走 `doom_loop` 权限询问；尊重更具体的 agent/session 规则与新版宿主自带的 `doom_loop: ask`；旧宿主上「始终允许」按项目与精确资源落盘到插件 KV（A/B/C/熔断彼此隔离）；带反馈拒绝（`CorrectedError`）直接纠偏模型而不粘性停机；真实用户消息重置当轮计数，同时跨用户轮次保留 B 的已见行记忆（执行结束收紧至最新 1,000 行、上限 1 万条按较老半量 FIFO 淘汰，压缩时清空）；Signal C 失败按跨 user 轮次的三段滑动窗口累计，同签名成功或工作区文件变更时清零。→ [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention)
- **性能开销、内存上限与重启恢复**：进程内纯哈希计数、检测期零 I/O（短输出下亚毫秒级，开销随工具输出长度线性增长）；内存全有界（签名/未观测/失败三张映射各 4,096 条 LRU、1 万条 16 字符行哈希按半量 FIFO 淘汰且执行结束收紧至 1,000 条、64 会话 LRU）；重启后从持久会话历史折叠重建状态；无额外运行时依赖，宿主需满足 `peerDependencies` 版本约束（`@opencode/plugin@^2.2.5`、`@opencode/schema@^2.2.5`、`effect@4.0.6`）。→ [Cost and bounds](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#cost-and-bounds)
- **结构化日志与脱敏**：通过宿主 Effect logger 记录小写结构化日志（`sessionID`、`tool`、`signal`、`sigHash`、`resource`）；绝不记录原始命令、URI、token、工具输出与用户反馈文本。→ [Logging](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#logging)

## 14 个 Agent Harness 横向对比摘要

设计本插件前，我们对 14 个开源/商业 Agent 工具的循环检测机制做了源码级调研：

- **仅比对相邻调用**（`opencode v1`、`Cline`、`Roo Code`、`crewAI`、`AutoGPT`、`takt`）：只要穿插一次其他工具调用就会清零计数（即便 `takt` 将 `resultHash` 纳入四元组亦然），周期轮换（如 `status → diff --stat → diff file`）永远逃逸。
- **无输出门控的跨步计数 / 固定短窗口 / 仅提醒不拦截**（`kimi-code`、`OpenClaw`、`deepseek-harness`）：`kimi-code` 做跨步累计（3/5/8/12）但不比对输出；`OpenClaw` 窗口 30、拦截档 20，在周期 4 轮换下每 30 次调用窗口内任一签名最多出现 8 次，远低于 20 次拦截档；而 `deepseek-harness` 仅注入提醒，在模型「嘴上承认循环却继续调用」的事故里拦不住。
- **周期匹配 + LLM 语义判定**（`gemini-cli`）：能发现轮换，但用户消息会硬清零，且引入 LLM 成本、延迟与不确定性。
- **无通用内联工具循环门控**（`Claude Code`、非 goal 模式的 `Codex`、`pi`、`AgentSight`）：在框架层未做通用内联拦截（`AgentSight` 为进程外观测工具，无内联门控）。
- **本插件方案**：Signal A/C 按签名独立计数且无时间窗口衰减，Signal A 以输出逐字节相同为累计门槛，辅以多行新颖度（B）、跨三段归一化失败等价（C）与短输出周期软提醒（D），纯本地零 LLM 依赖，硬拦截统一走原生 `doom_loop` 权限询问。

完整 14 家对比矩阵与搁浅 PR 回放见：[14 个 Agent Harness 同类实现调研](https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html)。

## 常见问题（FAQ）

### 这会替代 opencode 内置的 `doom_loop` 吗？

不会。当前官方 `dev` 主线没有触发 `doom_loop` 的内置代码，本插件负责在原生权限动作上补回检测能力。若你运行的是已内置 `opencode.doom.loop` 的源码构建（例如 PR #61328 分支），宿主按插件 ID 去重时会优先使用内置版本。详见 [宿主兼容性说明](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#host-compatibility)。

### 为什么 Signal A 要以输出逐字节相同为门槛，而不是只看工具入参？

正常的读-改-测循环经常反复运行同一条测试命令，但每次输出都在变化。要求输出逐字节相同才能累计，可以从根上避免误伤正常开发工作流。

### 为什么不做 shell 命令的 AST 语法归一化？

在 `bash`、PowerShell、`cmd.exe` 等不同方言间猜测命令等价容易误合并不同语义的命令，破坏 Signal A 的精确入参契约。命令写法微调由输出侧的 Signal B 兜底捕获。详见 [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle)。

### 点了「始终允许（Allow always）」之后会怎样？

在自带 `doom_loop: ask` 默认规则的新版宿主上，授权直接写入宿主 `PermissionSaved`；在旧宿主上，本插件按 `(项目, 精确资源)` 写入插件 KV，且 A/B/C/熔断彼此隔离，放行某条轮询命令不会关闭其他死循环保护。详见 [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention)。

### 正常的读-改-测循环会被误拦截吗？

只要输出在变化就不会累计。目前已明确记录两条仅触发软提醒（永不硬拦截）的边界：有意重复轮询达到 `A=3`，以及双文件交替编辑且返回稳定 0–2 行短回执达到 `D=6`。

## 报告与链接

- **真实事故分析与逐调用回放**：https://metal-huang.github.io/opencode/doom-loop-report/
- **14 个 Agent Harness 同类实现调研**：https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html
- **上游追踪 Issue**：https://github.com/anomalyco/opencode/issues/59339
- **上游 v2 量化事故报告**：https://github.com/anomalyco/opencode/issues/61578
- **上游 PR**：https://github.com/anomalyco/opencode/pull/61328
- **完整设计文档（英文）**：[docs/design.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md) · **E2E 验证记录**：[docs/e2e.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/e2e.md) · **安全策略**：[SECURITY.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/SECURITY.md)

## 开发与测试

```bash
pnpm install
pnpm test
pnpm run typecheck
pnpm run build
```

## 许可证

MIT
