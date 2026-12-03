---
kind: upgrade-guide
description: "Subagent provider 必须在 SubagentCapabilities 中声明 toolFilter 支持。"
---

# Subagent provider 声明工具限制能力

[English](guide.md) | 中文

## 变更

`SubagentCapabilities` 新增必填布尔字段 `toolFilter`。构造此公开接口的自定义 provider 必须补上该字段。`SubagentStartRequest.toolFilter` 可选；provider 不支持时，传入限制会在启动前以 `UNSUPPORTED_CAPABILITY` 拒绝。进程内子级在创建与冷恢复时持久化并应用限制。省略请求字段时继续继承工具。

## 迁移

1. 在自定义 provider 能力声明中添加 `toolFilter: false`，除非后端确实把传入的 `ToolRestriction` 应用于子级工具。仅在实现执行限制后声明 true。
2. 重新编译 provider 实现与 `SubagentCapabilities` 消费者。调用 `startActivation()` 传入工具限制，确认不支持的 provider 在启动操作运行前拒绝。
3. 对支持的本地 provider，验证首次请求和冷恢复请求都仅暴露允许的工具。参阅 [subagent README](../../../../packages/subagent/subagent/README.zh.md)。
