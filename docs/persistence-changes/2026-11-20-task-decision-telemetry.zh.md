---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-20-task-decision-telemetry

[English](2026-11-20-task-decision-telemetry.md) | 中文

## 概述

新增可忽略的 `task/telemetry` 与 `decision/telemetry` Session 事件。每条记录携带完整任务运行快照，或一次 Decision 结算及其路由、usage、阶段和阻塞信息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-20-task-decision-telemetry
baseline: false
changes:
  - root: "event:decision/telemetry"
    previous: null
    after: "c700adc6c4816fcdf09bce648dda04f01a9e94606a5fe90ad5dc906b08f08953"
    decision: same-version
  - root: "event:task/telemetry"
    previous: null
    after: "29fe32e0b9d8d9fbda9e6222fae4d6bcec36ab9fcc69e6b1205479c971232e4f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

Session 格式版本不变。两个事件都注册在 `IgnorableSessionEventMap` 中，并以 `ignorable: true` 写入，因此旧读者会保留并跳过它们，不改变模型历史。现有事件与字段均未改动。

<a id="verification"></a>
## 验证

token-meter 测试回放固定日志、重载 seed Session，并在重载前后比较任务与 Decision 投影。Core Session 追加测试验证可忽略信封及无模型表面。持久化目录与格式检查通过。

<a id="dev-note"></a>
## 开发备注

无。
