---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-repository-exploration-source

[English](2026-12-15-repository-exploration-source.md) | 中文

## 概述

增加独立代码库探索的指令来源，并确认工作区此前已经存在的路由上下文形式和诊断标识符。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-repository-exploration-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-05-timeline-priority-notice"
    after: "70de28a3efad2927a69508ad6a47b2cd657218aba089e4f961354d7478de2794"
    decision: same-version
  - root: "event:decision/telemetry"
    previous: "2026-11-23-decision-loop-diagnostics"
    after: "2283b553f102a440c320e94c9ccb823ab8c8593dc96b3ad2dcfcba82851f463d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-05-timeline-priority-notice"
    after: "08880502d019bcd8ed5dfab41c20bd9bf44ee6b9818385bc34772713e0c4003c"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-05-timeline-priority-notice"
    after: "8e9ab233948629469adcb3a34320bc50c4d059d5836216a8fe6377bc15a59349"
    decision: same-version
  - root: "event:task/telemetry"
    previous: "2026-11-23-decision-loop-diagnostics"
    after: "a81b735e8e0ba09ff7abce90496d2811af42bf537d1fe2f1a2085a3dd4a9d31d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-05-timeline-priority-notice"
    after: "8ab48b9a7a9c1f121173da86d3d53ac258edca8f4aef1b3d04c3bccab21ee01e"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

这些变化增加带判别字段的分支，已有记录继续有效。代码库探索使用既有 instructions 形式。消息来源约定明确说明未知 kind 和 form 按不透明内容呈现。既有路由形式保留其记录的 form 字段。诊断 check 标识符描述遥测，不分派模型或工具动作。严格限制历史闭合联合的读取器可以安全拒绝新分支，新读取器保留全部旧分支。不会移动、替换或删除已发布代次。本次确认不改变路由实现。

<a id="verification"></a>
## 验证

代码库探索的定向测试共 20 项通过，覆盖原生客户端验证、源码探索、生产 CLI 加载和功能卸载。活跃的无密钥会话回放通过，并断言三次原生决策及首次主模型请求包含所选源码。Host 和 Client 聚合构建检查均通过。源码比较确认此前 decision-routing 的差异保持不变。

<a id="dev-note"></a>
## 开发备注

无。
