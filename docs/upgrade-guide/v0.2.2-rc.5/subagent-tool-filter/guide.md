---
kind: upgrade-guide
description: "Subagent providers must declare toolFilter support in SubagentCapabilities."
---

# Subagent providers declare tool restriction support

English | [中文](guide.zh.md)

## Change

`SubagentCapabilities` requires a `toolFilter` boolean. Custom providers that construct this published interface must add it. `SubagentStartRequest.toolFilter` is optional; a requested restriction now rejects with `UNSUPPORTED_CAPABILITY` before startup when the provider does not support it. In-process children persist and apply the restriction at creation and cold resume. Omitting the request field preserves inherited tools.

## Migration

1. Add `toolFilter: false` to custom provider capability declarations unless the backend actually applies the supplied `ToolRestriction` to the child's tools. Declare true only when that enforcement is implemented.
2. Recompile provider implementations and consumers of `SubagentCapabilities`. Call `startActivation()` with a restricted tool set and verify unsupported providers reject before their start operation runs.
3. For supported local providers, verify both the first request and a cold-resumed request expose only the permitted tools. See the [subagent README](../../../../packages/subagent/subagent/README.md).
