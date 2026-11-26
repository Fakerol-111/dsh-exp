---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-23-model-selection-source

English | [中文](2026-11-23-model-selection-source.zh.md)

## Summary

Adds an optional `source` to durable `model/selection`: `manual`, `configured`, or `automatic`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid. A record without `source` is read as `manual`, so a selection written before sources existed stays locked. Writers now record who chose the selection; the field is optional and adds no new event type or discriminator.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/core/agent/tests/model-selection.spec.ts: 11 tests passed; pnpm run typecheck: 5 gates passed; decision-routing Loader E2E: 34 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
