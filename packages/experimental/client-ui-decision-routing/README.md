---
description: "Plugins page surfaces for the experimental Decision routing plugin: its live configuration switches and a usage tab that aggregates Decision and per-model consumption across Sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-decision-routing

English | [中文](README.zh.md)

## Summary

Adds the browser half of `@deepseek-ai/dsh-decision-routing`. While the Host serves the row's configuration namespace, the Plugins page gains a form for the four switches the plugin reads live — `enabled`, `mode`, `evidence`, and `requireToolBatch` — and a usage tab that aggregates each root Session's Decision records and per-model token ledger. Both surfaces read Host data; the package registers no tool, prompt section, or Session event.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount it in a browser composition that already provides `slots`, `locale`, `configForms`, `remote`, and `remote.session`. It contributes one `plugins.row.config` page and one `plugins.tab` entry, and it has no configuration fields of its own.

### When to choose it

Choose it when the profile mounts `@deepseek-ai/dsh-decision-routing` and a reader needs to flip its switches or audit what routing spent. The switches already exist in the row's configuration, so the page only edits them through the Host form; a profile that omits this page keeps configuring them through `cordis.yml`.

### Minimal configuration

```yaml
- id: client-ui-decision-routing
  name: '@deepseek-ai/dsh-client-ui-decision-routing'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`DecisionRoutingForm` stages edits over the row's Host-backed configuration form: the page's save button submits them, and because the four fields are volatile, a saved value reaches the plugin as a live reference and applies to the next Decision call without a reload. The page registers through `configForms.whileServed`, so it appears only while the Host serves the `decision-routing` namespace.

The usage tab lists root Sessions through `remote.session.list`, reads `remote.session.conversationTelemetry` once per Session, and reduces the answers in `buildDashboard`. Every number comes from a durable record: a Decision row carries its provider, model, reported usage, and blocking time, while a model row carries the tokens its provider reported. A Session whose log cannot be read is counted and skipped instead of failing the whole tab.

| File | Responsibility |
| --- | --- |
| `src/client/decision-routing-form.ts` | Staged edits over the row's volatile switches |
| `src/client/DecisionRoutingCard.tsx` | The configuration page rendered inside the Plugins row |
| `src/client/usage-source.ts` | Session listing and per-Session telemetry reads |
| `src/client/usage-model.ts` | Decision, model, and timing aggregation for the tab |
| `src/client/DecisionUsageTab.tsx` | Scope controls, read progress, and the two tables |
| `src/client/locales.ts` | Dictionaries for the page and the tab |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@deepseek-ai/dsh-decision-routing`](../decision-routing/README.md) — the plugin whose configuration and telemetry these surfaces read.
- [`@deepseek-ai/dsh-client-ui-plugin-manager`](../../client/ui-plugin-manager/README.md) — the Plugins page that supplies the row page and tab slots.
- [`@deepseek-ai/dsh-token-meter`](../../llm/token-meter/README.md) — the conversation telemetry types the tab reduces.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the switches the row's configuration carries: saving one changes the decision-routing plugin's next call, and that plugin owns every model-visible effect.

#### KV Cache effect

No effect. The package submits configuration values and reads telemetry; it never constructs a model request or mutates a prompt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Not mounted by any shipped bundle.** No default product mounts an experimental package by rule, and no profile mounts this pair yet; a profile adds the row explicitly.
- **The usage tab reads Sessions in sequence.** Each read returns that Session's complete conversation telemetry, so opening the tab over a long history waits for the newest root Sessions one at a time, with progress shown. Paging and a Host-side aggregate are not implemented.
- **Only the newest 25 root Sessions are offered.** Child Sessions are folded into their root by the telemetry the Host returns, so the single-Session scope lists roots only and older roots stay out of reach.
- **Aggregates follow reported usage.** A Decision call whose native response reported no usage counts as a call with zero tokens, and a model row without a provider total is summed from its parts; the tab never estimates.
- **No automated coverage yet.** The package ships without unit or recorded-session tests. `usage-model.ts` and `decision-routing-form.ts` are pure and testable, and a recorded-session scenario must accompany promotion out of experimental status.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The page and the tab are one package because they share a dictionary namespace and ship to the same Plugins page. Keeping them together also lets a profile mount or drop both surfaces with one row.

</details>

**Runtime invariant:** No companion is published. Every displayed value derives from a Host Remote answer, so an independent observation would restate the remote read rather than assert a distinct relationship.
