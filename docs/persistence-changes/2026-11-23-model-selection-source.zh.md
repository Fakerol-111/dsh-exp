---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-23-model-selection-source

[English](2026-11-23-model-selection-source.md) | 中文

## 概述

为持久化 `model/selection` 增加可选 `source`：`manual`、`configured` 或 `automatic`。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-23-model-selection-source
baseline: false
changes:
  - root: "event:model/selection"
    previous: "2026-09-11-initial"
    after: "61a8e147197c92682d161687dd2e048f78bd33bdce77b62af5cd6657e5d3d822"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效。缺少 `source` 的记录按 `manual` 读取，因此引入来源之前写入的选择保持锁定。写入方现在记录选择来源；该字段可选，不新增事件类型或判别值。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/core/agent/tests/model-selection.spec.ts：11 个测试通过；pnpm run typecheck：5 个 gate 通过；decision-routing Loader E2E：34 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
