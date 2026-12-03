---
kind: upgrade-guide
description: "Decision routing 将预置并行委派与补丁采纳替换为对声明工作段的私有串行执行。"
---

# Decision routing 改为执行声明的工作段

[English](guide.md) | 中文

## 变更

`decision-routing` 的委派配置不再接受预置 `tasks`、`isolation`、`wait` 或 `parentEditDenialLimit`。handoff 现在会在共享工作区执行已声明的工作意图、挂起父请求，并运行意图中的验收命令。调用方拥有的本地 activation 可设置 `privateFromParent: true`，使其不进入父 Agent 树。

Decision 审计请求改用最小 state。候选定义移至问题 criteria，`recentToolResults` 改为结构化结果数组。Loop state 不再包含 turn/step、计划、推断阶段、重复测试/错误摘要、预算或宿主执行约束。

自动生成前 cheap 边界默认由父模型提供小任务包，子级只收到配置的六个工具。出包调用保留常规父请求的系统消息、工具与输入前缀，只在末尾追加要求。出包失败保留旧 brief；显式 `request_delegation` 不变。

## 迁移

1. 从各 profile 或 Loader 配置中的 `delegation` 删除 `tasks`、`isolation`、`wait` 和 `parentEditDenialLimit`。保留 `mode`、`provider`、各项额度、验收超时和候选模型。
2. 要求父 Agent 在 `Work intent` 行中给出明确的验收命令，否则不会提供 handoff。检查依赖旧固定任务说明或允许路径范围的自动化。
3. 若直接调用 `startActivation()` 执行私有工作，使用本地 provider、`delivery: 'caller'` 和 `privateFromParent: true`。验证父 Agent 无法通过 `list_agents` 发现 activation，也无法通过 `send_message` 寻址。
4. 更新 `decision.auditPath` 的消费者，从问题 criteria 读取候选，把 `state.recentToolResults` 按可选数组处理。turn/step 诊断使用 Session Decision 遥测；验证下一次审计请求只含[插件 README](../../../../packages/experimental/decision-routing/README.zh.md)所述的已启用判断输入。

5. 设置 `execution.package.enabled: false`，在 A/B 对照中保留旧自动提示词及继承工具集合。否则配置 `execution.package` 额度与 `delegation.childTools.allow`，并在审计中确认 `delegation/start.package.source` 和 `execution/cheap.packageSource`。
