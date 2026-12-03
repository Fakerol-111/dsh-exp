---
kind: upgrade-guide
description: "Decision routing replaces prepared parallel handoffs and patch adoption with private serial execution of declared work segments."
---

# Decision routing executes declared work segments

English | [中文](guide.zh.md)

## Change

The `decision-routing` delegation configuration no longer accepts prepared `tasks`, `isolation`, `wait`, or `parentEditDenialLimit`. A handoff now runs the declared work-intent segment in the shared workspace, suspends the parent request, and verifies the intent's acceptance command. Caller-owned local activations may set `privateFromParent: true` to keep them out of the parent agent tree.

Decision audit requests now use minimal state. Candidate definitions move to question criteria, and `recentToolResults` becomes an array of structured outcomes. Loop state no longer includes turn/step, plans, inferred phases, duplicate test/error summaries, budgets, or host execution constraints.

At automatic pre-generation cheap boundaries, the parent now supplies a small task package by default, and the child receives only the six configured tools. The package call preserves the normal parent's system, tools, and input prefix and appends its instructions at the end. Package failures retain the legacy brief. Explicit `request_delegation` is unchanged.

## Migration

1. Remove `tasks`, `isolation`, `wait`, and `parentEditDenialLimit` from `delegation` in each profile or Loader configuration. Keep `mode`, `provider`, limits, acceptance timeout, and candidate models.
2. Require a concrete acceptance command in the parent's `Work intent` line before a handoff can be offered. Review any automation that relied on the former fixed task brief or allowed-path scope.
3. If calling `startActivation()` directly for private work, use a local provider with `delivery: 'caller'` and set `privateFromParent: true`. Confirm the parent cannot see the activation through `list_agents` or address it through `send_message`.
4. Update consumers of `decision.auditPath` to read candidates from question criteria and tool outcomes from `state.recentToolResults` as an optional array. Use Session Decision telemetry for turn/step diagnostics; confirm the next audit request contains only the enabled judgment inputs described in the [plugin README](../../../../packages/experimental/decision-routing/README.md).

5. Set `execution.package.enabled: false` to retain the previous automatic prompt and inherited tool set for A/B comparison. Otherwise configure `execution.package` limits and `delegation.childTools.allow`, and confirm `delegation/start.package.source` and `execution/cheap.packageSource` in audit output.
