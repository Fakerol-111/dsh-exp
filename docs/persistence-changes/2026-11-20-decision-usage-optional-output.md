---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-20-decision-usage-optional-output

English | [中文](2026-11-20-decision-usage-optional-output.zh.md)

## Summary

Makes `outputTokens` optional in Decision usage on `decision/telemetry` and in the Decision records nested under `task/telemetry`. `inputTokens` remains required.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The Session format version does not change. Existing records that carry `outputTokens` remain valid. A missing `outputTokens` means the decision service did not report it, not that the output was zero; readers must not synthesize a value. The other optional cache, total, and reasoning buckets keep their existing meaning.

<a id="verification"></a>
## Verification

Token-meter tests cover a native input-only Decision response, a missing usage record, invalid counts rejected before append, and reload equality. Persistence catalog and format checks pass.

<a id="dev-note"></a>
## Dev Note

None.
