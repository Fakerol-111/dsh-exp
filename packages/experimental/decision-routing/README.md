---
description: "Experimental Decision routing: calls Alibaba decision-model-preview before the first headless request and each later Agent Loop step, applying a validated effort, same-provider model switch, or private serial execution of a declared work segment."
kind: "package-bundle"
---

# @deepseek-ai/dsh-decision-routing

English | [中文](README.zh.md)

## Summary

The plugin asks Alibaba `decision-model-preview` for a native System One decision before a headless task creates its Agent and once per later Agent Loop step after tool work. It can change reasoning effort, switch in place to an allowlisted same-provider model that passes every check, or delegate the parent's declared work-intent segment to an allowlisted candidate in private execution. With the loop stage enabled, the parent prompt asks for a short work-intent line before related tool calls, and the Decision classifies its clarity. Routing is off by default; `shadow` records suggestions, `apply` changes a request only for a declared capability.

## Table of Contents

- [Use this package](#use-this-package)
- [Execution labels](#execution-labels)
- [Context construction and replay](#context-construction-and-replay)
- [Requirements clarification](#requirements-clarification)
- [Work intent declaration](#work-intent-declaration)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the function plugin on the same Loader context as the `llm` service and, for headless, the shipped `headless` profile. The plugin creates `ctx.decisionRouting`; the headless runner reads that service through `ctx.get()` and works unchanged when it is absent.

```yaml
- name: '@deepseek-ai/dsh-decision-routing'
  config:
    enabled: true
    mode: shadow
    stages:
      taskStart: true
      agentLoop: true
    decision:
      provider: alibaba
      model: decision-model-preview
      endpoint: https://<workspace>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone
      apiKeyEnv: DASHSCOPE_API_KEY
      timeoutMs: 800
    candidates:
      - id: candidate_1
        provider: deepseek-official
        model: deepseek-v4-pro
        effort: high
    effortSelection: shadow
    modelSwitch: shadow
    modelSwitchLimits:
      maxPerTask: 1
      cooldownSteps: 0
      reserveTokens: 2048
      oneStep: false
      escalateOnFailure: true
    evidence: true
    requireToolBatch: true
    delegation:
      mode: apply
      provider: spawn
      maxPerTask: 1
      offerAfterToolBatches: 1
      timeoutMs: 300000
      acceptanceTimeoutMs: 120000
      maxRequests: 24
      maxTokens: 600000
      maxRequestsPerTask: 60
      maxTokensPerTask: 1200000
      wrapUp:
        reserveRequests: 1
        reserveTokens: 60000
        reserveMs: 60000
      handoff:
        maxChars: 16000
        perToolChars: 1500
        maxTools: 12
        perAnswerChars: 2000
      candidates:
        - id: small
          provider: deepseek-official
          model: deepseek-v4-flash
          effort: high
    maxStateBytes: 4096
    maxToolSummaryBytes: 512
```

### Execution labels

Host execution routing asks the Decision which executor should carry out the parent's next segment of work. By default it asks before the next parent model request (`trigger: pre_generation`), so the work has not been generated; the legacy `trigger: tool_batch` asks before an already generated tool batch dispatches. It replaces the identity-bearing judgments above, so the two cannot be enabled together:

```yaml
execution:
  mode: apply            # off (default) | shadow | apply
  trigger: pre_generation # pre_generation (default) | tool_batch
  maxDecisionsPerTask: 2 # required whenever the mode is not off
  cooldownSteps: 0
  labels:                # natural-language criteria for the two labels
    strong: Suited to complex reasoning, cross-module design, and uncertain work; the higher-cost executor.
    cheap: The lower-cost executor; suited to work with a clear goal, sufficient context, and a bounded scope.
  auditPath: .artifacts/decision-routing/execution.jsonl
```

The surrounding policy must set `enabled: true`, a global `mode` other than `off`, `stages.taskStart: false`, `stages.agentLoop: false`, `effortSelection: off`, `modelSwitch: off`, exactly one `delegation` candidate, `maxStateBytes`, and `maxToolSummaryBytes`. Load fails instead of silently skipping a configured stage, and the parent's `request_delegation` tool is not mounted, so one piece of work is never routed twice.

Exactly one trigger listener is mounted. With `pre_generation` the host asks from its `agent/pre-step` listener, after the previous tool batch settled and before the step's tools, prompt, and request are fixed: nothing the parent would generate for that step exists yet, so a `cheap` answer runs the executor on the current task state and then hands back one settlement as the step's own message. With `tool_batch` the host asks from `tools/pre-execute`, after the parent's `tool/call` is durable and before any tool of the judged batch can dispatch. The two boundaries never both ask about the same step.

The host never decides whether the work is worth delegating. The state carries only what the Decision needs to judge that itself: the label of the executor running at the boundary, the reasoning text of the latest completed parent response, and the metadata of the most recently settled tool batch beside any calls that are genuinely waiting to run. At a generation boundary the waiting list is empty. An empty reasoning, a tool that names no path, an unknown tool, and a read-only call are facts, not trigger rules.

- `strong` keeps the step: the parent generates and runs its own work unchanged.
- `cheap` suspends the parent and runs the configured executor in the shared workspace. At a generation boundary, an enabled package request replaces the suppressed parent generation; the executor settlement is the resumed step’s new input. At a tool boundary, no call of the batch is dispatched and the settlement answers every call.
- At `pre_generation`, `execution.package` defaults to `{ enabled: true, timeoutMs: 30000, goalChars: 200, maxFiles: 8 }`. The parent writes one short outcome and entry paths; the host supplies the fixed executor instructions. Package failure uses the exact legacy handoff below. Setting `enabled: false` restores the legacy prompt and inherited tools. Tool-triggered delegation is unchanged.
- The executor's limits already include its final report. Reaching the work allowance ends the work phase after the current tool batch settles, hides every tool, and asks the child once for a bounded report from its own history. See [Budget wrap-up](#budget-wrap-up).
- Only objective execution constraints suppress a judgment: a disabled or absent route, a delegated child Session, the configured per-run decision budget, the configured cooldown, a duplicate delivery at a boundary that already judged it, a spent segment budget, and a task-run ledger that can no longer fund one work request beside the report reserve. A spent budget is a resource limit, not a `strong` answer: the host records it separately and does not ask a question whose answer it could not carry out. Identical evidence at a later step is a new boundary and is judged again.
- Every failure, timeout, malformed answer, unknown label, or unavailable cheap execution keeps the parent on its own work, and the record distinguishes that fault from a valid `strong` answer. A `cheap` answer that cannot be executed keeps its label in the record instead of being rewritten as `strong`.

The Decision never receives a provider, model, effort, or credential. Its state carries exactly `current_executor` (`strong` or `cheap`), `recent_reasoning` (the latest completed response's own reasoning text, `null` when it stated none, deterministically truncated at both ends with one marker that states how many characters it shows), and `tools.recent` / `tools.pending`. Each tool entry carries only the tool name, its declared path (`path` for one, `paths` for several, absent when none), its structured subcommand when the tool declared one, and its status (`completed`, `failed`, or `pending`). Arguments, patches, file bodies, shell scripts, command text, call ids, digests, results, task packages, objectives, scopes, acceptance entries, budgets, and host judgments are never serialized. The fixed question is separate from the dynamic state and asks which executor should carry out the next segment of work at the lower total cost at held quality; it prefers neither label and states that nothing was measured. A known provider, model, or candidate identifier inside the reasoning or a path is replaced with `[executor]`; the mapping from label to real executor stays in the host audit. Two independent records share one `decisionId`: the native audit holds the anonymized request, the native answer, and the mapped label, and the execution audit holds the boundary, the state digest, the action, the fault, the real parent and executor identities, the child Session, the settlement kind and stop, the delivered answer size and source, the settled tool facts, the acceptance result, the handoff statistics, and the split work/report usage.

### Execution context handoff

At an enabled pre-generation cheap boundary, the host sends one request on `agent.model.current()`, preserving the normal step's assembled system messages, tools, tool history, and pending input, then appending the fixed package question. It selects the model’s lowest advertised reasoning effort (or `off`), temperature 0, and `maxTokens: 512`, including reasoning tokens. The request writes no parent Session message or event and executes no returned tool calls. A read-only pre-step preview includes the current task even before its first admission. Successful JSON supplies a nonempty goal, truncated by code point, and at most eight existing repository-relative entry paths. Reasoning blocks are accepted; malformed JSON, a reasoning-only answer, stream failure, timeout, or an unavailable LLM or request preview selects the legacy handoff. `delegation/start.package` records source, reason, goal size, entries, and request time; `execution/cheap.packageSource` identifies the experiment arm.

Automatic executors use `delegation.childTools.allow`, defaulting to `read`, `grep`, `glob`, `edit`, `write`, and `pwsh`, even when an enabled package attempt falls back. The child may read other files but is instructed to edit only the listed paths, stop before widening scope, keep each edit replacement within 20 lines, avoid networking and background commands, and report changed files. These instructions do not sandbox shell access. Explicit `request_delegation` and `tool_batch` keep their inherited tools. See [`task-package.ts`](src/task-package.ts) and `buildTaskPackageBrief` in [`delegation.ts`](src/delegation.ts) for the fixed text.

The configuration below enables evidence selection through the configured Decision endpoint for successful pre-generation packages.

```yaml
execution:
  package:
    contextSelection:
      enabled: true
      maxCandidates: 8
      minProbability: 0.7
delegation:
  childTools:
    allow: [read, grep, glob, edit, write]
```

The host retains up to `maxCandidates` distinct successful read, search, or test excerpts from the parent's current turn. It sends a bounded task excerpt, the subtask goal, entry paths, and candidate excerpts in one relevance batch under `maxStateBytes` and the configured Decision deadline. This request can contain source excerpts and test output. The child receives the original task and the highest-scored eligible results under `delegation.handoff.maxChars` and `maxTools`. An unavailable answer keeps the task-only handover. If the original task cannot fit, the host uses the short package. `delegation/start.contextSelection` records how many candidates were submitted, which result sequences and paths reached the child, the added size, and any fallback reason.

#### Context construction and replay

Enable `execution.package.contextPipeline` on a pre-generation apply route to choose how parent observations are split, ranked, and rendered. The parent returns a goal, entry paths, instructions, and a deliverable. The handover always carries that task package and the accepted user text. Select one of `contextPipeline` and `contextSelection`.

`tool_call` keeps each settled read, search, or test result together, including completed failing tests. `message` also includes visible parent messages by default. `chunker.includeAssistant` controls those messages independently of chunking. `code_block` splits recognized read content and Markdown fences while retaining surrounding text. `fixed_tokens` takes `chunker.tokensPerUnit` and two local Hugging Face files, `tokenizer.path` and `tokenizer.configPath`. Sources that cannot be split losslessly within the window are recorded as omitted.

`selector.strategy` accepts `jev`, `recent`, or `none`. The first two share the candidate and Decision-state limits. Jev uses one yes probability per unit with a configurable `selector.question` containing `{unitId}`. The builder admits whole units by ranking under `builder.maxEvidenceTokens` and `builder.maxUnits`, then restores their order in the parent trajectory. Budget measurement includes the rendered evidence labels and separators. The meter uses the configured tokenizer when present or the DSH estimate for a text message. A failed Decision request keeps the fixed task package.

Set `experiment.directory` outside the workspace to capture the dispatch. Each directory contains `dispatch.json` with the frozen task, trajectory, executor settings, and workspace digest, plus a `workspace/` copy. `selection.json` holds the candidate units, scoring request and response, and budget decisions. `handoff.txt` records the actual prompt supplied to spawn, and `delivery.json` records the resulting child message, tool calls, and provider usage. Workspace capture excludes Git administrative entries and preserves local file contents and internal relative links. Capture limits bound its size. Replay verifies a restored workspace against the digest before starting the child.

#### aiXdecision handover pilot

Set these route fields in the active execution-routing configuration. `AIXDECISION_ENDPOINT` is the complete gateway URL ending in `/v1/decisions`.

```yaml
decision:
  provider: aixdecision
  protocol: aixdecision
  model: aiXdecision-261115
  endpoint: !!js process.env.AIXDECISION_ENDPOINT
  apiKeyEnv: AIXDECISION_API_KEY
  timeoutMs: 10000
```

The gateway receives JSON text in `input` and an array of named Choice questions. For a relevance check, the host submits yes/no choices and uses the returned yes probability against `minProbability`.

After building the Headless test prerequisites, set `AIXDECISION_ENDPOINT` and `AIXDECISION_API_KEY` in the environment. The pilot defaults to `aiXdecision-261115`. Use `AIXDECISION_MODEL` to select another deployment.

```bash
pnpm run test:e2e packages/experimental/decision-routing/tests/aixdecision-context.e2e.ts --retry 0 --reporter verbose --silent=false --disableConsoleIntercept
```

The pilot compares the newest result against aiXdecision selection with the same two synthetic candidates and a one-result allowance. It reads the actual child model input and reports the selected path, added characters, and the live selection call's input tokens and elapsed time. The parent and child responses and executor choices are scripted. For real tasks, hold the task, starting workspace, models, and handoff allowance fixed, then compare verified outcomes, repeated reads, and total turn cost.

##### Run a Headless agent task

From a built source checkout, export `DEEPSEEK_API_KEY`, `QWEN_TOKEN_PLAN_CN_API_KEY`, `AIXDECISION_ENDPOINT`, and `AIXDECISION_API_KEY`, then run the example from the repository root.

```bash
bash packages/experimental/decision-routing/examples/aixdecision-headless/run.sh
```

The example starts a read-only caller lookup with DeepSeek as parent and Qwen as child. The script checks the final caller locations and verifies the dispatched message against the recorded child message. It prints the dispatch snapshot and run directory under `.artifacts/decision-routing-eval`. If DeepSeek completes directly, the check reports that delegation did not run.

To compare a baseline, pass the printed `dispatch.json` to the same script. The replay uses the recorded task package and a fresh workspace copy at the first generation boundary. The parent resumes with the child's result after the replay.

```bash
DSH_CONTEXT_SELECTOR=recent bash packages/experimental/decision-routing/examples/aixdecision-headless/run.sh replay /path/to/dispatch.json
```

To submit a different task, run the built `apps/cli/lib/bin.js` from the target workspace with `--profile headless` and the absolute path to [the example patch](examples/aixdecision-headless/cordis.patch.yml).

The legacy handoff, used when packages are disabled or fail and on explicit tool delegation, carries:

- the original task and host constraints, the parent's latest completed reasoning, and its latest assistant text;
- the parent's settled tool results from this task run, newest first, paired with the call's tool name, repository-relative path, and declared line range or bounded command;
- the answers earlier cheap segments delivered, including each segment's settlement kind, stop class, and changed files;
- the paths already changed in the workspace.

Selection is deterministic and bounded by `handoff.maxChars`: an identical (tool, target, text) result keeps only its newest occurrence, one target contributes at most two reads, at most `maxTools` results are carried, every body over `perToolChars` is shortened at both ends with a marker that states the original and shown sizes, and the header states how many results were omitted. Earlier answers are bounded by `perAnswerChars` and only the two newest are carried. Each entry keeps its tool name and target, so a value is never presented as the parent's own message or as a conclusion the host inferred. The exact text and its statistics are written to `context.md` and `context.json` in the segment artifact, and the settlement reports the delivered size, entry counts, and whether anything was truncated.

A read-only earlier segment therefore contributes its delivered answer to the next segment, and the parent's own reads, searches, and command output are carried as content rather than as a list of file names. Nothing is copied from another provider's replay state, signatures, or native response structures: the handoff is plain text built from the Session's own records.

### Requirements clarification

Enable `clarification.enabled` in apply mode to expose `resolve_requirement_option`. The parent supplies one question, two to four distinct options, and any relevant observations. DSH sends those fields and the accepted user task to the configured Decision endpoint. Jev can select an offered option or ask the user. DSH accepts a unique highest-scored option at or above `clarification.minProbability`, which defaults to `0.85`. Missing evidence, abstention, and request failure return `ask_user` so the parent can use `ask_user_question`. Permissions and plan approval use their normal user-facing controls.

The [Headless clarification overlay](examples/aixdecision-clarification/cordis.patch.yml) runs this tool with DeepSeek and aiXdecision. From a built checkout, set `DEEPSEEK_API_KEY`, `AIXDECISION_API_KEY`, and `AIXDECISION_ENDPOINT`. The overlay records the Decision request and response in `clarification.jsonl` under the selected DSH home.

```bash
node apps/cli/lib/bin.js --profile headless --patch packages/experimental/decision-routing/examples/aixdecision-clarification/cordis.patch.yml \
  '这次只做方案选择。CI 会用 jq 读取报告。请调用 resolve_requirement_option 在 JSON 和 Markdown 中选择，最后用纯文本输出选项名称这个单词。'
```

### Budget wrap-up

The configured limits are split, never extended. `wrapUp.reserveRequests` (default 1) is part of `maxRequests` and `maxRequestsPerTask`; `reserveTokens` and `reserveMs` are part of the token and wall-clock limits. A segment therefore has at most `maxRequests - reserveRequests` work requests, and the host refuses to start a segment whose remaining task-run budget cannot fund one work request beside the reserve.

When the work allowance is reached — after the current step's tool batch settled, never while a call is in flight — the host ends the work phase, hides every tool the child can currently see, and injects one report request into the child's next step. The request states the real remaining requests, tokens, and seconds, asks only for verified facts (paths, symbols, line positions), the changes made, the checks run and their results, what remains undone, and the recommended next step, and says the tools are gone. The report is the activation's final answer; a completed report is delivered as `answerSource: 'wrap-up'`, while a run that stopped without answering the request keeps its earlier text as `answerSource: 'last-message'`.

A user cancellation, an aborted turn, or a hard host deadline is never extended to obtain a report: the host stops the child and settles the facts it has. When no final answer arrived, the settlement labels the last assistant text as the last visible text with no final conclusion, and an empty answer no longer claims the investigation was delivered. Work, report, and total usage are recorded separately; an in-flight response can still overshoot a token limit, and the record states the overshoot rather than presenting the limit as a hard guarantee.

`delegation.continuation: shared_workspace` selects the alternative settlement; `legacy` (the default) keeps the reserved report above. The alternative reserves no report request, hides no tool, requires no acceptance command, classifies no outcome, and restores no file: the executor stops at its request, token, or wall-clock limit (or on its own), the host disposes it and confirms quiescence, and the parent receives changed paths, measured diff and exported patch, bounded tool facts, any answer, and stop details. Only its legacy fallback prompt carries parent conversation, bounded by `handoff.maxConversation` and `handoff.perConversationChars`. This mode requires the pre-generation trigger and rejects configured `wrapUp`.

### Work intent declaration

When `stages.agentLoop` is enabled, the plugin registers one parent-only system-prompt section. It asks the parent to state, before a group of related tool calls, one short user-facing line:

```text
Work intent: goal <specific problem>; scope <code areas, or "unknown">; expected result <analysis, patch, or verification>; acceptance <check or test, or "unknown">.
```

The rule covers only the next piece of work, not the whole task. The parent updates the intent when new evidence or a work-stage change makes the previous one stale, and writes `"unknown"` instead of inventing a field. The text is task intent, not hidden reasoning, and the parent must not claim completion, passing tests, or a located cause without matching evidence. Subagent sessions (`origin: 'subagent'`) never receive the section, so a delegated child prompt stays child-only.

This is a soft constraint. The host neither verifies that the statement is true nor blocks a tool call that drifts from it. The Decision sees the declaration only on the next Agent Loop step, after the tool batch it announced has already run, so a decision can inform later work but cannot intercept or change an executed call.

### Delegation rules

- A handoff judgment classifies only the next-work intent in `progress.lastAssistantClaim`, not the whole task. It requires `evidence: true`; the Decision sees the intent and candidate models, while the host requires a concrete acceptance command in the declaration before offering a handoff.
- `mode` gates execution: `shadow` records a suggestion, while `apply` runs the selected candidate. `maxPerTask` bounds executions per task run and omitted means no cap, `offerAfterToolBatches` sets the minimum completed batches, `timeoutMs` bounds child execution, `maxRequests` / `maxTokens` bound one segment, `maxRequestsPerTask` / `maxTokensPerTask` bound every segment of one task run, `wrapUp` reserves the final report inside those limits, `handoff` bounds the execution context passed to the child, and `acceptanceTimeoutMs` bounds host verification. Every provider request counts against the request limit, including a failed or aborted attempt, whose reported usage is read from its settlement stream.
- The parent request remains suspended until the candidate finishes, the host computes the changed-file set, and the acceptance command passes or fails. The child works directly in the parent's workspace and receives only the intent, repository path, already changed paths, and acceptance command; it receives no parent history.
- An Agent Loop handoff keeps the changes only when acceptance passes. A failed, errored, cancelled, or timed-out loop execution rolls back only files changed during this segment and returns one developer message with the file list, acceptance output, and takeover instruction. The explicit `request_delegation` tool and the host execution trigger settle what the workspace contains as separate facts: the executor's stop (`completed`, `budget`, `timeout`, `cancelled`, or `error` plus the exact reason), its file changes, its delivered answer and answer source, its settled tool calls with their targets, the work/report usage split, and the acceptance result. `verified` keeps a scoped change that passed acceptance, `partial_unverified` keeps a scoped change that stopped early or failed its check so the parent can read the actual diff and repair it, `read_only_completed` reports a run that produced a real conclusion — including a reserved wrap-up report after a budget cut — and delivers it, `no_change` reports a run that left no file change and produced no final conclusion, and `unsafe_or_unknown` (an out-of-scope file or an unsettled tool call) is archived and rolled back. No file change alone never means "no progress", and a self-report never counts as verification. Request and token budgets stop the child after its response, and one settlement record carries the stop, the delivered answer and its source, the tool evidence, the files, the check result, the handoff statistics, the failure type, and the artifact path. The parent then resumes from that delivery; the artifact tree is an audit attachment, not required reading, and a message about changed files warns that earlier reads are stale.
- The child is caller-owned and private to the host. It is omitted from `list_agents`; `send_message` and ancestor interruption reject its Session id. The parent receives no start notice, handle, or child identity, and only sees the single completion message when its request resumes.
- Delegated child Sessions are marked `origin: 'subagent'` and this plugin performs no routing inside them, so delegation depth is one and cannot recurse. A handoff takes priority over an in-place switch for that step; the parent keeps its own model.
- `auditPath` records the Decision id, run id, candidate, duration, changed paths, and verification result without exposing a child handle. The native `decision.auditPath` record carries `mapped.intent` beside the raw `intent` answer.


### Configuration rules

- `enabled` defaults to `false` and is the master switch. `mode` defaults to `shadow`; `off` performs no native call even while other fields are present.
- `stages.taskStart` defaults to `true`. `stages.agentLoop` defaults to `false`; when enabled, the plugin registers the `agent/resolve-step-model` listener and each proposed step may consult the native service.
- `decision` is required when routing is enabled. It names the service identity used in telemetry, the native model id, the complete System One endpoint, the environment variable holding the bearer credential, and the total client deadline. There is no invented default deadline.
- `maxStateBytes` is required when routing is enabled and bounds the complete native `state` value. The task text is truncated to fit; the other state facts must fit as declared.
- `maxToolSummaryBytes` is required when `stages.agentLoop` is enabled and must be smaller than `maxStateBytes`. It bounds the recent tool-result summary carried in the loop `state`; the newest results are kept.
- `candidates` is the complete allowlist. A candidate is submitted only when its provider route is registered, the provider's advertised model catalog lists its exact `provider`/`model`, its declared input modalities accept `text`, and its configured `effort`, when present, is one the target model declares. Exact-route metadata alone is not evidence of existence: an adapter may answer an unknown id with generic metadata. A candidate outside the list, or one that fails these checks, is never offered.
- `delegation.continuation` selects the settlement: `legacy` (default) reserves a final report and classifies the result; `shared_workspace` reserves nothing and hands the workspace back as recorded facts. The shared mode requires the pre-generation trigger and rejects a configured `wrapUp` at load.
- `effortSelection` and `modelSwitch` default to `shadow` and independently gate their judgment. `off` omits that native question. The global `mode` must also be `apply` for either feature to change the selection.
- `modelSwitchLimits` bounds automatic loop route switches. `maxPerTask` (default 1) is the switch budget for one task run, and a zero budget blocks the first attempt; a switch counts only once its step opens, so a rejected, emptied, or cancelled step never spends budget or starts the cooldown. `cooldownSteps` (default 0) is the number of completed steps that must pass after a counted switch. `reserveTokens` (default 2048) is the system-prompt and output budget added to the target-route estimate when the target window is checked. `oneStep` (default false) makes a candidate selection apply to one step: the next step is reasoned and reported from the Session's first non-candidate baseline, and re-selecting the same candidate while the step already runs on it continues the same episode without spending quota. `escalateOnFailure` (default true, ignored unless `oneStep`) takes a candidate step whose tool batch produced a failed call or a failing test back to that baseline without a native call, recorded as `abstained` with `auto_escalated`.
- `routeFitThreshold`, when configured, adds the companion Noul question and treats probabilities below the threshold as an abstention. Omitting it omits the question; the threshold remains an explicit policy decision rather than an interface fact.
- `evidence` defaults to `false`. When true, the loop state includes the latest assistant text in `progress.lastAssistantClaim` for intent classification and delegation; absent text is `unknown`. Tool outcomes appear only in the bounded `recentToolResults` array: tool name, status, and available error code, command category, path, and test counts. Plans, error counters, budgets, and host execution constraints are omitted. The task and fixed facts share `maxStateBytes`; oversized fixed facts keep the baseline.
- `requireToolBatch` defaults to `false`. When true, a loop step with no completed tool batch keeps its baseline without a native call, so the first routed request follows observed tool evidence rather than the task text alone.
- The credential is read from `process.env[decision.apiKeyEnv]` at call time, never logged, and never written to the Session. The complete endpoint already carries the workspace and region, so no separate WorkspaceId field is guessed.

### Native request and answer mapping

System One sends `model`, `state`, and keyed `questions`. The [aiXdecision route](#aixdecision-handover-pilot) encodes the same checks for the text Decisions endpoint. `effort` is a Choice whose criteria are exactly the baseline model's declared `ReasoningEffortId` values plus `keep_current`. `route` is a Choice whose criteria are `current` plus each submitted candidate id. The optional `route_fit` is a binary check. When the evidence state is enabled, `intent` records the `clear` or `unclear` classification of `progress.lastAssistantClaim`. A missing or malformed answer makes only that judgment unavailable.

| Native result | Effective result |
|---|---|
| `effort` selects a declared effort id | Set that effort on the unchanged route, when both modes are `apply` |
| `effort` selects `keep_current`, or the catalog has no effort options | Abstain; keep the baseline effort |
| `route` selects a submitted candidate id | Use that candidate's configured effort, or the target adapter default, when both modes are `apply` |
| `route` selects `current` | Abstain; keep the baseline route |
| `route_fit` Noul is below the configured threshold | Abstain; keep the baseline route |
| `intent` selects `clear` or `unclear` | Observed as `intent` on the outcome and mapped in the Decision audit; it never changes the selection, starts work, or authorizes a tool |
| `intent` answer is missing, malformed, or outside the two choices | The outcome's `intent` is unavailable; no routing change. The record uses `intent_unavailable` when no other check supplies a rejection code. |
| `handoff` selects `continue` | Abstain; the parent keeps the declared segment |
| `handoff` selects a submitted `delegate:<candidate>` option | Suspend the parent and execute the declared segment in the shared workspace when both modes are `apply` and the child runtime is available |
| `handoff` names an option the host no longer offers | Unavailable; record the reason and keep the parent on its own work |
| `execution` selects `strong` | Keep the work with the parent: it generates and runs the next step normally, or executes the pending batch at a tool boundary |
| `execution` selects `cheap` | Suspend the parent and run the configured executor on the current task state; at a generation boundary no parent request is sent for that step, and one host settlement becomes the step's only new input |
| `execution` names a label the host did not submit, or the answer is missing or malformed | Fault fallback; the parent keeps its work. The record distinguishes this from a valid `strong` answer |
| Missing answer, wrong type, unsubmitted choice, extra or unknown candidate | That judgment is unavailable and is not applied |
| HTTP error, timeout, missing credential, oversized fixed state | Unavailable; keep the baseline |
| External cancellation | Reject the task-start flow; no Agent and no first main-model request |

A route switch discards an effort answer that described the previous route. The target uses its own configured effort or the adapter default; the baseline effort is never carried across.

The `execution` judgment answers one question over exactly two criteria, `strong` and `cheap`. The native choice is the only accepted answer: the host reads no probability, applies no threshold, and never overrides the answer with one. The question asks which executor is expected to hold quality at lower total cost under the supplied evidence, names the complexity, context, handoff, verification, and redo costs to weigh, states that a null or unknown field is a fact the host could not observe, and states that neither executor was measured.

During the Agent Loop, the same answer mapping applies with two differences: an effort is applied only to the step's current provider and model, and only when both the global mode and `effortSelection` are `apply` and the chosen effort is one that model declares. A `route` answer applies only when both the global mode and `modelSwitch` are `apply`, the suggestion names a submitted same-provider candidate, and every switch check below passes. A blocked or cross-provider suggestion remains a diagnostic suggestion or an unavailable reason in the telemetry record. The loop record also carries its `step` and a structured `diagnostics` list: each enabled judgment contributes a suggested option id, an abstention, or a rejection reason such as `unknown_candidate`. A blocked route records its reason (`cross_provider_shadow`, `modality_unknown`, `modality_incompatible`, `input_modality_incompatible`, `context_unknown`, `context_insufficient`, `tools_incompatible`, `tools_incomplete`, `switch_quota_exhausted`, `switch_cooldown`, `timeout`, or `target_prepare_failed`) on the route diagnostic. This keeps an applied effort and a simultaneous route suggestion separately queryable without persisting the raw native answer.

### Agent Loop integration

The plugin registers one `agent/resolve-step-model` waterfall listener. The Agent Loop calls it after claiming the step's input and before resolving tools, assembling the prompt, preparing the call, or logging `request/header`; the returned selection is used for all four. The listener asks the native service once per proposed step: retries inside the same step reuse the resolved selection without another call.

A loop Decision runs after the previous tool batch has settled and before the parent's next model request. With the evidence state enabled it reads `progress.lastAssistantClaim`, so the intent judgment sees the line the assistant declared before that executed batch and can inform the next decision. The experiment never intercepts, rewinds, or changes an executed tool batch, and it does not prove the parent acted on the declared intent.

A recorded manual selection (`agent.model.selectionSource() === 'manual'`) disables this loop lookup: the step keeps the user's locked route and effort, and the plugin makes no native call or record. Selecting a different value, or explicitly releasing the lock to automatic, is the user's action and is never written by the plugin.

A delegated child Session is not routed: `session.header.origin === 'subagent'` keeps its baseline and makes no native call, so this policy cannot recurse. The parent's handoff decision, candidate model, duration, changed paths, and acceptance result are recorded in the optional JSONL audit and in the parent's Decision diagnostics under `check: 'handoff'`. The parent sees one developer message after host execution and verification finish.

An applied route switch returns the target selection to the loop, so the step resolves tools, assembles the prompt, runs the compaction target check, prepares the call, and logs `request/header` from it. Before applying, the plugin checks the target and the request the step is about to send: a submitted same-provider candidate whose step quota and cooldown are unused, a successful target `prepareCall` whose prepared generation must declare `text` and, when the claimed input or the history to be sent carries a live image occurrence, `image` (an offloaded image already travels as placeholder text and constrains nothing), a disclosed context window the target route estimates to hold the measured history, the target's tool declarations, the claimed input, and `reserveTokens`, and a target tool set that activates every tool the current route would for this step. Resolving the target tool set alone is not proof of capability; a condition that cannot be verified keeps the current route with its reason. The whole precheck shares the step Decision's deadline and cancellation: a wait that outlives the deadline records `timeout` and continues with the effective selection, a caller cancellation keeps its original reason and sends no request for the step, and a result that arrives after either is released without changing the route. After every precheck settles, the plugin re-confirms the Session identity and the manual-selection revision: a reselection made during the wait wins, and the stale suggestion is neither applied nor counted against the quota, while its reported usage stays recorded. A switch uses the target's configured effort or adapter default and never carries the previous route's effort answer. The plugin's precheck `prepareCall` is a capability check, not proof that the actual request can be prepared: the plugin retains the same Decision deadline past the hook return, and the loop uses it through `agent/step-model-admission` to resolve the final `agent/request` config and bind the adopted target, still before tools, prompt, `agent/pre-step`, `step/start`, input admission, or any request. The loop releases that deadline when admission settles (prepared, reselected, cancelled, timed out, failed, or stale), and the plugin also clears it on `step/start`, `turn/end`, and Agent disposal. After the admission preparation settles, the plugin re-reads the Session identity and manual-selection revision; a manual reselect discards the prepared call, re-derives `agent/request` for the new selection, and prepares it under the same budget. A budget that expires during admission reverts to the effective baseline route and re-derives its config under the turn signal, so the expired routing budget cannot block the step. If the admission preparation fails, the loop asks the plugin for a safe fallback; the plugin reverts its own applied switch to the baseline route, keeps an independent effort answer on that route, records the route as `abstained` with `target_prepare_failed`, spends no switch quota, and the step continues on the baseline with tools, prompt, and `request/header` resolved for that model. The revert is consumed once, a reselection made while the target prepared wins, and a failure after dispatch is never retried on another route. Cross-provider suggestions stay diagnostic. The Decision blocking time is settled when admission ends (prepared, timed out, failed back to the baseline, or cancelled), not when the hook returns, so it includes every target precheck and the real admission preparation wait measured from the same start; a fallback preparation, generation, or tool work after that point is task time, and the value feeds the task run's `agent_loop` blocking aggregate exactly once. A switch spends the task run's quota and starts its cooldown only after its step opens; a step that is rejected, emptied, or cancelled never spends either.

Task-start state contains only the stage, task text, and baseline provider/model/effort. Candidates are defined once in the route criteria. Loop state adds a bounded `recentToolResults` array. Enabling `evidence` adds `progress.lastAssistantClaim`; available delegation adds repository and already changed paths. One-step switching also includes the previous route when applicable and the restore scope. Missing assistant text is `unknown`; no observed tool outcomes gives an empty array, and a summary budget below two bytes omits the array. Tool bodies, arguments, attachments, plans, error counters, policy budgets, and host constraints are excluded.

The Agent Loop hook changes one step only. It never appends `model/selection`, so the owner's selection history remains a user action; the step's selection reaches the provider request and the durable `request/header`.

An applied delegation runs inside this hook, so the step's tools, prompt assembly, admission, and request all happen after host execution and verification settle. The host appends exactly one completion message before the hook returns, so the resumed request carries the result and stale-file warning.

### Headless integration

For a fresh headless task the runner generates the Session identity first, captures the acceptance time, and calls `resolveTaskStart()` before `agents.create()`. The returned complete selection becomes `agentOptions`. After creation the runner binds the outcome to the Agent for the later Agent Loop integration, records the early `task/telemetry` acceptance time, and appends the `decision/telemetry` record to that Session. A resumed `--session-id` run is not a task start and performs no routing. A disabled or fallback outcome is still bound so the same first request is not classified twice later.

The task-run id is `turn:1` for a fresh Session. The decision record's `provider` and `model` name the Decision route, not the execution route; its `usageStatus` is `reported` only when the native response supplied `usage.input_tokens`, and every other usage bucket stays absent.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin is a function plugin that creates one `DecisionRoutingService`. Routing policy is validated once at load; native decoding and candidate lookup are pure functions of the configured policy and the LLM service.

| Source | Contents |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin exports, context augmentation, service construction |
| [`src/config.ts`](src/config.ts) | Schemastery config, cross-field validation, explicit resource budgets |
| [`src/alibaba.ts`](src/alibaba.ts) | Native request types, response schemas, HTTP deadline handling, state bounding |
| [`src/catalog.ts`](src/catalog.ts) | Exact-route capability lookup and candidate filtering |
| [`src/service.ts`](src/service.ts) | Mode policy, answer mapping, telemetry, one-shot task-start binding, loop-step decisions, host execution routing at both triggers |
| [`src/execution.ts`](src/execution.ts) | Execution labels, the three-part Decision state, identity anonymization and redaction, the fixed two-label question, answer mapping, the cheap package, and the state digest |
| [`src/handoff.ts`](src/handoff.ts) | Deterministic, bounded execution-context handoff from the parent Session and earlier cheap answers |
| [`src/pre-step.ts`](src/pre-step.ts) | The `agent/pre-step` listener that asks before the parent's next request and hands one settlement to the resumed step |
| [`src/auto.ts`](src/auto.ts) | The optional legacy `tools/pre-execute` listener that turns one parent response into one judged batch, and the handoff denial |
| [`src/prompt.ts`](src/prompt.ts) | Parent-only work-intent system-prompt section and its allocated order |
| [`tests/`](tests/) | Native decoding, routing policy, headless unit integration, real Loader composition, real Agent Loop execution routing |

The client combines the caller's lifecycle signal with one plugin-owned deadline whose timer is deliberately referenced. That timer keeps a headless process alive while capability lookups, the native request, and its response body share the configured budget, and it is cleared on success, fallback, failure, and cancellation. Baseline and candidate capability lookups and provider listings are raced against that signal, so an adapter that ignores it cannot stall the decision; an abandoned lookup that settles later cannot change the returned outcome or surface an unhandled rejection. External cancellation is checked before the deadline, so a host cancellation is never reported as a timeout. HTTP failures retain the status, service code, message, and request id where the service supplied them; the request body and credential are never copied into an error.

The service maps answers per judgment. `route_fit` is a companion gate, not an independent judgment: an unusable Noul answer makes the route judgment unavailable, while an unusable effort answer does not discard a route answer. `intent` is a separate observation: a usable answer becomes `clear` or `unclear` on the outcome and in the native audit's `mapped` record, while a missing, malformed, or unsubmitted answer becomes `unavailable` and the record uses `intent_unavailable` when no other check supplies a rejection code; it never becomes a suggestion or an applied action. Mode policy is applied after mapping: the global mode and the feature mode must both be `apply`, and a route switch suppresses the baseline effort answer.

`boundedState` truncates only the task text until the serialized state fits `maxStateBytes`; for the task-start and loop states it returns no state when the fixed facts alone exceed the budget, and the outcome becomes a fallback without a native call. The execution state has its own builder: it bounds the reasoning text first and only then reduces per-entry path detail, so an execution judgment is never cancelled for size. `DecisionTelemetryRecord`s are built by the service but appended only after the owning Session exists; the headless runner owns that append through `recordTaskStart()` and `recordDecisionTelemetry()`. The service retains the outcome in a private `WeakMap` keyed by Agent, and `claimTaskStart()` deletes it so the first loop step consumes it once.

Loop records are staged until the step's outcome is known. The service observes `step/start` and `turn/end`, and appends the staged `decision/telemetry` record on the next microtask because Session events publish synchronously. A rejected or emptied step records an unavailable result; a committed step keeps the computed applied, shadow, abstained, or unavailable outcome. The service never appends during the Session publication that triggered it.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Token meter](../../llm/token-meter/README.md) — the task-timing and Decision telemetry records this plugin feeds.
- [LLM service](../../llm/llm/README.md) — exact-route capability lookup and the execution adapters a candidate must resolve through.
- [Headless bundle](../../bundle/headless/README.md) — the one-shot runner that resolves the task-start selection.
- [Agent runtime](../../core/agent/README.md) — `ModelSelection` and the Agent options the final selection populates.

<a id="model-experience"></a>
## Model Experience

### Decision request

#### What the model sees

Decision reads the task, baseline model, bounded tool outcomes, and optional assistant statement and delegation paths. Candidate identity, effort, and any configured description appear in the relevant question criteria. Questions distinguish task start from the next loop step and reference only supplied context. Assistant text is an unverified statement from before observed tool results; insufficient information keeps the current selection. Enabled evidence still submits intent classification; delegation submits handoff only when offered by the host.

#### Token effect

One extra native call for a routed task start, and one per admitted Agent Loop step that follows tool work. Alibaba reports only `usage.input_tokens`; output length is zero and every cache, total, and reasoning bucket stays absent. The plugin never fills a missing bucket with zero.

#### KV Cache effect

None on the main request prefix. A route or effort change selects a different execution route for the request; it does not add, remove, or rewrite any message.

### Execution request

#### What the model sees

The main model sees its normal assembled prompt and tools. When the Agent Loop stage is enabled, the parent prompt also carries the work-intent rule described above; a delegated child session never receives it. Decision text, probabilities, and answer reasons never enter the Session history or the request. Only the final `provider`, `model`, and optional `reasoningEffort` change, and the durable `request/header` records exactly what the adapter received.

#### Token effect

No added prompt or output tokens from routing itself. A switched route or effort bills under the actual execution model reported by that request.

#### KV Cache effect

A switched model or effort may miss the previous route's cache; the Session log and prompt prefix are unchanged. A shadow decision changes neither.

### Execution-label decision

#### What the model sees

The Decision reads three facts and one fixed question. The facts are the running executor label (`strong` or `cheap`), the reasoning text of the latest completed parent response (`null` when that response stated none, cut deterministically at both ends with one marker that states how many characters it shows), and the tool metadata: the most recently settled batch and any calls genuinely waiting to run (empty at a generation boundary), each entry carrying only its tool name, declared path (`path` for one, `paths` for several, absent when none), declared structured subcommand, and status. Arguments, patches, file bodies, shell scripts, command text, call ids, digests, results, task packages, objectives, scopes, acceptance entries, and budgets never enter the state. The question is separate and fixed: it asks which executor should carry out the next segment of work at the lower total cost at held quality, names the handoff, verification, and rework it must weigh, treats a missing field as information the request does not have, prefers neither label, and states that nothing was measured. Every known provider, model, and candidate identifier inside the reasoning or a path is replaced with `[executor]`, and no selection, credential, endpoint, host configuration object, or raw routing log is serialized. An identity that is itself ordinary prose is the limit of this replacement, not a claim that wording cannot reveal capability. The parent model sees no routing rule in this mode: the automatic trigger adds no system-prompt section and no tool. At a generation boundary its only new model-visible input is the settlement handed to the resumed step; at a tool boundary it is the settlement returned as each call's result.

#### Token effect

One native call per judged segment, bounded by `execution.maxDecisionsPerTask`; the native service reports only `usage.input_tokens`. A `cheap` segment bills its own child Session and is not part of the parent's context.

#### KV Cache effect

None on the parent prefix from the judgment itself. A `cheap` settlement changes what the following request carries, so that request diverges there: at a generation boundary the settlement is one added user message claimed for the step, and at a tool boundary it replaces the pending calls' results.

### Delegated child request

#### What the model sees

A successful automatic package gives the child the short goal, entry paths, repository path, changed files, fixed instructions, and budget. Enabling evidence selection adds the original task and bounded excerpts of selected tool results. Failure or a disabled package retains the legacy bounded execution context; explicit `request_delegation` retains its existing package. The parent receives no child identity or progress notice.

#### Token effect

An enabled automatic package costs one parent-route request at the lowest supported reasoning effort with at most 512 output tokens, including reasoning, before child execution. It preserves the assembled system messages, tools, tool history, and pending step input, then appends the package request as the final user message. This private call writes no parent Session events and executes no tool calls returned by the model. Opt-in evidence selection costs one extra native Decision call when candidates fit. The child pays for its package and own Session under the candidate model. Legacy fallback carries up to `delegation.handoff.maxChars` of context. Legacy settlement reserves a report request; shared-workspace settlement does not. The child delivery enters the parent as one settlement.

#### KV Cache effect

The child starts without a parent prefix and cannot reuse the parent cache. The private package call preserves the normal parent request's system, tool declarations, and message prefix; only its final package instruction is appended. Actual cache hits depend on the provider. The parent’s subsequent request adds the settlement without logging the private package call. An Agent implementation without a pre-step request preview uses the legacy fallback.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Cross-provider loop switching stays shadow.** `modelSwitch: apply` switches only to a same-provider candidate that passes every check; a cross-provider suggestion remains diagnostic. A same-provider target that cannot prepare its actual request reverts to the baseline once before dispatch; a target that fails after dispatch is not replayed on the previous route.
- **Work intent is a soft constraint.** The host does not verify that the declared intent is accurate, block a tool call that drifts from it, or prove that the parent followed it. The Decision reads the declaration on the next step, after the announced tool batch has already executed; this experiment does not intercept or change executed calls.
- **Work intent remains a soft constraint.** The host does not prove the candidate stayed within the declared scope. It snapshots files outside volatile directories, runs the declared acceptance command, and restores the changed-file set if verification fails.
- **Delegation requires a route that carries developer messages.** The single result is a `developer/message` event. A route that does not declare `toolUpdate` removes developer messages from its request, so the parent will not see the result even though it is in the Session log.
- **Delegation evidence is mixed.** In the 2026-11-23 engineering trial, one calibration task saved 27% priced cost with zero tool errors, while a held-out CSV task cost 28% more and took four times longer because the small child needed 18 steps. Keep `delegation.mode: shadow` unless the deployment has evidence that its small model can finish the specific prepared subtask.
- **Same-session switching evidence is positive but small.** On two held-out tasks the gated evidence policy passed with 58% lower cost on one and 27.6% lower on the calibration task; latency improved on one held-out task and doubled on the calibration task. Sample size is too small for a default-on claim.
- **No retry policy.** 429, 5xx, and server timeouts fall back to the baseline; only the client deadline and external cancellation were captured as fixtures in stage 0. A deployment must not treat the current fallback as a rate-limit policy.
- **Web first prompts are not wired.** Only the headless fresh-task entry calls `resolveTaskStart()` in this version; other hosts rely on the Agent Loop listener.
- **The route-fit threshold is undecided.** No default threshold is shipped; the Noul question exists only when a deployment configures one.
- **Only `usage.input_tokens` is covered.** Alibaba returned no `output_tokens`, cache, total, or reasoning buckets; the record keeps them absent rather than zero.
- **Candidate context and tool compatibility are not fully checked at task start.** The catalog checks advertised provider/model membership, declared text modalities, and the configured target effort. Tools and prompt assembly are resolved after the selection, so a route that later fails those checks remains a task-start risk; cross-provider switching therefore stays a later evaluation item.
- **The complete native answer is not persisted.** Only the outcome, rejection code, usage status, timing, Agent Loop step, and structured per-check diagnostics (option id, status, or reason) reach the Session. Raw answers, tool arguments, and tool output bodies are deliberately excluded.
- **Endpoint composition is operator-owned.** The plugin requires the complete workspace-scoped URL and does not infer a region or workspace from a key.
- **Tool evidence is metadata only.** Execution state carries the running label, the producing response’s reasoning, and each call’s name, path, operation, and status. Result bodies and task text stay outside Decision input; only the legacy handoff copies them to the child. A recorded status describes an observation, not a verified outcome.
- **A package can omit needed context.** The parent supplies only an outcome and entry paths; the executor must read current files. Package failure copies the bounded legacy handoff, which can include irrelevant results or omit useful ones. The audit distinguishes these paths.
- **The report request is a real model request.** `wrapUp.reserveRequests` is taken out of the segment's own `maxRequests`, so a normal segment has one fewer work request than the configured total. The report also bills tokens and wall clock. The reserve is not free capacity, and a model that ignores the instruction to stop spends the reserve without producing a conclusion.
- **The tools are hidden by a scope restriction, not by the request schema alone.** The host denies the child every globally registered tool for the report step, so a later `read`, `edit`, or background job cannot start. A tool registered in the child's own scope would remain visible to that child; shipped compositions do not do this.
- **Work is never extended for a report.** A cancellation, an aborted turn, or the hard deadline settles immediately. The report reserve is only available while the run is still healthy.
- **The automatic trigger judges once per boundary.** With the default `pre_generation` trigger the host asks from `agent/pre-step` once per Agent Loop step, after tools and prompt assembly and before request admission, so it judges work the parent has not generated yet. With the legacy `tool_batch` trigger it asks when a parent response's declared batch first dispatches, and that one judgment covers the whole batch the response declared. A nested dispatch and a delegated child Session keep their own call/result pairing and are never routed.
- **An automatic segment has no acceptance unless the parent stated one.** The host reuses an acceptance command only when the parent's own visible text declared one. Otherwise the settlement can be at most `partial_unverified`, because the host can verify only that changes stayed inside the allowed paths and that every tool call settled.
- **Oversized pending arguments never enter the Decision state.** Arguments stay in the host: the cheap package carries a deterministic head-and-tail excerpt that states how many bytes it omitted, the complete byte length, and a digest of the complete arguments. The state itself carries only name, path, operation, and status, so a large body cannot crowd out the metadata. The cheap package labels a truncated operation as an excerpt and tells the executor to read the target before writing, so an excerpt is never presented as a complete patch or command.
- **A batch that names no repository path keeps the whole repository in scope.** The host does not invent a narrower scope for the executor, and the settlement still refuses paths outside the repository root.
- **Anonymization is structural and textual, not stylistic.** Provider, model, and candidate identifiers are replaced in every state string, and no selection field is serialized. A bare effort value such as `high` is left in prose because it is an ordinary word, and wording, style, or capability clues in the evidence remain a signal the host does not remove.
- **The automatic trigger is not yet measured.** These tests use scripted models and the real Agent Loop only; no token, cost, latency, or quality saving is established for this mode.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The stage 0 fixtures captured on 2026-11-20 are copied under [`tests/fixtures/`](tests/fixtures/) from the outer implementation plan and replay the native success, keep-current, no-fit, 400, and 401 responses. The composition test boots the shipped `headless` profile through the real Loader, replaces only the execution adapter and the Decision endpoint, and asserts the adapter route, the durable request header, the Decision telemetry, and the no-call/no-request cancellation path. The plugin is experimental and is absent from shipped profiles.

</details>
