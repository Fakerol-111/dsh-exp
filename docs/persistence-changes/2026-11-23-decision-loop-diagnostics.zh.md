---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-23-decision-loop-diagnostics

[English](2026-11-23-decision-loop-diagnostics.md) | 中文

## 概述

为 Decision 遥测记录新增可选的 `step` 与结构化 `diagnostics` 字段。每条诊断给出某一判断的建议选项 id、弃权或拒绝原因；原生回答原文与工具内容不进入日志。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-23-decision-loop-diagnostics
baseline: false
changes:
  - root: "event:decision/telemetry"
    previous: "2026-11-20-decision-usage-optional-output"
    after: "74ff272f72ddb67b1bcefc1a80b5971adb07f0d256e2286616e7bf2755a01a54"
    decision: same-version
  - root: "event:task/telemetry"
    previous: "2026-11-20-decision-usage-optional-output"
    after: "5de6236831c6c79fb35c3f8fe500fee279c29aa9c77af1e73a91dc780cfac209"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

Session 格式版本不变。两个字段都是可忽略的 log-only 事件上的可选字段，跳过它们旧读者可保持此前的全部解读。必需字段、既有取值与事件判别值均未改变。

<a id="verification"></a>
## 验证

decision-routing 单测与真实 Loader 组合测试断言已应用档位与换模建议同时出现、兼容性拒绝携带 `unknown_candidate`，且持久化记录通过 token-meter 校验器往返。token-meter 投影测试覆盖严格可选字段 schema 下的重载。

<a id="dev-note"></a>
## 开发备注

无。
