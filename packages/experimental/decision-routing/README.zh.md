---
description: "实验性 Decision 路由：在首个 headless 请求前及后续每个 Agent Loop 步骤调用阿里云 decision-model-preview，应用已验证的档位、同 Provider 换模或私有串行执行声明的工作段。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-decision-routing

[English](README.md) | 中文

## 概述

这个实验性插件在新建 headless 任务、创建 Agent 之前，向阿里云百炼 `decision-model-preview` 发起一次原生 System One 请求；此后在每个经过工具工作的 Agent Loop 步骤上再发起一次。任务起点可以保持当前思考档位、调整档位，或切换到配置白名单中的一个执行模型。loop 中，当前模型的思考档位可以生效，并且仅在对同 Provider 候选完成全部切换检查后，才允许把建议应用到执行 route；此外还可以把父 Agent 声明的下一段工作意图交给白名单候选，在私有的一次性执行中完成。loop 阶段启用时，父 Agent 提示词还会要求在开始一组相关工具调用前声明一行简短的工作意图，loop Decision 会判断该意图是否足够清晰。路由默认关闭，`shadow` 只记录建议，`apply` 只在原生回答能映射到已声明能力时改变请求。

## 目录

- [使用本包](#use-this-package)
- [执行标签](#execution-labels)
- [上下文构造与回放](#context-construction-and-replay)
- [需求澄清](#requirements-clarification)
- [工作意图声明](#work-intent-declaration)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在同一个 Loader 上下文中挂载该函数插件，并提供 `llm` 服务；headless 场景还需使用随附的 `headless` profile。插件创建 `ctx.decisionRouting`；headless runner 通过 `ctx.get()` 读取该服务，未安装插件时行为不变。

```yaml
- name: '@deepseek-ai/dsh-decision-routing'
  config:
    enabled: true
    mode: shadow
    stages:
      taskStart: true
      agentLoop: true
    decision:
      provider: alibaba
      model: decision-model-preview
      endpoint: https://<workspace>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone
      apiKeyEnv: DASHSCOPE_API_KEY
      timeoutMs: 800
    candidates:
      - id: candidate_1
        provider: deepseek-official
        model: deepseek-v4-pro
        effort: high
    effortSelection: shadow
    modelSwitch: shadow
    modelSwitchLimits:
      maxPerTask: 1
      cooldownSteps: 0
      reserveTokens: 2048
      oneStep: false
      escalateOnFailure: true
    evidence: true
    requireToolBatch: true
    delegation:
      mode: apply
      provider: spawn
      maxPerTask: 1
      offerAfterToolBatches: 1
      timeoutMs: 300000
      acceptanceTimeoutMs: 120000
      maxRequests: 24
      maxTokens: 600000
      maxRequestsPerTask: 60
      maxTokensPerTask: 1200000
      wrapUp:
        reserveRequests: 1
        reserveTokens: 60000
        reserveMs: 60000
      handoff:
        maxChars: 16000
        perToolChars: 1500
        maxTools: 12
        perAnswerChars: 2000
      candidates:
        - id: small
          provider: deepseek-official
          model: deepseek-v4-flash
          effort: high
    maxStateBytes: 4096
    maxToolSummaryBytes: 512
```

<a id="execution-labels"></a>
### 执行标签

宿主执行路由询问 Decision 应由哪个执行者完成父 Agent 的下一段工作。默认在父 Agent 的下一次模型请求之前提问（`trigger: pre_generation`），此时这段工作尚未生成；旧版的 `trigger: tool_batch` 则在已经生成的工具批次派发之前提问。它取代上面那些带身份的判断，因此两者不能同时启用：

```yaml
execution:
  mode: apply            # off (default) | shadow | apply
  trigger: pre_generation # pre_generation (default) | tool_batch
  maxDecisionsPerTask: 2 # required whenever the mode is not off
  cooldownSteps: 0
  labels:                # natural-language criteria for the two labels
    strong: Suited to complex reasoning, cross-module design, and uncertain work; the higher-cost executor.
    cheap: The lower-cost executor; suited to work with a clear goal, sufficient context, and a bounded scope.
  auditPath: .artifacts/decision-routing/execution.jsonl
```

外层策略必须同时设置 `enabled: true`、非 `off` 的全局 `mode`、`stages.taskStart: false`、`stages.agentLoop: false`、`effortSelection: off`、`modelSwitch: off`、恰好一个 `delegation` 候选，以及 `maxStateBytes` 和 `maxToolSummaryBytes`。冲突在加载时直接失败，而不是静默跳过某个已配置的阶段；同时不再挂载父 Agent 的 `request_delegation` 工具，因此同一段工作不会被路由两次。

宿主只挂载一个触发监听器。使用 `pre_generation` 时，宿主在 `agent/pre-step` 监听器中提问：上一批工具已经结算，而该步骤的工具、提示词与请求都还没有确定，此时父 Agent 为该步骤将要生成的内容尚不存在，因此 `cheap` 回答会在当前任务状态上运行执行者，然后把一条结算作为该步骤自己的消息交回。使用 `tool_batch` 时，宿主在 `tools/pre-execute` 监听器中提问：此时父 Agent 的 `tool/call` 已落盘，被判断批次中的任何工具体都尚未派发。两个边界绝不会对同一步骤同时提问。

宿主从不判断“这项工作是否值得委派”。state 只携带 Decision 自行判断所需的事实：决策边界上正在执行的执行者标签、最近一次已完成父响应的推理文本，以及最近一个已结算工具批次的元信息，外加确实仍在等待执行的调用。在生成边界上，等待列表为空。推理为空、工具未声明路径、未知工具、只读调用都是输入事实，不是触发规则。

- `strong` 保留该步骤：父 Agent 按原样生成并执行自己的工作。
- `cheap` 挂起父 Agent，在共享工作区运行配置的执行者。在生成边界，启用的出包请求替代被抑制的父模型生成；执行者结算成为恢复后步骤的新输入。在工具边界，整批调用都不派发，结算回答每个调用。
- 在 `pre_generation`，`execution.package` 默认是 `{ enabled: true, timeoutMs: 30000, goalChars: 200, maxFiles: 8 }`。父模型写出短期目的与入口路径，宿主补齐固定执行说明；出包失败使用下述逐字不变的旧交接。设置 `enabled: false` 恢复旧提示词和继承工具。工具触发的委派保持原样。
- 执行者的限额已经包含它的最终报告。达到工作额度时，会在当前工具批次结算之后结束工作阶段，隐藏所有工具，并依据子 Agent 自己的历史只向它索取一次有界报告。见[预算收尾](#budget-wrap-up)。
- 只有客观执行约束会抑制判断：路由未启用或缺失、当前是委派子 Session、配置的每任务判断预算、配置的冷却、在已经判断过的边界上重复投递、已耗尽的工作段预算，以及在报告预留之外已无法再承担一次工作请求的任务 run 账本。预算耗尽属于资源限制，不是 `strong` 回答：宿主单独记录它，不再提出一个它无法落实答案的问题。后续步骤中的相同证据属于新的边界，会重新判断。
- 任何失败、超时、格式错误的回答、未知标签或无法启动的 cheap 执行，都让父 Agent 继续自己的工作；审计记录会把这类故障与有效的 `strong` 回答区分开。无法落实的 `cheap` 回答会在记录中保留其标签，不会被改写成 `strong`。

Decision 永远看不到 provider、model、effort 或凭据。它的 state 恰好包含 `current_executor`（`strong` 或 `cheap`）、`recent_reasoning`（最近一次已完成父响应自身的推理文本；该响应没有则用 `null`；超限时保留首尾、用一条标明展示了多少字符的标记做确定性截断），以及 `tools.recent` / `tools.pending`。每个工具条目只包含工具名、声明的目标路径（单路径用 `path`，多路径用 `paths`，没有则省略）、工具自己声明的结构化子命令，以及状态（`completed`、`failed` 或 `pending`）。参数、补丁、文件正文、shell 脚本、命令文本、callId、摘要、工具结果、任务包、目标、范围、验收入口、预算和宿主判断都不会序列化。固定问题与动态 state 分开，询问应由哪个执行者在保持质量的前提下以更低总成本完成下一段工作；它不偏向任一标签，也声明没有任何测量。推理或路径中出现的已知 provider、model、候选标识替换为 `[executor]`；标签到真实执行者的映射只存在于宿主审计中。两类独立记录通过同一个 `decisionId` 关联：原生审计保存匿名请求、原生回答与映射后的标签；执行审计保存边界、state 摘要、动作、故障、真实父与执行者身份、子 Session、结算类型与停止原因、交付回答的大小与来源、已结算的工具事实、验收结果、交接统计，以及工作与报告用量的拆分。

<a id="execution-context-handoff"></a>
### 执行上下文交接

在启用出包的生成前 cheap 边界，宿主按 `agent.model.current()` 发起一次请求，保留常规步骤已组装的系统消息、工具、工具历史与待接纳输入，只在末尾追加固定出包问题。推理档位取模型声明的最低档（或 `off`），temperature 为 0，`maxTokens: 512` 包含思考 token。请求不写入父 Session 消息或事件，也不执行返回的工具调用。只读 pre-step 预览使尚未首次接纳的当前题面也包含在输入中。成功 JSON 提供非空目的（按码点截断）与最多八个已存在的仓库相对入口路径。允许 reasoning 块；JSON 无效、只有 reasoning、流错误、超时、LLM 或请求预览不可用时回退到旧交接。`delegation/start.package` 记录来源、原因、目的长度、入口和请求耗时；`execution/cheap.packageSource` 区分实验路径。

自动执行者使用 `delegation.childTools.allow`，默认仅有 `read`、`grep`、`glob`、`edit`、`write`、`pwsh`；启用的出包请求失败后也应用此限制。子模型可以读其他文件，但收到的说明要求只改入口文件、扩大范围前停止、单次替换不超过 20 行、避免联网与后台命令，并报告改动文件。这些文字约束不隔离 shell 权限。显式 `request_delegation` 与 `tool_batch` 继续继承工具。固定文本见 [`task-package.ts`](src/task-package.ts) 和 [`delegation.ts`](src/delegation.ts) 中的 `buildTaskPackageBrief`。

下方配置为成功生成的 `pre_generation` 任务包启用工具证据选择。

```yaml
execution:
  package:
    contextSelection:
      enabled: true
      maxCandidates: 8
      minProbability: 0.7
delegation:
  childTools:
    allow: [read, grep, glob, edit, write]
```

宿主最多保留 `maxCandidates` 条父 Agent 本轮成功读取、搜索或测试的去重摘录。任务摘录、子任务目标、入口路径和候选片段通过一次相关性判断发送，受 `maxStateBytes` 和已配置的 Decision 超时约束。请求可以包含代码片段和测试输出。宿主给子 Agent 保留原始任务，并按相关性从高到低加入符合阈值的证据，整体受 `delegation.handoff.maxChars` 与 `maxTools` 限制。回答不可用时交接只携带原始任务。原始任务超出上限时使用短任务包。`delegation/start.contextSelection` 记录候选数、实际传递的结果序号和路径、交接大小以及回退原因。

<a id="context-construction-and-replay"></a>
#### 上下文构造与回放

在生成前执行的 apply 路由上启用 `execution.package.contextPipeline`，可以配置如何分块、排序和渲染父 Agent 的观察结果。父 Agent 返回目标、入口路径、指令和交付要求，交接始终带上这份任务包和已接受的用户文本。`contextPipeline` 和 `contextSelection` 选用其一。

`tool_call` 将一次已结算的读取、搜索或测试结果作为一块，包括完成但失败的测试。`message` 默认也收录父 Agent 的可见消息，可以用 `chunker.includeAssistant` 单独控制。`code_block` 拆分能识别的读取正文和 Markdown 围栏，并保留周围的文本。`fixed_tokens` 需要 `chunker.tokensPerUnit` 和两份本地 Hugging Face 文件 `tokenizer.path`、`tokenizer.configPath`。无法在窗口内无损拆分的来源会记录为省略。

`selector.strategy` 支持 `jev`、`recent` 和 `none`。前两种策略共用候选数量和 Decision 状态预算。Jev 按含 `{unitId}` 的 `selector.question` 对每块给出一个 yes 概率。宿主按排名在 `builder.maxEvidenceTokens` 和 `builder.maxUnits` 限制内装入整块，再按父会话顺序拼接。预算计入渲染后的来源标签和分隔符。有本地 tokenizer 时使用其计数，否则用 DSH 的文本消息估算。Decision 请求失败时使用基础任务包。

将 `experiment.directory` 设在工作区之外，即可保存每次派发。`dispatch.json` 保存冻结的任务、轨迹、执行配置和工作区摘要，`workspace/` 保存工作区副本。`selection.json` 记录候选、评分请求及回答和装包决定。`handoff.txt` 保存传给子会话的提示词，`delivery.json` 保存子会话实收消息、工具调用和模型用量。工作区副本保留文件内容和内部相对链接，排除 Git 管理数据，并受大小限制。回放启动子 Agent 前会核对恢复后的工作区摘要。

<a id="aixdecision-handover-pilot"></a>
#### aiXdecision 联测

在已启用的执行路由配置中设置下列 Decision 字段。`AIXDECISION_ENDPOINT` 是以 `/v1/decisions` 结尾的完整网关地址。

```yaml
decision:
  provider: aixdecision
  protocol: aixdecision
  model: aiXdecision-261115
  endpoint: !!js process.env.AIXDECISION_ENDPOINT
  apiKeyEnv: AIXDECISION_API_KEY
  timeoutMs: 10000
```

网关的 `input` 接收 JSON 文本，`questions` 接收带名称的 Choice 数组。选材时，宿主提交 yes/no 两个选项，用返回的 yes 概率与 `minProbability` 比较。

构建 Headless 测试依赖后，在环境中设置 `AIXDECISION_ENDPOINT` 和 `AIXDECISION_API_KEY`。联测默认使用 `aiXdecision-261115`，可用 `AIXDECISION_MODEL` 选择另一部署。

```bash
pnpm run test:e2e packages/experimental/decision-routing/tests/aixdecision-context.e2e.ts --retry 0 --reporter verbose --silent=false --disableConsoleIntercept
```

联测用同一对合成证据和单条交接额度对照「保留最新结果」与「aiXdecision 选材」。它核对子 Agent 实际收到的输入，报告入选路径、增加的字符数，以及真实选材调用的输入 token 和耗时。父子模型回应和执行者选择由脚本固定。做真实任务实验时，固定任务、初始工作区、模型和交接预算，再比较可独立验证的任务结果、重复读取和整轮成本。

##### 运行一个 Headless Agent 任务

在已构建的源码仓库中设置 `DEEPSEEK_API_KEY`、`QWEN_TOKEN_PLAN_CN_API_KEY`、`AIXDECISION_ENDPOINT` 和 `AIXDECISION_API_KEY`，然后在仓库根目录运行示例。

```bash
bash packages/experimental/decision-routing/examples/aixdecision-headless/run.sh
```

示例用 DeepSeek 主 Agent 和 Qwen 子 Agent 只读查找函数调用。脚本核对最终调用位置及子会话实收消息，并打印 `.artifacts/decision-routing-eval` 下的派发快照和运行目录。DeepSeek 直接完成时，检查会报告本次没有委派。

做基线对照时，将打印的 `dispatch.json` 传给同一脚本。回放在第一次生成前用记录的任务包和新的工作区副本派发子 Agent，父 Agent 收到结果后继续。

```bash
DSH_CONTEXT_SELECTOR=recent bash packages/experimental/decision-routing/examples/aixdecision-headless/run.sh replay /path/to/dispatch.json
```

提交自己的任务时，从目标工作区运行已构建的 `apps/cli/lib/bin.js`，指定 `--profile headless`，并用 `--patch` 传入[示例配置](examples/aixdecision-headless/cordis.patch.yml)的绝对路径。

关闭出包、出包失败和显式工具委派使用的旧交接携带：

- 原始任务与宿主约束、父 Agent 最近一次已完成的推理，以及它最新的助手文本；
- 父 Agent 在本次任务 run 中已结算的工具结果，从新到旧排列，并带上该调用的工具名、仓库相对路径，以及声明的行范围或有界命令；
- 更早的 cheap 工作段交付的回答，包含每个工作段的结算类型、停止类别与改动文件；
- 工作区中已经改动的路径。

选取是确定性的，并受 `handoff.maxChars` 约束：完全相同的 (tool, target, text) 结果只保留最新一次出现，同一个目标最多贡献两次读取，最多携带 `maxTools` 条结果，任何超过 `perToolChars` 的正文都会在首尾截短，并用一条标明原始大小与展示大小的标记说明，头部还会说明省略了多少条结果。更早的回答受 `perAnswerChars` 约束，只携带最新两条。每个条目都保留工具名与目标，因此某个值绝不会被呈现为父 Agent 自己的消息，也不会被呈现为宿主推断出的结论。完整文本及其统计写入工作段产物中的 `context.md` 与 `context.json`，结算则报告交付的大小、条目数量，以及是否有内容被截断。

因此，一个只读的早期工作段会把交付的回答贡献给下一个工作段，父 Agent 自己的读取、搜索与命令输出以内容形式携带，而不是作为一串文件名。交接不会从其它 provider 的 replay state、签名或原生响应结构中复制任何内容：它是用 Session 自身记录构造的纯文本。

<a id="requirements-clarification"></a>
### 需求澄清

在 apply 模式下启用 `clarification.enabled`，主 Agent 就可以调用 `resolve_requirement_option`。它提交一个问题、两到四个不同选项和已有观察。DSH 把这些内容连同已接受的用户任务发送给 Decision 端点。Jev 可以选中已有选项，或者交回用户决定。DSH 只接受概率唯一最高且达到 `clarification.minProbability` 的选项，默认阈值是 `0.85`。依据不足、Jev 弃权或请求失败时返回 `ask_user`，主 Agent 可以继续使用 `ask_user_question`。权限与计划审批走原有的人工确认入口。

[Headless 需求澄清配置](examples/aixdecision-clarification/cordis.patch.yml)使用 DeepSeek 和 aiXdecision。在已构建的仓库中设置 `DEEPSEEK_API_KEY`、`AIXDECISION_API_KEY` 和 `AIXDECISION_ENDPOINT`。配置会在所选 DSH home 下的 `clarification.jsonl` 保存决策请求和回答。

```bash
node apps/cli/lib/bin.js --profile headless --patch packages/experimental/decision-routing/examples/aixdecision-clarification/cordis.patch.yml \
  '这次只做方案选择。CI 会用 jq 读取报告。请调用 resolve_requirement_option 在 JSON 和 Markdown 中选择，最后用纯文本输出选项名称这个单词。'
```

<a id="budget-wrap-up"></a>
### 预算收尾

配置的限制是被拆分的，绝不会被延长。`wrapUp.reserveRequests`（默认 1）属于 `maxRequests` 与 `maxRequestsPerTask`；`reserveTokens` 与 `reserveMs` 属于 token 与墙钟限制。因此一个工作段最多有 `maxRequests - reserveRequests` 次工作请求；如果任务 run 的剩余预算无法在预留之外承担一次工作请求，宿主会拒绝启动该工作段。

达到工作额度时——在当前步骤的工具批次结算之后，绝不会在调用进行中——宿主结束工作阶段，隐藏子 Agent 当前可见的所有工具，并向子 Agent 的下一步注入一次报告请求。该请求说明真正剩余的请求数、token 与秒数，只要求已核实的事实（路径、符号、行位置）、所做的改动、运行过的检查及其结果、仍未完成的事项，以及建议的下一步，并说明工具已经移除。报告就是本次 activation 的最终回答；已完成的报告以 `answerSource: 'wrap-up'` 交付，而没有回答该请求就停止的执行则以 `answerSource: 'last-message'` 保留此前的文本。

用户取消、轮次中止或宿主硬截止时间绝不会为了取得报告而延长：宿主会停止子 Agent，并结算它已有的事实。若没有收到最终回答，结算会把最后一段助手文本标记为没有最终结论的最后可见文本，空回答也不再声称调查已经交付。工作、报告与总用量分别记录；进行中的响应仍可能超出 token 限制，记录会说明超出量，而不会把限制呈现为硬性保证。

`delegation.continuation: shared_workspace` 选择另一种结算方式；`legacy`（默认）保留上面的预留报告。该模式不预留报告请求、不隐藏工具、不要求验收命令、不分类结果、不回滚文件：执行者在请求、token 或墙钟上限（或自行结束）时停止，宿主释放并确认其静止，父 Agent 收到改动路径、实测差异与导出补丁、有界工具事实、留下的回答及停止详情。仅旧回退提示词携带父对话，受 `handoff.maxConversation` 与 `handoff.perConversationChars` 约束。该模式要求生成前触发，拒绝配置 `wrapUp`。

<a id="work-intent-declaration"></a>
### 工作意图声明

当 `stages.agentLoop` 启用时，插件注册一个仅面向父 Agent 的系统提示词 section。它要求父 Agent 在开始一组相关工具调用前，用一行面向用户的文字声明：

```text
Work intent: goal <specific problem>; scope <code areas, or "unknown">; expected result <analysis, patch, or verification>; acceptance <check or test, or "unknown">.
```

该规则只描述下一段工作，而不是整个任务。新证据或工作阶段变化使旧意图失效时，父 Agent 更新意图；暂时不知道的字段写 `"unknown"`，不要臆造。这段内容是任务意图，不是隐藏推理；没有对应证据时不得声称完成、测试通过或已定位原因。子 Agent Session（`origin: 'subagent'`）不会收到该 section，委派子 Agent 的提示词保持仅子 Agent 专用。

这是软约束。宿主既不验证声明是否真实，也不阻止偏离意图的工具调用。Decision 只会在下一个 Agent Loop 步骤、也就是被声明的工具批次已经执行之后读取该意图，因此它能影响后续决策，但无法拦截或改变已执行的调用。

### 委派规则

- 委派判断只针对 `progress.lastAssistantClaim` 中声明的下一段工作意图，而不是整个任务，因此必须启用 `evidence: true`。Decision 会看到工作意图和候选模型；宿主还要求意图中有明确的验收命令，才会提供委派选项。
- `mode` 控制是否执行：`shadow` 只记录建议；`apply` 运行选定的候选。`maxPerTask` 限制每个任务 run 的执行次数，省略即不设上限；`offerAfterToolBatches` 设置最少已完成工具批次数，`timeoutMs` 限制小模型执行时长，`maxRequests` / `maxTokens` 限制一个工作段，`maxRequestsPerTask` / `maxTokensPerTask` 限制一个任务 run 的所有工作段，`wrapUp` 在这些限制内为最终报告预留额度，`handoff` 限制传给子 Agent 的执行上下文，`acceptanceTimeoutMs` 限制宿主验收时长。每一次 provider 请求都计入请求上限，包括失败或中止的 attempt，其已报告的用量从该次结算的流中读取。
- 父 Agent 的请求会挂起，直到候选执行完成、宿主计算改动文件集并运行验收命令。小模型直接在父工作区工作，只收到意图、仓库路径、此前已改动路径和验收命令；它看不到父历史。
- Agent Loop 委派只在验收通过后保留改动。执行失败、出错、取消、超时或验收失败时，只回滚本次工作段修改的文件，并向父 Agent 追加唯一一条 developer message，包含文件清单、验收输出和接管说明。显式 `request_delegation` 工具与宿主执行触发把工作区实际留下了什么分项结算：执行者的停止原因（`completed`、`budget`、`timeout`、`cancelled` 或 `error`，加上具体原因）、文件变化、交付的回答及其来源、已结算的工具调用及其目标、工作与报告用量的拆分，以及验收结果。`verified` 保留通过验收的范围内改动；`partial_unverified` 保留提前停止或检查未通过的范围内改动，让父 Agent 读取实际 diff 后决定保留、修复或撤销；`read_only_completed` 报告产生了真实结论的执行——包括预算削减后预留的收尾报告——并交付该结论；`no_change` 报告没有留下文件改动也没有产生最终结论的执行；`unsafe_or_unknown`（越界文件或未结算的工具调用）先归档再回滚。仅仅没有文件改动绝不意味着“没有进展”，自我报告也绝不算作验证。请求与 token 预算在响应后停止子执行者，一条结算记录带上停止原因、交付的回答及其来源、工具证据、文件、检查结果、交接统计、失败类型和产物路径。父 Agent 随后从这次交付恢复；产物树是审计附件，不是必读内容，关于改动文件的消息会提醒它此前读取的内容已陈旧。
- 子 Agent 是由宿主持有的私有一次性执行。`list_agents` 不会显示它；`send_message` 和祖先中断操作会拒绝其 Session id。父 Agent 不会收到启动通知、句柄或子 Agent 身份，只会在请求恢复时看到唯一的完成消息。
- 子 Session 标记为 `origin: 'subagent'`，插件不会在其中继续路由，因此委派深度为一层且不会递归。委派对当前步骤优先于原地换模，父 Agent 保持自己的模型。
- `auditPath` 可写入 Decision id、执行 run id、候选、耗时、改动路径和验收结果，不暴露子 Agent 句柄。原生 `decision.auditPath` 记录会在原始 `intent` 回答旁写入 `mapped.intent`。

### 配置规则

- `enabled` 默认为 `false`，是总开关。`mode` 默认为 `shadow`；即使其它字段存在，`off` 也不发起任何原生调用。
- `stages.taskStart` 默认为 `true`。`stages.agentLoop` 默认为 `false`；启用后插件注册 `agent/resolve-step-model` 监听器，每个拟进入的步骤都可以咨询原生服务。
- 启用路由时 `decision` 必填。它声明遥测中的服务身份、原生模型 ID、完整的 System One 端点、保存 bearer 凭据的环境变量名，以及客户端总截止时间。不存在凭空猜测的默认截止时间。
- 启用路由时 `maxStateBytes` 必填，限制完整的原生 `state` 值。任务文本会被截断以适配预算；其它 state 事实必须按声明大小放入。
- 启用 `stages.agentLoop` 时 `maxToolSummaryBytes` 必填，且必须小于 `maxStateBytes`。它限制 loop `state` 中携带的近期工具结果摘要；较新的结果优先保留。
- `candidates` 是完整白名单。只有 provider route 已注册、该 provider 对外提供的模型目录包含精确的 `provider`/`model`、声明的输入模态接受 `text`、且配置的 `effort`（若存在）确实由目标模型声明时，候选才会被提交。精确 route 元数据本身不构成存在性证据：适配器可能为未知 ID 返回通用元数据。白名单之外或未通过检查的候选永远不会出现在请求中。
- `delegation.continuation` 选择结算方式：`legacy`（默认）预留最终报告并对结果分类；`shared_workspace` 不做预留，把现场作为已记录事实交回。新模式要求生成前触发，并在加载时拒绝配置 `wrapUp`。
- `effortSelection` 与 `modelSwitch` 默认为 `shadow`，分别控制各自的判断。`off` 会省略对应原生问题。两个功能要改变选择，全局 `mode` 也必须是 `apply`。
- `modelSwitchLimits` 限制 loop 中的自动换模。`maxPerTask`（默认 1）是一个任务 run 的换模配额，配额为零时第一次切换也会被阻止；切换只有在其步骤真正开启后才计数，因此被拒绝、清空或取消的步骤既不消耗配额也不触发冷却。`cooldownSteps`（默认 0）是已计数切换之后必须经过的已完成步骤数。`reserveTokens`（默认 2048）是检查目标窗口时叠加到目标 route 估算值上的系统提示词与输出预算。 `oneStep`（默认 false）让候选模型只作用于一个步骤：下一步以 Session 的第一个非候选基线做判断与上报；若该步骤本来就运行在候选模型上，再次选择同一候选只延续同一 episode，不重复消耗配额。`escalateOnFailure`（默认 true，仅在 `oneStep` 下生效）会在候选步骤的工具批次出现失败调用或失败测试时，由宿主直接回到该基线且不发起原生调用，记为 `abstained`/`auto_escalated`。
- 配置 `routeFitThreshold` 时会附加 companion Noul 问题，并把低于阈值的概率视为弃权。省略该字段就省略该问题；阈值仍是一个显式策略决定，而不是接口事实。
- `evidence` 默认为 `false`。为 `true` 时，loop `state` 额外携带最近助手文本作为 `progress.lastAssistantClaim`，供意图判断和委派判断使用；没有文本时明确传 `unknown`。工具结果只通过有界的 `recentToolResults` 传入，包含工具名、成功状态，以及可用的错误码、命令类别、路径和测试计数。state 不复制 todo、错误计数、预算或宿主执行约束。任务文本与固定事实共享 `maxStateBytes`；固定事实超预算时保留基线。
- `requireToolBatch` 默认为 `false`。为 `true` 时，尚无已结算工具批次的步骤不发起原生调用而保持基线，使第一次路由请求建立在已观察到的工具证据之上。
- 凭据在调用时从 `process.env[decision.apiKeyEnv]` 读取，绝不写日志，也绝不写入 Session。完整端点已经包含工作空间与地域，因此不会另行猜测 WorkspaceId 字段。

### 原生请求与回答映射

System One 请求提交 `model`、`state` 和按名称索引的 `questions`。[aiXdecision 路由](#aixdecision-handover-pilot)按文本 Decisions 协议编码同一组判断。`effort` 的候选是基线模型声明的 `ReasoningEffortId` 加 `keep_current`。`route` 的候选是 `current` 加每个已提交候选 ID。可选的 `route_fit` 是二元判断。启用 evidence state 时，`intent` 记录对 `progress.lastAssistantClaim` 的 `clear` 或 `unclear` 分类。回答缺失或格式错误只会让对应判断不可用。

| 原生结果 | 生效结果 |
|---|---|
| `effort` 选中已声明档位 | 在两个模式都是 `apply` 时，为未改变的 route 设置该档位 |
| `effort` 选中 `keep_current`，或 catalog 没有档位选项 | 弃权；保持基线档位 |
| `route` 选中已提交候选 ID | 在两个模式都是 `apply` 时，使用该候选配置的档位或目标适配器默认值 |
| `route` 选中 `current` | 弃权；保持基线 route |
| `route_fit` Noul 低于配置阈值 | 弃权；保持基线 route |
| `intent` 选中 `clear` 或 `unclear` | 作为 `intent` 记录在 outcome 与 Decision 审计中；绝不改变选择、启动工作或授权工具 |
| `intent` 回答缺失、格式错误或不属于两个选项 | outcome 的 `intent` 不可用；不改变路由。当其它判断没有提供拒绝码时，记录使用 `intent_unavailable`。 |
| `handoff` 选中 `continue` | 弃权；父 Agent 继续自己声明的工作段 |
| `handoff` 选中已提交的 `delegate:<candidate>` 选项 | 当两个模式都是 `apply` 且子 Agent 运行时可用时，挂起父 Agent 并在共享工作区执行该工作段 |
| `handoff` 指向宿主已不再提供的选项 | 不可用；记录原因，父 Agent 继续自己的工作 |
| `execution` 选中 `strong` | 工作留给父 Agent：它按正常语义生成并执行下一步，或在工具边界上执行待执行批次 |
| `execution` 选中 `cheap` | 挂起父 Agent，在当前任务状态上运行配置的执行者；在生成边界上该步骤不发送父请求，一条宿主结算成为该步骤唯一的新增输入 |
| `execution` 选中宿主未提交的标签，或回答缺失、格式错误 | 故障回退；父 Agent 保留自己的工作。记录会与有效的 `strong` 回答区分开 |
| 缺少回答、类型错误、未提交的选项、未知候选 | 该判断不可用且不会被应用 |
| HTTP 错误、超时、缺少凭据、固定 state 过大 | 不可用；保持基线 |
| 外部取消 | 拒绝任务起点流程；不创建 Agent，也不发首个主模型请求 |

换模会丢弃针对旧 route 的 effort 回答。目标使用自己配置的档位或适配器默认值；基线档位绝不跨 route 携带。

`execution` 判断只问一个问题，criteria 恰好是 `strong` 与 `cheap`。原生 choice 是唯一被接受的回答：宿主不读取概率、不设阈值，也不用概率覆盖回答。问题要求在给定证据下选择预计能以更低总成本保持质量的执行者，列出需要权衡的复杂度、上下文、交接、验证与重做成本，说明 `null` 或标记为未知的字段是宿主无法观察到的事实，并明确两个执行者都没有被测量。

在 Agent Loop 中，回答映射规则相同，但有两处差别：档位只应用到该步骤当前的 provider 与 model，并且只有全局 `mode` 与 `effortSelection` 都是 `apply`、且所选档位由该模型声明时才应用。`route` 回答只有在全局 `mode` 与 `modelSwitch` 都是 `apply`、建议命中已提交的同 Provider 候选、且通过下述全部切换检查时才应用。被阻止或跨 Provider 的建议仍作为诊断建议或不可用原因留在遥测记录中。loop 记录还会带上 `step` 与结构化的 `diagnostics`：每个已启用的判断各贡献一个建议选项 id、一次弃权或一个拒绝原因（例如 `unknown_candidate`）。被阻止的 route 会在 route 诊断上记录原因（`cross_provider_shadow`、`modality_unknown`、`modality_incompatible`、`input_modality_incompatible`、`context_unknown`、`context_insufficient`、`tools_incompatible`、`tools_incomplete`、`switch_quota_exhausted`、`switch_cooldown`、`timeout` 或 `target_prepare_failed`）。这样已应用的档位与同时出现的换模建议可以分别查询，而无需持久化原生回答原文。

### Agent Loop 接入

插件注册一个 `agent/resolve-step-model` waterfall 监听器。Agent Loop 在领取步骤输入之后、解析工具、组装提示词、准备调用或记录 `request/header` 之前调用它；返回的 selection 会用于上述全部环节。监听器每个拟进入步骤只咨询原生服务一次：同一步骤内部的重试复用已解析的 selection，不会再次调用。

loop Decision 在上一批工具结果结算之后、父 Agent 的下一次模型请求之前运行。启用 evidence state 时，它会读取 `progress.lastAssistantClaim`，因此意图判断看到的是助手在该批工具执行前声明的文字，并能影响下一次决策。此试验绝不拦截、回退或改变已执行的工具批次，也不证明父 Agent 确实按声明的意图执行。

已记录的手动选择（`agent.model.selectionSource() === 'manual'`）会关闭该步骤的 loop 查询：步骤保留用户锁定的 route 与档位，插件不发起原生调用也不记录。用户选择其他值或显式把锁定交还 automatic 都是用户操作，插件绝不写入。

委派子 Session 不会被路由：`session.header.origin === 'subagent'` 使其保持基线，也不发起原生调用，因此该策略不会递归。父 Agent 的委派判断、候选模型、耗时、改动路径与验收结果写入可选的 JSONL 审计，以及父 Agent Decision 诊断中 `check: 'handoff'` 之下。宿主执行与验收结束后，父 Agent 只会看到一条 developer message。

已应用的换模会把目标 selection 交回 loop，因此该步骤的工具解析、提示词组装、压缩目标检查、`prepareCall` 与 `request/header` 都来自目标。应用前，插件针对目标以及本步骤即将发送的请求逐项检查：建议命中已提交的同 Provider 候选、该任务 run 的配额与冷却尚未用尽、目标 `prepareCall` 成功且其绑定的代际声明了 `text`，并且当本步已领取输入或将要发送的历史携带未被卸载的图片时还须声明 `image`（已卸载图片在各 route 上都以占位文本发送，因此不构成约束）；目标声明了上下文窗口，且按目标 route 估算的实测历史、目标工具声明、已领取输入与 `reserveTokens` 之和仍在窗口内；目标工具集合覆盖当前 route 为本步骤激活的每个工具。能解析目标工具集合本身不等于能力证明；无法验证的条件会保留当前 route 并记录原因。整个预检共享该步骤 Decision 的总 deadline 与取消：超出 deadline 的等待记录 `timeout` 并按当前有效配置继续；调用方取消保留原始原因且该步骤不发送请求；两者之后才到达的结果会被释放，不会改写路由。所有预检结束后，插件会重新确认 Session 身份与手动选择修订：等待期间发生的改选优先，过期建议既不应用也不计入配额，而已上报的用量仍保留在记录中。换模使用目标配置的档位或适配器默认值，绝不继承原 route 的档位回答。插件预检中的 `prepareCall` 只是能力检查，并不证明实际请求可以准备：插件会让同一个 Decision deadline 在 hook 返回后继续存活，loop 通过 `agent/step-model-admission` 用它解析最终的 `agent/request` 配置并绑定已采纳的目标，仍在工具、提示词、`agent/pre-step`、`step/start`、输入提交或任何请求之前。admission 结束（准备完成、改选、取消、超时、失败或失效）时 loop 释放该 deadline；插件也会在 `step/start`、`turn/end` 与 Agent dispose 时清理它。admission 准备结束后，插件会重新读取 Session 身份与手动选择修订：手动改选会丢弃已准备的调用，按新 selection 重新生成 `agent/request`，并在同一预算下准备。若预算在 admission 期间到期，则回到当前有效的基线 route，并在 turn signal 下重新生成其配置，已过期的路由预算不会阻塞该步骤。若 admission 准备失败，loop 会向插件请求安全回退；插件只撤销自己应用的换模，回到基线 route，并把独立的档位回答保留在该 route 上，将 route 记为 `abstained` 且原因为 `target_prepare_failed`，不消耗换模配额；该步骤随后使用基线的工具、提示词与 `request/header` 继续。回退只能消费一次，目标准备期间发生的改选优先，dispatch 之后的失败绝不会在另一 route 上重试。跨 Provider 建议仍只做诊断。Decision 阻塞时长在 admission 结束时结算（准备完成、超时、失败回退基线或取消），而不是 hook 返回时，因此包含全部目标预检与同一时钟起点上的实际 admission 准备等待；此后的回退准备、生成与工具工作属于任务耗时，该值只结算一次并计入该任务 run 的 `agent_loop` 阻塞汇总。切换只有在其步骤开启后才消耗该任务 run 的配额并启动冷却；被拒绝、清空或取消的步骤都不会消耗任何一项。

任务起点的 state 只包含阶段、任务文本和基线 provider/model/effort；候选只在 route criteria 中定义一次。Loop state 增加有界的 `recentToolResults` 数组。启用 `evidence` 时增加 `progress.lastAssistantClaim`；委派可用时增加仓库路径与此前已改动路径。单步换模还会带上适用的上一模型与恢复范围。缺少助手文本时传 `unknown`，没有观测到工具结果时传空数组，摘要预算不足两个字节时省略数组。工具正文、参数、附件、计划、错误计数、策略预算和宿主约束不会进入请求。

Agent Loop hook 只改变一个步骤。它从不追加 `model/selection`，因此 owner 的选择历史仍由用户操作维护；该步骤的 selection 会进入 provider 请求与持久化 `request/header`。

已应用的委派会在该 hook 内执行并验收，因此该步骤的工具、提示词组装、准入与请求都在宿主执行结束之后才发生。hook 返回前只追加一条完成消息，恢复后的请求会携带结果与过期文件提醒。

### Headless 接入

对于全新的 headless 任务，runner 先生成 Session 身份、记录接受时刻，然后在 `agents.create()` 之前调用 `resolveTaskStart()`。返回的完整选择成为 `agentOptions`。创建成功后，runner 把结果绑定到 Agent 供后续 Agent Loop 接入，记录提前的 `task/telemetry` 接受时刻，并把 `decision/telemetry` 记录追加到该 Session。恢复 `--session-id` 的运行不是任务起点，不执行路由。禁用或回退结果也会被绑定，避免同一首请求在后续被再次分类。

全新 Session 的任务运行 ID 是 `turn:1`。Decision 记录的 `provider` 与 `model` 指向 Decision route，而不是执行 route；只有原生响应提供 `usage.input_tokens` 时 `usageStatus` 才是 `reported`，其它用量桶保持缺失。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

插件是函数插件，创建一个 `DecisionRoutingService`。路由策略在加载时验证一次；原生解码与候选查找是配置策略和 LLM 服务的纯函数。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件导出、上下文声明、服务构造 |
| [`src/config.ts`](src/config.ts) | Schemastery 配置、跨字段校验、显式资源预算 |
| [`src/alibaba.ts`](src/alibaba.ts) | 原生请求类型、响应 schema、HTTP 截止处理、state 预算 |
| [`src/catalog.ts`](src/catalog.ts) | 精确 route 能力查询与候选过滤 |
| [`src/service.ts`](src/service.ts) | 模式策略、回答映射、遥测、一次性任务起点绑定、loop 步骤决策、两种触发边界上的宿主执行路由 |
| [`src/execution.ts`](src/execution.ts) | 执行标签、三段式 Decision state、身份匿名化与就地脱敏、固定双标签问题、回答映射、cheap 任务包与 state 摘要 |
| [`src/handoff.ts`](src/handoff.ts) | 从父 Session 与更早的 cheap 回答构造的确定性、有界执行上下文交接 |
| [`src/pre-step.ts`](src/pre-step.ts) | `agent/pre-step` 监听器：在父 Agent 的下一次请求之前提问，并把一条结算交给恢复后的步骤 |
| [`src/auto.ts`](src/auto.ts) | 可选的旧版 `tools/pre-execute` 监听器：把一个父模型响应变成一个被判断的批次，以及接管拒绝 |
| [`src/prompt.ts`](src/prompt.ts) | 仅面向父 Agent 的工作意图系统提示词 section 及其分配顺序 |
| [`tests/`](tests/) | 原生解码、路由策略、headless 单元接入、真实 Loader 组合、真实 Agent Loop 执行路由 |

客户端把调用方生命周期信号与插件自有、刻意保活的单个 deadline 定时器合并。等待期间该定时器让 headless 进程保持运行，能力查询、原生请求与响应正文共用同一预算，并在成功、回退、失败与取消时清理。基线与候选的能力查询和 provider 目录查询都与该信号竞速，因此忽略信号的适配器无法拖住决策；被放弃的查询随后完成也不会改变已返回结果或产生未处理的拒绝。外部取消先于截止检查，因此宿主取消绝不会被报告为超时。HTTP 失败会保留服务提供的状态、服务码、消息和请求 ID；请求体与凭据绝不复制到错误中。

服务按判断分别映射。`route_fit` 是 companion 门控而非独立判断：不可用的 Noul 回答会让 route 判断不可用，而不可用的 effort 回答不会丢弃 route 回答。`intent` 是独立观察：可用回答会成为 outcome 与原生审计 `mapped` 记录中的 `clear` 或 `unclear`；缺失、格式错误或未提交的回答会成为 `unavailable`，当其它判断没有提供拒绝码时记录使用 `intent_unavailable`，绝不会变成建议或已应用动作。模式策略在映射之后应用：全局模式与功能模式都必须是 `apply`，且换模会抑制基线档位回答。

`boundedState` 只截断任务文本直到序列化 state 适配 `maxStateBytes`；对任务起点与 loop 的 state，固定事实本身超预算时返回无 state，结果成为不发起原生调用的回退。执行标签的 state 使用自己的构造器：先约束推理文本，再逐级减少每个条目的路径细节，因此执行判断不会因为体积被取消。`DecisionTelemetryRecord` 由服务构造，但只在所属 Session 存在后追加；headless runner 通过 `recordTaskStart()` 与 `recordDecisionTelemetry()` 负责追加。服务用私有 `WeakMap` 以 Agent 为键保留结果，`claimTaskStart()` 读取后删除，使首个 loop 步骤消费一次。

loop 记录会暂存到步骤结果确定为止。服务观察 `step/start` 与 `turn/end`，并在下一个 microtask 追加暂存的 `decision/telemetry` 记录，因为 Session 事件是同步发布的。被拒绝或清空的步骤记录不可用结果；已提交的步骤保留计算出的 applied、shadow、abstained 或 unavailable 结果。服务绝不在触发它的 Session 发布过程中追加。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Token meter](../../llm/token-meter/README.zh.md)——本插件写入的任务计时与 Decision 遥测记录。
- [LLM 服务](../../llm/llm/README.zh.md)——候选必须通过的精确 route 能力查询与执行适配器。
- [Headless bundle](../../bundle/headless/README.zh.md)——解析任务起点选择的一次性 runner。
- [Agent 运行时](../../core/agent/README.zh.md)——最终选择填充的 `ModelSelection` 与 Agent options。

<a id="model-experience"></a>
## 模型体验

### Decision 请求

#### 模型看到什么

Decision 读取任务、基线模型、有界工具结果，以及可选的助手声明和委派路径。候选身份、档位和配置的描述写在对应问题的 criteria 中。问题区分任务起点与 Loop 下一步，只引用已提供的上下文。助手文本是工具结果产生前的未经验证声明；信息不足时保持当前选择。启用 evidence 仍会提交意图分类；委派仅在宿主提供选项时提交 handoff。

#### Token 影响

路由任务起点会多一次原生调用，经过工具工作的每个已进入 Agent Loop 步骤也会多一次。阿里云只报告 `usage.input_tokens`；输出长度为 0，cache、total 与 reasoning 桶全部保持缺失。插件绝不会用 0 填充缺失桶。

#### KV Cache 影响

对主请求前缀没有影响。route 或档位变化会为该请求选择不同的执行 route；不会增加、删除或改写任何消息。

### 执行请求

#### 模型看到什么

主模型看到它正常组装的提示词与工具。启用 Agent Loop 阶段时，父提示词还会携带上文的工作意图规则；委派子 Session 绝不会收到该规则。Decision 文本、概率与回答理由绝不进入 Session 历史或请求。只有最终的 `provider`、`model` 与可选 `reasoningEffort` 变化，持久 `request/header` 精确记录适配器实际收到的内容。

#### Token 影响

路由本身不增加提示词或输出 token。切换后的 route 或档位按该请求实际报告的执行模型计费。

#### KV Cache 影响

切换模型或档位可能错过上一 route 的缓存；Session 日志与提示词前缀不变。shadow 决策两者都不改变。

### 执行标签判断

#### 模型看到什么

Decision 读取三个事实和一个固定问题。三个事实是：正在运行的执行者标签（`strong` 或 `cheap`）、最近一次已完成父响应自身的推理文本（该响应没有则为 `null`；超限时保留首尾，用一条标明展示了多少字符的标记做确定性截断），以及工具元信息：最近一个已结算批次，以及确实仍在等待执行的调用（生成边界上为空），每个条目只携带工具名、声明的路径（单路径用 `path`，多路径用 `paths`，没有则省略）、声明的结构化子命令和状态。参数、补丁、文件正文、shell 脚本、命令文本、callId、摘要、结果、任务包、目标、范围、验收入口和预算都不会进入 state。固定问题与动态 state 分开：它询问由哪个执行者在保持质量的前提下以更低总成本完成下一段工作，要求权衡交接、验证与返工，把缺失字段视为本次请求没有的信息，不偏向任一标签，并声明没有任何测量。推理或路径中的已知 provider、model 与候选标识都会替换为 `[executor]`，并且不会序列化任何选择、凭据、端点、宿主配置对象或原始路由日志。若某个身份本身就是普通词语，那是这套替换的边界，不能据此宣称文风无法暴露能力线索。父模型在该模式下看不到任何路由规则：自动触发不添加系统提示词 section，也不添加工具。在生成边界上，它唯一新增的模型可见输入是交给恢复后步骤的结算；在工具边界上，则是作为宿主未派发的每个调用的结果返回的结算。

#### Token 影响

每个被判断的工作段一次原生调用，受 `execution.maxDecisionsPerTask` 限制；原生服务只报告 `usage.input_tokens`。`cheap` 工作段由子 Session 自行计费，不进入父上下文。

#### KV Cache 影响

判断本身对父前缀没有影响。`cheap` 结算会改变其后的请求所携带的内容，因此该请求从该处开始分叉：在生成边界上，结算是一条为该步骤领取的新增 user message；在工具边界上，它替换待执行调用的结果。

### 子 Agent 请求

#### 模型看到什么

自动出包成功时，子 Agent 收到短期目的、入口路径、仓库路径、已改动文件、固定说明与额度。启用证据选择时额外携带原始任务和选中的工具结果摘录。失败或关闭出包时保留旧有界执行上下文；显式 `request_delegation` 保留原任务包。父 Agent 不会收到子 Agent 身份或过程通知。

#### Token 影响

启用的自动出包在子执行前增加一次父 route 请求，使用最低可用推理强度，输出最多 512 token（包含思考）。它保留已组装的系统消息、工具、工具历史及本步待接纳输入，只在末尾追加出包 user 消息。这次私有调用不写父 Session 事件，也不执行模型返回的工具调用。启用证据选择后，候选材料能放入请求时会额外调用一次原生 Decision。子 Agent 的任务包与自身 Session 按候选模型计费。旧回退携带最多 `delegation.handoff.maxChars` 的上下文。legacy 结算预留报告请求，shared-workspace 结算不预留。子交付以一条结算进入父 Session。

#### KV Cache 影响

子 Agent 没有父前缀，无法复用父缓存。私有出包调用保留常规父请求的系统消息、工具声明和消息前缀，只在末尾追加出包要求。实际缓存命中取决于 provider。父模型后续请求追加结算，不记录私有出包调用。不提供 pre-step 请求预览的 Agent 实现使用旧回退路径。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **跨 Provider 的 loop 换模保持 shadow。** `modelSwitch: apply` 只会切换到通过全部检查的同 Provider 候选；跨 Provider 建议仍只做诊断。无法准备实际请求的同 Provider 目标会在 dispatch 前回退基线一次；dispatch 之后失败的目标不会在原 route 上重放。
- **工作意图是软约束。** 宿主不验证声明的意图是否准确，不阻止偏离意图的工具调用，也不证明父 Agent 遵循了该意图。Decision 在下一步才读取声明，此时被声明的工具批次已经执行；本试验不拦截或改变已执行的调用。
- **工作意图仍是软约束。** 宿主不会证明小模型只修改了声明范围内的文件。它会跳过易变目录，比较执行前后的文件快照，运行意图中的验收命令，失败时恢复本次改动文件。
- **委派结果需要支持 developer message 的 route。** 结果通过一条 `developer/message` 传递。未声明 `toolUpdate` 的 route 会从请求中移除 developer message，因此父 Agent 看不到结果，即使它已写入 Session 日志。
- **委派证据好坏参半。** 2026-11-23 工程试跑中，一个校准任务节省 27% 计价成本且零工具错误；一个保留的 CSV 任务成本上升 28%、耗时增至 4 倍，因为小模型子 Agent 需要 18 步才完成。除非部署已有证据表明小模型能完成该具体子任务，否则保持 `delegation.mode: shadow`。
- **同会话换模证据积极但样本小。** 在两项保留任务上，带工具批次门控的证据策略均通过验收；一项成本降低 58%，校准任务降低 27.6%；一项耗时改善，校准任务耗时翻倍。样本量不足以支持默认开启。
- **没有重试策略。** 429、5xx 与服务端超时都回退到基线；阶段 0 只取得客户端截止与外部取消 fixture。部署不得把当前回退当作限流策略。
- **Web 首次 prompt 未接入。** 本版本只有 headless 新任务入口调用 `resolveTaskStart()`；其它宿主依赖 Agent Loop 监听器。
- **route-fit 阈值未决定。** 不随包提供默认阈值；只有部署显式配置时才会出现 Noul 问题。
- **只覆盖 `usage.input_tokens`。** 阿里云没有返回 `output_tokens`、cache、total 或 reasoning 桶；记录保持缺失而不是 0。
- **任务起点不会完整检查候选的上下文与工具兼容性。** catalog 检查对外目录中的 provider/model 成员关系、声明的文本模态与配置的目标档位。工具与提示词在选型之后解析，因此之后才失败的目标 route 仍是任务起点风险；跨 provider 切换因此留待后续评测。
- **不持久化完整原生回答。** 只有结果、拒绝码、用量状态、计时、Agent Loop 步骤与结构化逐项诊断（选项 id、状态或原因）进入 Session。原生回答原文、工具参数与工具输出正文被有意排除。
- **端点由运维负责。** 插件要求完整的工作空间专属 URL，不会从密钥推断地域或工作空间。
- **工具证据仅为元数据。** 执行 state 携带运行标签、产生响应的推理，以及每个调用的名称、路径、操作与状态。结果正文与任务文本不进入 Decision 输入，只有旧交接把它们复制给子级。记录状态描述观测，不表示经验证的结果。
- **任务包可能缺少所需上下文。** 父模型只提供目的与入口，执行者必须读取当前文件。出包失败复制有界旧交接，可能携带无关结果或遗漏有用结果；审计区分两条路径。
- **报告请求是一次真实的模型请求。** `wrapUp.reserveRequests` 从工作段自身的 `maxRequests` 中扣除，因此正常工作段的工作请求比配置总数少一次。报告同样消耗 token 与墙钟时间。预留不是免费容量；忽略停止指令的模型会消耗预留，却不产出结论。
- **工具是通过作用域限制隐藏的，而不只是靠请求 schema。** 宿主在报告步骤对子 Agent 拒绝所有全局注册的工具，因此后续的 `read`、`edit` 或后台任务都无法启动。注册在子 Agent 自身作用域中的工具仍会对其可见；随附组合没有这样做。
- **绝不会为了报告延长工作。** 取消、轮次中止或硬截止时间到来时立即结算。只有在运行仍然健康时才能使用报告预留。
- **自动触发在每个边界上只判断一次。** 默认的 `pre_generation` 触发在 `agent/pre-step` 中每个 Agent Loop 步骤提问一次，位于工具与提示词组装之后、请求准入之前，因此判断的是父 Agent 尚未生成的工作。旧版的 `tool_batch` 触发则在父模型响应声明的批次首次派发时提问，一次判断覆盖该响应声明的整批调用。PTC 子派发与委派子 Session 各自保持 call/result 配对，不会被路由。
- **自动工作段通常没有验收命令。** 只有当父 Agent 自己可见的文本声明了验收命令时，宿主才会复用；否则结算最多只能是 `partial_unverified`，因为宿主只能核对改动是否留在允许路径内、以及每个工具调用是否结算。
- **超长待执行参数绝不进入 Decision state。** 参数留在宿主：cheap 任务包携带确定性的首尾摘录，标明省略了多少字节、完整字节数，以及完整参数的摘要。state 本身只携带名称、路径、操作与状态，因此大段正文无法挤占元信息。cheap 任务包把被截断的操作标为摘录，并要求执行者在写入前先读取目标，因此摘录绝不会被当作完整补丁或命令。
- **没有声明路径的批次保留整个仓库为范围。** 宿主不会为执行者臆造更窄的范围，结算仍然拒绝仓库根之外的路径。
- **匿名化是结构与文本层面的，不是文风层面的。** 每个 state 字符串中的 provider、model 与候选标识都会被替换，任何选择字段都不会序列化。`high` 这类裸档位词本身是普通单词，会保留在自由文本中；证据中的措辞、文风或能力线索仍是宿主未消除的信号。
- **自动触发尚未实测。** 这些测试只使用脚本化模型和真实 Agent Loop；该模式尚未建立 token、成本、延迟或质量上的收益。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

2026-11-20 捕获的阶段 0 fixture 从外层实施方案复制到 [`tests/fixtures/`](tests/fixtures/)，回放原生 success、keep-current、no-fit、400 与 401 响应。组合测试通过真实 Loader 启动随附 `headless` profile，只替换执行适配器与 Decision 端点，并断言适配器 route、持久 request header、Decision 遥测，以及不调用、不发请求的取消路径。该插件是实验性的，不出现在随附 profile 中。

</details>
