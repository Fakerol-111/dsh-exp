---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-23-decision-loop-diagnostics

English | [中文](2026-11-23-decision-loop-diagnostics.zh.md)

## Summary

Adds optional `step` and structured `diagnostics` fields to a Decision telemetry record. Each diagnostic names one check's suggested option id, abstention, or rejection reason; raw native answers and tool content stay out of the log.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The Session format version does not change. Both fields are optional on an ignorable log-only event, so an older reader that skips them keeps every prior interpretation. Required fields, existing values, and the event discriminator are unchanged.

<a id="verification"></a>
## Verification

decision-routing unit and real-Loader composition tests assert that an applied effort and a route suggestion appear together, that a capability rejection carries `unknown_candidate`, and that the persisted record round-trips through the token-meter validator. Token-meter projection tests cover reload with the strict optional-field schema.

<a id="dev-note"></a>
## Dev Note

None.
