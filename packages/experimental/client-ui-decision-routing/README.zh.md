---
description: "实验性 Decision 路由插件的插件页界面：运行中可改的四个开关，以及跨 Session 汇总 Decision 与各模型消耗的用量页签。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-decision-routing

[English](README.md) | 中文

## 概述

提供 `@deepseek-ai/dsh-decision-routing` 的浏览器端部分。当 Host 提供该行的配置命名空间时，插件页会出现编辑插件实时读取的四个开关（`enabled`、`mode`、`evidence`、`requireToolBatch`）的表单；同时出现一个用量页签，汇总各根 Session 的 Decision 记录与各模型 token 账目。两个界面都只读取 Host 数据；本包不注册工具、提示词段落或会话事件。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

挂到已经提供 `slots`、`locale`、`configForms`、`remote` 与 `remote.session` 的浏览器组合里。它贡献一个 `plugins.row.config` 页面和一个 `plugins.tab` 条目，自身没有配置字段。

### 何时选择它

当 profile 挂了 `@deepseek-ai/dsh-decision-routing`，并且读者需要改它的开关或核查路由花掉了多少时选择它。开关本身就属于该行的配置，因此本页面只是通过 Host 表单编辑它们；不挂本页面的 profile 仍可在 `cordis.yml` 里配置这些值。

### 最小配置

```yaml
- id: client-ui-decision-routing
  name: '@deepseek-ai/dsh-client-ui-decision-routing'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`DecisionRoutingForm` 在 Host 提供的行配置表单上暂存编辑：页面上的保存按钮提交，而这四个字段是 volatile 的，因此保存后的值会以实时引用的形式到达插件，并在下一次 Decision 调用时生效，无需重新加载。页面通过 `configForms.whileServed` 注册，因此只在 Host 提供 `decision-routing` 命名空间时出现。

用量页签通过 `remote.session.list` 列出根 Session，对每个 Session 读一次 `remote.session.conversationTelemetry`，再用 `buildDashboard` 归约这些结果。每个数字都来自持久记录：Decision 行带自己的 provider、model、已上报用量和阻塞时间，模型行带各 provider 实际上报的 token。读不到日志的 Session 只被计数并跳过，不会让整个页签失败。

| 文件 | 职责 |
| --- | --- |
| `src/client/decision-routing-form.ts` | 在该行 volatile 开关上的暂存编辑 |
| `src/client/DecisionRoutingCard.tsx` | 插件行内渲染的配置页 |
| `src/client/usage-source.ts` | Session 列表读取与逐 Session 遥测读取 |
| `src/client/usage-model.ts` | 页签的 Decision、模型与耗时归约 |
| `src/client/DecisionUsageTab.tsx` | 范围控件、读取进度与两张表 |
| `src/client/locales.ts` | 页面与页签的词典 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`@deepseek-ai/dsh-decision-routing`](../decision-routing/README.zh.md) —— 这些界面所读取的配置与遥测都由该插件产生。
- [`@deepseek-ai/dsh-client-ui-plugin-manager`](../../client/ui-plugin-manager/README.zh.md) —— 提供行页面与页签槽位的插件页。
- [`@deepseek-ai/dsh-token-meter`](../../llm/token-meter/README.zh.md) —— 页签归约所用的会话遥测类型。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过该行配置携带的开关：保存一个开关会改变 decision-routing 插件的下一次调用，所有模型可见的效果都由该插件负责。

#### KV Cache effect

无影响。本包只提交配置值并读取遥测，从不构造模型请求，也不修改提示词。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **没有随产品发布挂载。** 按规则默认产品不挂载实验性包，目前也没有 profile 挂载这一对包；需要由 profile 显式添加该行。
- **用量页签按顺序读取 Session。** 每次读取返回该 Session 完整的会话遥测，因此在历史很长的档案上打开页签会逐个等待最新的根 Session，并显示进度。分页与 Host 侧聚合尚未实现。
- **只列出最新的 25 个根 Session。** 子 Session 已由 Host 返回的遥测折叠进其根 Session，因此单 Session 范围只列出根 Session，更早的根 Session 无法选择。
- **汇总只依据已上报用量。** 原生响应未上报用量的 Decision 调用记为一次调用、token 为零；缺少 provider 总计的模型行由各部分相加得到；页签从不估算。
- **还没有自动化覆盖。** 本包未带单元测试或录制会话测试。`usage-model.ts` 与 `decision-routing-form.ts` 是纯函数式的、可测试的；该包离开实验状态时必须同时补上录制会话场景。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景——点击展开</summary>

页面与页签属于同一个包，因为它们共用同一个词典命名空间，并且交付到同一个插件页。放在一起也让 profile 能用一行同时挂载或去掉这两个界面。

</details>

**运行时不变式：** 不发布 companion。每个显示值都来自 Host Remote 的回答，因此独立的观察只会重复该远程读取，而无法断言一种不同的关系。
