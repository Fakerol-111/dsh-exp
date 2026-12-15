---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-repository-exploration-source

English | [中文](2026-12-15-repository-exploration-source.zh.md)

## Summary

Adds the independent repository exploration instruction source and acknowledges the routing context forms and diagnostic identifiers already present in the worktree.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid because these changes add discriminated alternatives. Repository exploration carries the established instructions form. The message-source vocabulary documents opaque presentation for unknown kinds and forms. Existing routing forms retain their recorded form fields. Diagnostic check identifiers describe telemetry and do not dispatch model or tool actions. Readers that enforce a closed historical union can refuse the new alternatives safely. New readers retain all old alternatives. No released generation is moved, replaced, or deleted. The routing implementation is unchanged by this acknowledgement.

<a id="verification"></a>
## Verification

The repository exploration focused suite passed 20 tests through native client validation, source exploration, production CLI loading, and feature disposal. The active keyless recorded-session replay passed and asserts three native decisions plus selected source in the first main request. The Host and Client aggregate build checks passed. Source comparison confirms the preexisting decision-routing diff is unchanged.

<a id="dev-note"></a>
## Dev Note

None.
