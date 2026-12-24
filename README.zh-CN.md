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

计数按**签名（工具 + 规范化入参）**独立统计而非按相邻调用统计，周期轮换或穿插其他工具都不会重置计数；且仅当输出逐字节相同时才累计，正常的读-改-测循环不会触发误报。

| 检测器 | 捕获模式 | 默认阈值 |
| :--- | :--- | :--- |
| **同消息守卫** | 单条助手消息内连续发出 3 次完全相同的工具调用（沿用 v1 行为） | 第 3 次权限询问 |
| **Signal A** | 同一工具与入参反复返回逐字节相同输出（shell 忽略叙述性 `description`；文件按 URI+MIME 哈希） | 第 3 次软提醒，第 6 次权限询问 |
| **Signal B** | ≥ 3 行的输出持续无新增行级信息 | 第 3、5 次软提醒，第 8 次精准询问（且 A ≥ 3），第 12 次熔断 |
| **Signal C** | 同一工具与入参持续返回等价错误，按当前段及之前两段模型输出累计（段 0 在首条 user 消息之前，第 3 条 user 消息淘汰段 0） | 第 4 次软提醒，第 6 次权限询问 |
| **Signal D** | 0–2 行短输出陷入多步周期交替（周期 2–16、至少 3 个完整周期且含 ≥ 2 种不同输出），即便入参变化 | 仅软提醒（永不硬拦截） |

## 工程细节与渐进式参考

完整规格均位于 `docs/design.md`（英文），按主题直达对应段落：

- **检测规则与边界**：为何刻意不对跨方言 shell `command` 做语法改写、文件附件的哈希归一方式，以及两条已知软提醒误报边界（A=3 的有意轮询、D=6 的双文件交替短回执编辑）。→ [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle)
- **权限规则与人工出口**：硬拦截统一走 `doom_loop` 权限询问；尊重更具体的 agent/session 规则与新版宿主自带的 `doom_loop: ask`；旧宿主上「始终允许」按项目与精确资源落盘到插件 KV（A/B/C/熔断彼此隔离）；带反馈拒绝（`CorrectedError`）直接纠偏模型而不粘性停机；真实用户消息重置当轮计数，同时保留 B 的已见行记忆直至压缩；Signal C 失败按跨 user 轮次的三段滑动窗口累计，同签名成功或工作区文件变更时清零。→ [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention)
- **性能开销、内存上限与重启恢复**：在真实 199 次调用事故语料上单次检测约 0.1 ms、检测期零 I/O；内存全有界（4096 签名 LRU、1 万条 16 字符行哈希、64 会话 LRU）；重启后从持久会话历史折叠重建状态；除 `@opencode/plugin`、`@opencode/schema` 与 Effect 外零运行时依赖。→ [Cost and bounds](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#cost-and-bounds)
- **结构化日志与脱敏**：通过宿主 Effect logger 记录小写结构化日志（`sessionID`、`tool`、`signal`、`sigHash`、`resource`）；绝不记录原始命令、URI、token、工具输出与用户反馈文本。→ [Logging](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#logging)

## 报告与链接

- **真实事故分析与逐调用回放**：https://metal-huang.github.io/opencode/doom-loop-report/
- **14 个 Agent Harness 同类实现调研**：https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html
- **上游 PR**：https://github.com/anomalyco/opencode/pull/61328
- **完整设计文档（英文）**：[docs/design.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md) · **E2E 验证记录**：[docs/e2e.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/e2e.md)

## 开发与测试

```bash
pnpm install
pnpm test
pnpm run typecheck
pnpm run build
```

## 许可证

MIT
