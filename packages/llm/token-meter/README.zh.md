---
description: "面向用户与维护者的具备回放感知的 token 与上下文压力计量说明：评估提示词规模或构建压缩（compaction）与占用显示。"
kind: "package-reference"
---

# @deepseek-ai/dsh-token-meter

[English](README.md) | 中文

## 概述

使用 `ctx.tokenMeter` 估算会话当前的请求与上下文压力，或为单条消息计价。测量会回放持久会话日志，结果确定且不进行模型调用，因此压缩、占用显示与遥测可以共享同一结果。该服务依赖会话投影；消费方可以读取 `tokenUsage`、`contextPressure` 与 `contextBreakdown`；文本和没有图片定价的路由采用近似的固定启发式规则，存在声明时应用视觉 token 定价，文件则按模型可见的句柄文本计价。只有请求 envelope 完全相同时才复用提供方报告的用量；本包不添加模型可见内容，也不在 loop 中做决策。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当消费方需要为压缩决策、占用显示或遥测获取 token 或上下文压力时挂载本插件。估算器没有任何配置，也不添加模型可见表面；模型容量属于拥有精确提供方／模型路由的适配器，可通过 `ctx.llm.resolveModelInfo().context` 获取。

### 何时选择

当多个插件应该就同一种基于回放的测量达成一致时选择它——压缩规划、占用 UI 与压力检查都读取同一个 fold。测量回放持久会话日志，因此确定、无需模型调用，并精确反映已记录内容。文本和未声明图片定价的路由使用固定启发式规则；当部署需要精确到计费级别的计数时，使用提供方分词器。

### 测量压力

`ctx.tokenMeter` 暴露两个操作。`measure(session, requestHeader?)` 在同一个已消费日志 revision 上返回独立、深度不可变的快照：`totalTokens` 是请求与响应压力，`surfaceTokens` 是仅表面的路由定价总量，等于 `nodes[].tokens` 之和。可选 `requestHeader` 覆盖会选择计价路由与压力字段；节点集合仍描述当前会话。`estimateMessage(message)` 用固定启发式规则为一条消息计价。每次调用都会克隆带位置的表面节点，因此测量是 O(surface)。

```text
const { totalTokens, surfaceTokens, nodes } = ctx.tokenMeter.measure(session)
const price = ctx.tokenMeter.estimateMessage(message)
```

每次测量都会通过可选的 `llm` 服务解析生效 envelope 的提供方／模型。适配器声明图片定价时，图片出现处使用路由请求的视觉 token 价格加模型可见文本，`image/offload` 事件选中的出现位置则按路由的占位文本计价，与表层实际发送的一致；其他路由保持固定启发式规则。文件出现处使用同一个 `llm` 服务为适配器分发解析的确切、与路由无关的 句柄文本，其中包含当前执行世界路径或明确的无路径说明。每个节点还携带与路由无关的 `heuristicTokens`，供替换影子价使用。只有当最新成功调用的规范请求 envelope 与已测量 envelope 匹配、且其总量不低于该调用完整路由定价锚点时，才复用提供方用量；否则会对完整当前 envelope 与表面做估算。表面变更保持相对于按同一路由重新定价的匹配锚点的带符号值，包括缩减替换后的负 delta。

测量锚点包含成功的 `assistant/message` 之前的已计价表面，包括 `step/start` 之后接纳的系统与用户消息，以及重试之前执行的替换。持久输出未变时，完成调用的表面增量为零：其提示词已包含在提供方用量中。后续表面变更仍是相对于该锚点的带符号增量。

### 会话投影

token-meter 通过必需的 `ctx.sessionProjections` 服务注册五个客户端投影单元（`tokenUsage`、`modelUsageBySession`、`taskTiming`、`contextPressure`、`contextBreakdown`）和一个仅供宿主使用的单元。Host 消费方调用 `ctx.tokenMeter.contextPressure(session)` 同步读取提供方报告的最新提示词规模和路由容量；注册句柄保留在内部。`tokenUsage` 携带完整持久日志中的 `uncachedInputTokens`、`outputTokens`、`cacheReadTokens` 与 `cacheWriteTokens`。最终 assistant 消息样本会替换同一次尝试的流式用量；`llm/retry-started` 会结束该替换范围，因此同一步骤中的重试会贡献另一次计费用量。`contextPressure` 携带可选 `pressureTokens`（提供方报告的最新提示词规模）、可选 `projectedTokens`（下一个请求的提示词将花费多少）与来自最新一条 `request/context` 记录的可选 `contextWindow`。`contextBreakdown` 携带启发式 `systemTokens`、`toolsTokens` 与 `messageTokens`——上下文的构成，而非提供方计费规模。卸载插件会移除全部五个客户端键和宿主专用单元。仅宿主使用的 `tokenMeasurement` 保存请求头引用、未结束的步骤，以及最近一次成功调用的用量和输出价格。它不保存消息数组、工具定义、附件数据或价格缓存。计量历史有误时，只记录首次失败的位置，其他投影更新和检查点仍可继续；`measure()` 在该事件处报告原有错误，不提交价格或推进读取位置。状态版本 2 会丢弃旧版计量记录，再从日志重建。

图片省略重新计算现有节点的价格，同时保留此前的用量锚点。固定引用启发式规则不计入 `offloaded` 元数据，因此一次省略决定不改变 `contextBreakdown` 或标量启发式总量，按路由的测量则把所选图片的视觉价格换成占位文本价格。

`contextBreakdown` 把 surface 顺序中最后一个非空且存活的 `system/message` 归入 `systemTokens`；休眠的空节点不贡献 token，没有非空系统消息时为零。`messageTokens` 包含其余所有可见节点，包括被取代的提示词。在追加、已计量的压缩与裁剪、系统提示词改写或清空之后，两者之和等于 `measure().nodes[].heuristicTokens`；对非系统范围的未计量替换以零增量折叠，与 `contextPressure` 相同。`toolsTokens` 跟随最新 `request/header`。三个数字都使用固定启发式规则，而非路由图片定价或文件句柄投影；它们是近似构成，不是计费数据或 `projectedTokens`。

`deriveTurnTokenUsage(events)` 为浏览器消费方把一个完整轮次折叠为精确的逐次尝试与整轮用量。生命周期证据缺失、计数不安全或精确总量矛盾时不返回结果；只有每次参与的尝试都报告可选缓存、推理或路由值时，相应汇总才会出现。

### 对话用量与任务计时

`ctx.tokenMeter.modelUsage(session)` 读取 `modelUsageBySession` 投影：按实际 `provider/model` 返回一行，包含未缓存输入、输出、可选的完整 cache/reasoning/total 桶、尝试次数以及明确的 `complete`/`partial`/`missing` 覆盖状态。存在 `assistant/message.source` 时以它为准，否则使用结算前最新的 `request/header` 归因；重试新增一次尝试，最终消息只替换自己的尝试，fork 继承事件不计数。无法证实路由的有效用量放入 `unattributed`，不归给当前选择。

`ctx.tokenMeter.conversationUsage(root, signal?)` 是异步接口。它遍历 `parentSession` 指向当前根、且 `origin: 'subagent'` 的存活子 Session；挂载 `sessionQuery` 时，还会从会话语料发现已持久化子 Session 并通过 `inspectSession` 读取其日志。因此子 Agent 完成并卸载后，重开父对话仍能查到其用量。查询服务缺失或列举失败时，`persistedDiscovery` 为 `unavailable`，`unavailableChildren` 统计已知但读取失败的子 Agent。普通 fork 是独立对话，不参与遍历；外部目录项标为 `externalUncovered`。合并根与委派合计时，零请求一侧是中性的：可选 cache、total 或 reasoning 桶只有在实际参与的某次尝试未上报时才消失。`tests/fixtures` 下的无密钥 fixture 回放真实调用捕获的原生提供方用量。

`ctx.tokenMeter.taskRuns(session)` 从 `agent/inbox/spliced`、`turn/start` 和 `turn/end` 派生持久任务运行：`taskRunId` 为 `turn:<n>`，`acceptedAt` 取首条排队消息的持久接受时刻，终态跟随 turn 结束原因，没有结束事件的运行标为 `running` 且 `incomplete: true`。任何 turn 开始前被取消 splice 移除的 `next-turn` 消息会记为 `submit:<message-id>`、终态 `aborted`；同一条消息随后进入 `next-step` 表示改为 steer，该取消记录会被撤回；原地编辑保留原接受时刻。存活运行从排队接受到 turn 结束使用每 Session 的单调时钟计时，并把该测量作为持久 `task/telemetry` 追加；墙上时钟回拨不会缩短已完成运行，而仅靠墙上时钟的兜底也不会让终态运行缺少时长。`recordTaskStart(session, { turn, acceptedAt })` 可持久记录更早的宿主接受时刻，其 `{ messageId, acceptedAt }` 形式则登记尚未确定 turn 的排队消息接受时刻，由稍后的 `agent/inbox/spliced` 与该消息所属 turn 继承；可选的单调时钟 `startedAt` 若在 pre-turn 等待（例如附件接纳或创建 Agent 前的 Decision）之前捕获，会取代调用时刻成为运行起点，因此持久化时长覆盖该等待，`recordTaskOutcome(session, run)` 持久记录宿主测量的无 turn 结果，`recordDecisionTelemetry(session, record)` 为对应 `taskRunId` 持久记录调用方测量的 Decision 路由、usage、阶段和阻塞；`decisionTelemetry(session)` 读取。若记录到达时其 turn 时钟仍存活，它也会加入该时钟的最终快照，因此持久化任务快照的阻塞总计包含它。Agent Loop 记录还可带有 `step` 与结构化 `diagnostics`，逐项列出建议的选项 id、弃权或拒绝原因；原生回答原文与工具内容不会进入该记录。Decision usage 要求 `inputTokens`，但 Provider 未上报的 `outputTokens`、cache、total 和 reasoning 桶保持缺失；无效或不一致的计数在事件进入日志前被拒绝。`usageStatus` 与 `usage` 必须一致：`reported` 必须提供 usage，`missing` 必须省略 usage，矛盾组合会被拒绝而不是被修补。这些记录使用可忽略的 log-only 事件，旧读者跳过时不改变模型历史。`TaskRunClock` 用注入的单调时钟测量总耗时，并将调用方测量的 Decision 阻塞单独保存。

### 组合

```yaml
- name: '@deepseek-ai/dsh-token-meter'
- name: '@deepseek-ai/dsh-compaction-basic'
```

两个插件都有可用默认值。meter 只消费可选的 `llm` 服务，且仅用于解析路由声明的请求图片定价；压缩保持可选。部署会在 LLM（大语言模型）适配器上配置容量与图片定价，并在 `dsh-compaction-basic` 上配置压缩策略。

### 解读数字

占用是参考数字，不是计费记录：harness 中没有任何机制依据它做决定，压缩读取的是 `measure()`。UI 用测量压力除以所选模型独立解析的容量来计算占用。`contextBreakdown` 数字是估算值，其总和不会等于 `projectedTokens`；后者的提供方锚点恰好携带启发式误差——CJK 文本与 JSON schema 在每 token 四字符下严重低估。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释服务背后的设计；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

服务将固定大小的恢复信息与可重建的逐节点价格分开。`tokenMeasurement` 保存一个当前请求头引用、一个步骤边界和一个用量锚点。内部价格缓存保留当前节点、assistant 消息提交前的节点价格，以及两者对应的请求头内容。恢复投影只处理检查点后的事件；价格缓存为空时仍可扫描完整日志。插件激活前的同步读取在本地使用相同的纯计量信息折叠函数。

只有请求头相同、且提供方用量不低于同一次调用的完整路由估算时，才用它作为测量基准；否则估算完整请求头和当前内容。每次测量都重新计算当前内容和旧锚点的价格，包括当前图片价格与文件句柄文本。投影折叠不执行 I/O，也不调用运行时 hook。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `TokenMeter` 服务：回放状态、fold、`measure()` 与 `estimateMessage()` |
| [`src/estimate.ts`](src/estimate.ts) | 固定启发式规则：每 token 四字符加块与角色开销 |
| [`src/measurement-projection.ts`](src/measurement-projection.ts) | 固定大小的宿主恢复信息，不含逐节点缓存 |
| [`src/surface-fold.ts`](src/surface-fold.ts) | 与 `measure()` 共享的位置表面 fold |
| [`src/surface-projection.ts`](src/surface-projection.ts) | O(1) 投影单元的影价协议 |
| [`src/usage-projection.ts`](src/usage-projection.ts) | `tokenUsage` 与 `contextPressure` 投影定义 |
| [`src/model-usage-projection.ts`](src/model-usage-projection.ts) | `modelUsageBySession` 路由归因与覆盖状态 |
| [`src/conversation-usage.ts`](src/conversation-usage.ts) | 根/委派对话聚合与外部覆盖 |
| [`src/task-timing.ts`](src/task-timing.ts) | 持久 turn 计时与进程内 Decision 诊断 |
| [`src/breakdown-projection.ts`](src/breakdown-projection.ts) | `contextBreakdown` 投影定义 |
| [`src/client.ts`](src/client.ts) | 面向投影消费方、可安全用于浏览器的客户端接口 |
| [`src/turn-usage.ts`](src/turn-usage.ts) | 精确逐次尝试与逐 Turn 用量的纯 fold |

### Fold 流程

每次 `measure()` 调用都把 fold 同步到当前持久尾部，然后读取一份连贯快照。fold 跟踪完整请求标头快照、步骤边界、表面追加与替换、成功 assistant 消息及提供方用量。用量锚点的提供方输出从 assistant 消息的精确内嵌流重新组装，与监听器对持久内容的改写相互独立；空的重组内容计价为零。

### 投影语义

`contextBreakdown` 只保留存活的 `system/message` 节点及其启发式价格、一个 surface 运行总量，以及至多一个已武装的影子价 claim；替换减去紧邻的 claim（其 `shadowedSeqs` 同时列出被移除的系统提示词），或减去被改写的那个系统提示词的保留价格（[决策](../../../.agents/notes/implemented/architecture/2026-10-13-context-breakdown-system-prompt-state.zh.md)）。其状态取决于存活系统提示词的数量，而非消息数；状态版本 6 使位置检查点失效。`contextPressure` 是另一个标量影子价消费方：没有相邻 claim 的替换贡献零增量。用量 fold 保留一个最后样本槽，因为合法日志不会在更晚步骤报告用量后再次报告更早步骤的用量。

`./estimate` 导出无服务状态的文字与内容估算函数，供工具结果保留复用。图片的实际请求成本由模型适配器的 `imageRequestPricing` 提供。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从计量服务逐步进入压缩消费方与共享类型。

- [Token 计量子系统](../../../docs/subsystems/token-meter.zh.md)——`ctx.tokenMeter` 背后的测量语义。
- [dsh-llm 服务](../llm/README.zh.md)——其容量元数据由 `resolveModelInfo()` 提供的模型调用服务。
- [压缩能力](../../../docs/subsystems/compaction.zh.md)——读取 `measure()` 的压力敏感消费方。
- [投影 token 用量](../../../.agents/notes/implemented/architecture/2026-07-29-projected-token-usage-and-request-context.zh.md)——`projectedTokens` 背后的设计与被否决的原子配对比较。
- [LLM 流式子系统](../../../docs/subsystems/llm-streaming.zh.md)——本服务计价的消息与块类型。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-compaction-basic` 等消费方；服务本身不添加任何提示词、消息、schema、工具或模型调用。

#### KV Cache 影响

不直接失效；任何请求前缀变更都由点名的消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明计量在哪里停止、由未来工作接续。它们是当前包约束，不是通用 token 计量对比或任务积压。

- **固定启发式规则是近似值**——没有可复用提供方用量的文本按字符数加结构开销计价，而非精确提供方分词器或请求序列化器；只有声明了定价的路由上的图片出现处携带提供方精确的视觉 token。
- **价格缓存为空时可扫描完整日志**——固定大小检查点恢复计量信息，不恢复逐节点价格或旧锚点的消息。请求头内容随价格缓存一起重建；热读取不增加日志访问。测量恢复仍可能读取检查点之前的日志。请求头引用与按日志重建的缓存不符时，会丢弃该缓存，从头执行原有计算。
- **每次测量都克隆当前表面**——连贯不可变快照让读取为 O(surface)，包括低于阈值的压力检查。
- **提供方用量只在规范 envelope 完全相同时可复用**——工具、提供方、模型或调用配置变化会刻意回退到完整启发式估算；系统提示词变更在下一次成功调用之前按带符号的表面增量计量。
- **系统提示词改写不带影子价**——循环替换 system 节点时没有紧邻的计量事件，因此 `contextPressure.projectedTokens` 以零增量折叠该替换，直到下一个用量样本；`contextBreakdown.systemTokens` 与 `measure()` 会立即按新提示词重新计价。
- **持久子 Agent 发现依赖 `sessionQuery`**——服务缺失或其列举失败时，`persistedDiscovery` 为 `unavailable`，已卸载子 Agent 不会计入；外部目录子 Agent 没有本地上报，保持显式未覆盖。
- **telemetry 事件是可忽略的 log-only 记录**——旧读者跳过它们，不影响模型历史。排队接受与取消来自持久的 `agent/inbox/spliced`；宿主若在该 splice 之前已接受任务，可调用 `recordTaskStart` 记录更早时刻，并传入在任何 pre-turn 等待之前捕获的单调时钟起点；turn 尚未确定的提交则以消息 id 登记。
- **构成检查点保留当前 surface**——精确的 system/message 分类需要位置条目；检查点大小和 surface 事件折叠成本为 O(当前保留 surface)。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是不具权威性的工作上下文：维护者备注与开放问题。已交付的行为与既定理由以上文、包代码和相关 Agent Note 为准。

- 固定每 token 四字符启发式规则会低估 CJK 文本与 JSON schema；复用用量时提供方锚点恰好携带该误差，请把构成行呈现为近似构成，绝不呈现为总量。
- 按提供方的精确分词器尚未决定；保持单一确定性启发式规则，正是让每个消费方的测量一致且回放稳定的原因。

</details>

用量 fold 在每次尝试内替换样本，总量不必单调。构成和测量共享位置替换规划器与固定估算器，因此启发式 surface 总量按构造一致。路由定价总量有意与之不同。
