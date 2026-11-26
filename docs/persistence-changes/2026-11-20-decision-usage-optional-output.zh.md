---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-20-decision-usage-optional-output

[English](2026-11-20-decision-usage-optional-output.md) | 中文

## 概述

将 `decision/telemetry` 及 `task/telemetry` 内嵌 Decision 记录的 usage `outputTokens` 改为可选，`inputTokens` 仍为必需。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-20-decision-usage-optional-output
baseline: false
changes:
  - root: "event:decision/telemetry"
    previous: "2026-11-20-task-decision-telemetry"
    after: "5acd26357a4299880c6ba2e3b2dc406e798ef8a48be97be071f01fa4b6acf845"
    decision: same-version
  - root: "event:task/telemetry"
    previous: "2026-11-20-task-decision-telemetry"
    after: "8804385ae02db73747e41b65a4175f580ecb351f9c1405dbcf94284898855f57"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

Session 格式版本不变。携带 `outputTokens` 的既有记录仍然有效。缺少 `outputTokens` 表示 Decision 服务未上报该值，而不是输出为零；读取方不得合成数值。其余可选 cache、total 与 reasoning 桶的含义不变。

<a id="verification"></a>
## 验证

token-meter 测试覆盖仅含原生 input tokens 的 Decision 响应、usage 缺失记录、追加前拒绝无效计数，以及重载一致性。持久化目录与格式检查通过。

<a id="dev-note"></a>
## 开发备注

无。
