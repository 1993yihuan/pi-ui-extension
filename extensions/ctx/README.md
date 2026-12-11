# CTX 上下文与性能面板

CTX 面板在右侧边栏中展示当前会话的模型与思考等级、上下文窗口占比与运行增量、缓存命中率、分类 token 估算、图片数量以及实时运行性能指标（`extensions/ctx/`）。

## 面板布局与渲染顺序

`ContextPanel`（`extensions/ctx/panel.ts`）由上至下依次渲染：

1. **模型与思考等级**：`<model>｜<thinkingLevel>`（无模型时显示 `no-model` / `未选择模型`；关闭思考时显示 `off` / `关闭`；thinking 等级使用渐变色渲染）。
2. **用量摘要与缓存命中率**：左侧显示 `<percent>%/<contextWindow>`（如 `42%/200K`，未知时为 `?/?`）及本次运行净增量（`+X` 或 `−X`，为 0 或未建立基准时不显示）；宽度允许时右侧对齐显示 `Cache:<rate>%` / `缓存:<rate>%`（未知时为 `:?`）。
3. **上下文进度条**：按 `<60%`（success）、`>=60%`（warning）、`>=85%`（error）着色；当本次运行有正增量且窗口有效时，已填充段最右侧用 accent 色块标出增量份额（至少 1 列，不超过已用段长度）。
4. **分隔线**（`─`）。
5. **分类估算与图片统计**：展示 `System`、`Tools`、`Messages`、`Tool Results`、`Summary`、`Other` 六类估算 token 与占比（无快照时显示 `No snapshot available` / `暂无上下文快照`），以及 `Images` / `图片` 数量（未观测时显示 `⚠ Images not observed` / `⚠ 图片 未观测到`）。宽度不足时标签与数值自动拆行显示。
6. **分隔线**（`─`）与 **活动指标**（原独立 ACTIVITY 面板已合并至此）：
   - 第一行：状态与平均性能，如 `Ready` / `就绪`，或 `N turns · 时长 · AVG TTFT ... · AVG TPS ...`（settled 后显示 `done` / `已完成` 或 `aborted` / `已中断`；窄屏依次回退为仅状态、`NT ... 时长` 或仅平均值，以保持单行可见）。
   - 第二行：最新一次观测到的 `TTFT`（含 `fast`/`normal`/`slow` 或 `快`/`正常`/`慢` 速度标签；运行中尚无 TTFT 时附带 `· pending` / `· 等待中`）。

CTX 面板在 `extensions/sidebar/default-panels.ts` 中配置最小高度为 `10` 行、最大高度为终端行数的 `35%`（至少 `10` 行），外层包裹 `AdaptiveScrollView`（不跟随末尾，内容超出时显示滚动条并支持滚轮滚动，不获取编辑器键盘焦点）。

## 估算口径（`ctx/data.ts`）

- **本地启发式**：`estimateTextTokens()` 使用 `Math.ceil(text.length / 4)`（按 UTF-16 字符长度 / 4 向上取整），**不是模型 tokenizer 或计费数据**。
- **消息转换与分类**：已知角色（`user`、`assistant`、`toolResult`、`custom`、`bashExecution`、`compactionSummary`、`branchSummary`）先经 SDK `convertToLlm` 转换再提取文本（因此包含摘要与 bash 包装/截断提示），仍按原始角色归类：`user`/`assistant` 归入 `Messages`，`toolResult` 归入 `Tool Results`，`compactionSummary`/`branchSummary` 归入 `Summary`，其余归入 `Other`（`excludeFromContext` 为 true 的 `bashExecution` 不计入）；未知扩展角色安全降级为仅读取外层 `content`。百分比分母为六类已覆盖估算 token 之和，不以模型窗口校准。
- **System 与 Tools**：
  - `System` 读取 `ctx.getSystemPrompt()`，不可用时记为 `unknown`。
  - 未观测到 provider 请求时，`Tools` 通过 `pi.getActiveTools()` 与 `pi.getAllTools()` 选取当前启用工具，逐一序列化 `{ name, description, parameters }` 估算；无启用工具记为 `0`，缺失定义或无法序列化时记为 `unknown`。
  - 触发 `before_provider_request` 后，若请求体符合可识别的 provider 信封格式（Gemini 的 `config.tools`/`contents`、Bedrock 的 `toolConfig.tools`/`messages`，或 Anthropic/OpenAI 的顶层 `tools` 与 `messages`/`input`），优先按序列化后的 provider 工具字段估算 `Tools`（空或缺失记为 `0`），并统计请求内容中的图片块数量（含 `image`/`image_url`/`input_image`、Gemini `inlineData` 图片 MIME 与 Bedrock `image` 结构）；无法识别时保留上下文消息回退值。
- **快照来源与估算复用**：
  - `context` 事件直接基于 `event.messages` 生成快照（来源为 `context hook`），并清除上一轮的 provider 工具/图片观测缓存。
  - `session_start`、`session_tree`、`session_compact`、`turn_end` 与 `agent_settled` 通过 `ctx.sessionManager.buildSessionProjection()` 重建已应用上下文编辑和压缩的活动分支（过滤 `system` 角色消息，来源为 `active branch`）。
  - `installContextEstimates` 通过 `readBranchKey()` / `sameBranchKey()` 缓存活动分支的消息估算结果：当 `turn_end` 与紧随其后的 `agent_settled` 处于同一分支叶节点（`sessionManager`、`sessionId`、`leafId`、`leaf` 均未变化）时，直接复用已缓存的 `MessageContextEstimate`，避免重复执行耗时的 `buildSessionProjection()` 全量扫描；同时每次刷新仍会重新读取 `ctx.getSystemPrompt()`、启用工具定义、provider 观测值并更新增量与基准。

## 宿主 `getContextUsage()` 缓存与失效策略（`ctx/usage.ts`）

- Pi 宿主的 `ctx.getContextUsage()` 每次调用都会执行完整的会话投影与 token 扫描。为避免 `ContextPanel.render()` 在每帧渲染时重复触发宿主扫描，`createPanelContextUsage()` 使用 `createContextUsageCache()` 按 `BranchKey` + `modelKey`（`provider`、`id`、`contextWindow`）缓存其返回值。
- **虚拟模型不缓存**：当 `model.api === "pi-virtual"` 时直接回退为每帧读取宿主（因为路由到的物理模型上下文窗口可能在分支叶节点未移动时变化）；`sameWindow()` 也会校验宿主返回的 `contextWindow` 与当前模型声明一致，避免缓存路由器不匹配结果。
- **显式失效时机**：除分支叶节点或模型窗口变化外，`extensions/index.ts` 在 `message_end`（处理原地替换消息但未移动叶节点的场景）、`session_tree`、`session_compact` 和 `model_select` 事件时调用 `contextUsage.invalidate()` 主动清除缓存。

## 本次运行增量与缓存命中率

- **运行增量**：以单次 agent 运行为单位（`before_agent_start` 重置当前基线 `settledTotal` 为当前总量并清空增量；`turn_end` 重算快照并计算与 `settledTotal` 的差值但不推进基线；`agent_settled` 重算快照、更新增量并将 `settledTotal` 推进到结算后总量）。`session_start`、`session_tree`、`session_compact` 会重建快照并将基线重置为当前总量（不显示增量）。压缩导致的上下文减少显示为负增量（`−X`，warning 色）。
- **缓存命中率**（`extensions/index.ts`）：在 `session_start` 和 `session_tree` 时遍历当前分支 `message` 条目的 `usage`，并在每个 assistant `message_end` 时累加 `input`、`cacheRead`、`cacheWrite`；按 `cacheRead / (input + cacheRead + cacheWrite) * 100` 计算百分比并四舍五入显示（分母为 0 时显示 `0%`）。

## 活动追踪、流式采样与国际化

- **活动追踪**（`ctx/activity.ts`）：在 `agent_start`、`turn_start`、`before_provider_request`、`message_update`、`message_end`、`tool_execution_start`/`end`、`turn_end` 与 `agent_settled` 中采样 TTFT、TPS、回合与工具状态；`agent_settled` 遇到 `event.aborted === true` 时将未完成工具标记为 `cancelled` 而非 `failed`。`default-panels.ts` 仅在 `activity.phase === "running"` 时启动每秒一次的 `tui.requestRender()` 定时器以刷新运行用时，结束后立即停止。
- **流式采样节流**（`createStreamingTokenSampler`）：首条正输出 token 立即更新以即时测得 TTFT，此后至少间隔 `150 ms` 才重新采样 `estimateTokens(message)`，且 token 数未变化时不触发回调重绘。
- **中英文国际化**（`extensions/i18n.ts`）：面板中的所有用户可见标签与状态（如 `Ready`/`就绪`、`done`/`已完成`、`aborted`/`已中断`、`pending`/`等待中`、`Cache`/`缓存`、`Images`/`图片`、`not observed`/`未观测到`、六类分类名及 `[fast]`/`[快]`、`[normal]`/`[正常]`、`[slow]`/`[慢]` 速度标签）均遵循 `PI_UI_LANG` / `PI_UI_LANGUAGE` 与 `LC_ALL` / `LC_MESSAGES` / `LANG` 的语言选择逻辑，保持单语言界面。

## 限制

- 所有分类统计与增量均为明确标记的本地启发式估算，不代表最终请求精确 token 或计费统计；后加载扩展仍可能改写上下文或 provider payload，不同 provider 的隐含转换与包装开销不可见。
- 只含图片的消息可见文本 token 估算为零，不代表图片 token 成本为零。
- 本扩展不修改 Pi Core 或全局配置文件；全屏鼠标滚轮与极窄终端效果建议在真实终端中核验。
