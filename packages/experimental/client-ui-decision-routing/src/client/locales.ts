/** Locale bundles for the Decision routing configuration page. */

/** Locale namespace of this page. */
export const NS = 'decisionRoutingSettings'

/** Locale keys the page renders. */
export type DecisionRoutingLocaleKey =
  | 'summary' | 'enabled' | 'enabledHint' | 'mode' | 'modeHint' | 'invalidMode'
  | 'evidence' | 'evidenceHint' | 'requireToolBatch' | 'requireToolBatchHint'
  | 'overridden' | 'reset' | 'readOnly' | 'unavailable' | 'save' | 'saving' | 'saveFailed'
  | 'usageTabLabel' | 'usageTitle' | 'usageDescription' | 'usageScope' | 'usageScopeAll' | 'usageScopeOne'
  | 'usageSession' | 'usageSessionPlaceholder' | 'usageRefresh' | 'usageLoading' | 'usageIdle'
  | 'usageSummary' | 'usageDecisionTitle' | 'usageDecisionEmpty' | 'usageOutcomes' | 'usageStages'
  | 'usageModelsTitle' | 'usageModelsEmpty' | 'usageTiming' | 'usageModel' | 'usageCalls'
  | 'usageInput' | 'usageOutput' | 'usageCacheRead' | 'usageTotal' | 'usageAttempts' | 'usageShare'
  | 'usageAvgBlocking' | 'usageMaxBlocking' | 'usageSkipped'

/** English copy. */
export const en: Record<DecisionRoutingLocaleKey, string> = {
  summary: 'Enable routing and choose shadow or apply mode.',
  enabled: 'Enable decision routing',
  enabledHint: 'Turn the routing service on for this profile.',
  mode: 'Mode',
  modeHint: 'off: no Decision call; shadow: record suggestions; apply: change the model route.',
  invalidMode: 'Enter off, shadow, or apply.',
  evidence: 'Include assistant intent',
  evidenceHint: 'Send the latest assistant statement to the Decision service for intent classification.',
  requireToolBatch: 'Require observed tools',
  requireToolBatchHint: 'Only ask the Decision service after a completed tool batch in an Agent Loop step.',
  overridden: 'Overridden',
  reset: 'Reset to default',
  readOnly: 'This deployment stores settings read-only.',
  unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
  save: 'Save',
  saving: 'Saving…',
  saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
  usageTabLabel: 'Usage',
  usageTitle: 'Model consumption',
  usageDescription: 'Token usage per provider/model, the Decision service\'s own calls, and how long routing blocked the task.',
  usageScope: 'Scope',
  usageScopeAll: 'All sessions',
  usageScopeOne: 'One session',
  usageSession: 'Session',
  usageSessionPlaceholder: 'Choose a session',
  usageRefresh: 'Refresh',
  usageLoading: 'Reading usage…',
  usageIdle: 'Choose a scope to read usage.',
  usageSummary: '{sessions} sessions · {calls} Decision calls · {blocking} blocked by routing',
  usageDecisionTitle: 'Decision service',
  usageDecisionEmpty: 'No Decision call is recorded in these sessions yet.',
  usageOutcomes: 'shadow {shadow} · applied {applied} · abstained {abstained} · unavailable {unavailable}',
  usageStages: 'task start {taskStart} · agent loop {agentLoop}',
  usageModelsTitle: 'Execution models',
  usageModelsEmpty: 'No model usage is recorded in these sessions yet.',
  usageTiming: '{runs} task runs · {elapsed} elapsed · {blocking} Decision blocking',
  usageModel: 'Model',
  usageCalls: 'Calls',
  usageInput: 'Input',
  usageOutput: 'Output',
  usageCacheRead: 'Cache read',
  usageTotal: 'Total',
  usageAttempts: 'Attempts',
  usageShare: 'Share',
  usageAvgBlocking: 'Avg blocking',
  usageMaxBlocking: 'Slowest',
  usageSkipped: '{count} sessions could not be read and were skipped.',
}

/** Simplified Chinese copy. */
export const zh: Record<DecisionRoutingLocaleKey, string> = {
  summary: '启用路由并选择 shadow 或 apply 模式。',
  enabled: '启用决策路由',
  enabledHint: '在此 profile 中开启路由服务。',
  mode: '模式',
  modeHint: 'off：不调用 Decision；shadow：只记录建议；apply：实际切换模型路线。',
  invalidMode: '请填写 off、shadow 或 apply。',
  evidence: '包含助手意图',
  evidenceHint: '把最新的助手陈述发送给 Decision 服务做意图分类。',
  requireToolBatch: '要求已有工具结果',
  requireToolBatchHint: 'Agent 循环步骤只有在完成一批工具调用后才询问 Decision 服务。',
  overridden: '已覆盖',
  reset: '恢复默认',
  readOnly: '本部署的设置为只读。',
  unavailable: '该插件当前未加载，暂时无法配置。',
  save: '保存',
  saving: '保存中…',
  saveFailed: '本部署没有接受这些值，已保留供你修改。',
  usageTabLabel: '用量',
  usageTitle: '模型消耗',
  usageDescription: '按 provider/model 统计的 token 消耗、Decision 服务自身的调用，以及路由阻塞任务的时间。',
  usageScope: '统计范围',
  usageScopeAll: '全部会话',
  usageScopeOne: '单个会话',
  usageSession: '会话',
  usageSessionPlaceholder: '选择会话',
  usageRefresh: '刷新',
  usageLoading: '正在读取用量…',
  usageIdle: '选择统计范围后开始读取。',
  usageSummary: '{sessions} 个会话 · {calls} 次 Decision 调用 · 路由阻塞 {blocking}',
  usageDecisionTitle: '决策服务',
  usageDecisionEmpty: '这些会话里还没有 Decision 调用记录。',
  usageOutcomes: 'shadow {shadow} · applied {applied} · 弃权 {abstained} · 不可用 {unavailable}',
  usageStages: '任务开始 {taskStart} · Agent 循环 {agentLoop}',
  usageModelsTitle: '执行模型',
  usageModelsEmpty: '这些会话里还没有模型用量记录。',
  usageTiming: '{runs} 个任务 · 总耗时 {elapsed} · Decision 阻塞 {blocking}',
  usageModel: '模型',
  usageCalls: '调用',
  usageInput: '输入',
  usageOutput: '输出',
  usageCacheRead: '缓存命中',
  usageTotal: '合计',
  usageAttempts: '次数',
  usageShare: '占比',
  usageAvgBlocking: '平均阻塞',
  usageMaxBlocking: '最慢',
  usageSkipped: '有 {count} 个会话读取失败，已跳过。',
}

/** German copy; keys it does not list fall back to English. */
export const de: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: 'Entscheidungsrouting aktivieren', mode: 'Modus', save: 'Speichern', saving: 'Speichern…',
}
/** Spanish copy; keys it does not list fall back to English. */
export const es: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: 'Activar enrutamiento de decisiones', mode: 'Modo', save: 'Guardar', saving: 'Guardando…',
}
/** French copy; keys it does not list fall back to English. */
export const fr: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: 'Activer le routage des décisions', mode: 'Mode', save: 'Enregistrer', saving: 'Enregistrement…',
}
/** Japanese copy; keys it does not list fall back to English. */
export const ja: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: '判定ルーティングを有効にする', mode: 'モード', save: '保存', saving: '保存中…',
}
/** Portuguese copy; keys it does not list fall back to English. */
export const pt: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: 'Ativar roteamento de decisões', mode: 'Modo', save: 'Salvar', saving: 'Salvando…',
}
/** Russian copy; keys it does not list fall back to English. */
export const ru: Record<DecisionRoutingLocaleKey, string> = {
  ...en, enabled: 'Включить маршрутизацию решений', mode: 'Режим', save: 'Сохранить', saving: 'Сохранение…',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    decisionRoutingSettings: DecisionRoutingLocaleKey
  }
}
