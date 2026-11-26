---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-20-task-decision-telemetry

English | [中文](2026-11-20-task-decision-telemetry.zh.md)

## Summary

Adds the ignorable `task/telemetry` and `decision/telemetry` Session events. Each record carries either a complete task-run snapshot or one Decision settlement with its route, usage, stage, and blocking facts.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The Session format version does not change. Both events are registered in `IgnorableSessionEventMap` and written with `ignorable: true`, so an older reader retains and skips them without changing model history. No existing event or field changed.

<a id="verification"></a>
## Verification

Token-meter tests replay fixed logs, reload seeded Sessions, and compare task and Decision projections before and after reload. Core Session append tests assert the ignorable envelope and its absent model surface. The persistence catalog and format checks pass.

<a id="dev-note"></a>
## Dev Note

None.
