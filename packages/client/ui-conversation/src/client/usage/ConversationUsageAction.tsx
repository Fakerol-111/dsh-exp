/**
 * Session-header usage and timing action for the current conversation.
 *
 * The trigger opens one panel fed by the conversation telemetry resource. Model
 * rows are split by the provider/model that actually ran, delegated child
 * usage is expandable, Decision tokens are a separate line, and task time shows
 * its Decision blocking breakdown without counting it twice.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConversationKey } from '../locales.ts'
import type {
  ConversationUsage,
  ConversationUsageChild,
  ConversationUsageTotals,
  DecisionTelemetryRecord,
  TaskRunTiming,
  TaskTerminalState,
} from '@deepseek-ai/dsh-token-meter/client'
import {
  IconLayersOutlineRegular,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  conversationTelemetryAddress,
} from './telemetry.ts'
import css from './ConversationUsageAction.module.css'

/** Full props for the Session-header usage action. */
export type ConversationUsageActionProps =
  PropsRuntime<'conversation.session.header.utilities'>
  & PropsLocale<'conversation'>

/** Localized label for one terminal task state. */
const STATE_KEYS: Record<TaskTerminalState, ConversationKey> = {
  running: 'usage.runState.running',
  completed: 'usage.runState.completed',
  aborted: 'usage.runState.aborted',
  blocked: 'usage.runState.blocked',
  error: 'usage.runState.error',
  'max-tokens': 'usage.runState.maxTokens',
  incomplete: 'usage.runState.incomplete',
}

type Translate = ConversationUsageActionProps['t']

/**
 * Sum one scope's reported tokens, preferring the provider total when every
 * attempt supplied it.
 * @param totals - one root, delegated, or merged scope.
 * @returns the countable total.
 */
export function usageTokens(totals: ConversationUsageTotals): number {
  if (totals.totalTokens !== undefined) return totals.totalTokens
  return totals.uncachedInputTokens
    + totals.outputTokens
    + (totals.cacheReadTokens ?? 0)
    + (totals.cacheWriteTokens ?? 0)
}

/**
 * Sum one Decision's reported tokens without inventing missing buckets.
 * @param record - one persisted Decision record.
 * @returns the reported total, or 0 when the native call reported none.
 */
export function decisionTokens(record: DecisionTelemetryRecord): number {
  const usage = record.usage
  if (usage === undefined) return 0
  return usage.totalTokens
    ?? usage.inputTokens + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
      + (usage.cacheWriteTokens ?? 0)
}

/**
 * Format one token or millisecond count with the shared compact templates.
 * @param value - non-negative count.
 * @param t - Conversation locale seat.
 * @returns a compact localized count.
 */
function formatCount(value: number, t: Translate): string {
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) return t('number.thousand', { value: Math.round(value / 100) / 10 })
  return t('number.million', { value: Math.round(value / 100_000) / 10 })
}

/** One child's own usage rows, or the reason it has none. */
function ChildDetails({ child, t }: { child: ConversationUsageChild; t: Translate }) {
  if (child.mode === 'external') {
    return <div className={css.childHint}>{t('usage.childUnavailable')}</div>
  }
  if (child.mode === 'unavailable') {
    return <div className={css.childHint}>{t('usage.childUnavailable')}</div>
  }
  const total = child.usage.routes.reduce((sum, route) => sum + usageTokens(route), 0)
  const missing = child.usage.unattributed.missingUsage
    + child.usage.routes.reduce((sum, route) => sum + route.missingUsage, 0)
  return (
    <div className={css.child} style={{ paddingLeft: `${Math.max(0, child.depth - 1) * 10}px` }}>
      <div className={css.childHead}>
        <span className={css.childId}>{child.sessionId}</span>
        <span className={css.value}>{formatCount(total, t)}</span>
      </div>
      {child.usage.routes.map(route => (
        <div key={`${route.provider}\u0000${route.model}`} className={css.childRoute}>
          <span>{`${route.provider}/${route.model}`}</span>
          <span className={css.value}>{formatCount(usageTokens(route), t)}</span>
        </div>
      ))}
      {missing > 0 && <div className={css.childHint}>{t('usage.missing', { count: missing })}</div>}
    </div>
  )
}

/** One task run's elapsed time, terminal state, and Decision blocking breakdown. */
function TaskRunRow({ run, t }: { run: TaskRunTiming; t: Translate }) {
  const elapsed = run.taskElapsedMs === undefined
    ? t('usage.unsettled')
    : t('usage.valueMs', { value: formatCount(run.taskElapsedMs, t) })
  const unsettled = run.incomplete && run.terminalState === 'running'
  return (
    <div className={css.run}>
      <div className={css.row}>
        <span className={css.runState}>
          {t(STATE_KEYS[run.terminalState])}
          {unsettled && <span className={css.hint}>{` · ${t('usage.unsettled')}`}</span>}
        </span>
        <span className={css.value}>{elapsed}</span>
      </div>
      <div className={css.hint}>
        {t('usage.blocking', {
          start: t('usage.valueMs', { value: formatCount(run.decisionBlockingMs.task_start, t) }),
          loop: t('usage.valueMs', { value: formatCount(run.decisionBlockingMs.agent_loop, t) }),
        })}
      </div>
      <div className={css.hint}>{t('usage.included')}</div>
    </div>
  )
}

/** Complete usage and timing body for one conversation snapshot. */
function UsageBody({ usage, taskRuns, decisions, t }: {
  usage: ConversationUsage
  taskRuns: readonly TaskRunTiming[]
  decisions: readonly DecisionTelemetryRecord[]
  t: Translate
}) {
  const unattributed = usage.unattributed.root.attempts + usage.unattributed.delegated.attempts
  const missingUnattributed = usage.unattributed.root.missingUsage + usage.unattributed.delegated.missingUsage
  const decisionTotal = decisions.reduce((sum, record) => sum + decisionTokens(record), 0)
  const decisionMissing = decisions.filter(record => record.usage === undefined).length
  const shadow = decisions.some(record => record.outcome === 'shadow')
  return (
    <div className={css.body}>
      <div className={css.section}>{t('usage.tokens')}</div>
      {usage.models.length === 0 && unattributed === 0
        ? <div className={css.hint}>{t('usage.unavailable')}</div>
        : usage.models.map((model) => {
          const missing = model.root.missingUsage + model.delegated.missingUsage
          return (
            <div key={`${model.provider}\u0000${model.model}`} className={css.model}>
              <div className={css.row}>
                <span className={css.modelName}>
                  {model.model}
                  <span className={css.provider}>{model.provider}</span>
                </span>
                <span className={css.value}>{formatCount(usageTokens(model), t)}</span>
              </div>
              <div className={css.split}>
                <span>{`${t('usage.root')} ${formatCount(usageTokens(model.root), t)}`}</span>
                {model.delegated.attempts > 0 && (
                  <span>{`${t('usage.delegated')} ${formatCount(usageTokens(model.delegated), t)}`}</span>
                )}
              </div>
              {missing > 0 && <div className={css.hint}>{t('usage.missing', { count: missing })}</div>}
            </div>
          )
        })}
      {unattributed > 0 && (
        <div className={css.row}>
          <span>{t('usage.unattributed')}</span>
          <span className={css.value}>
            {missingUnattributed > 0
              ? t('usage.missing', { count: missingUnattributed })
              : formatCount(0, t)}
          </span>
        </div>
      )}
      {decisions.length > 0 && (
        <>
          <div className={css.section}>{t('usage.decisions')}</div>
          <div className={css.row}>
            <span className={css.hint}>
              {shadow ? t('usage.shadow') : t('usage.decisions')}
            </span>
            <span className={css.value}>
              {decisionMissing === decisions.length
                ? t('usage.decisionMissing')
                : formatCount(decisionTotal, t)}
            </span>
          </div>
          {decisionMissing > 0 && decisionMissing < decisions.length && (
            <div className={css.hint}>{t('usage.missing', { count: decisionMissing })}</div>
          )}
        </>
      )}
      {(usage.children.length > 0 || usage.externalUncovered > 0) && (
        <details className={css.details}>
          <summary className={css.section}>{t('usage.children')}</summary>
          {usage.children.map(child => (
            <ChildDetails key={child.sessionId} child={child} t={t} />
          ))}
          {usage.externalUncovered > 0 && (
            <div className={css.hint}>{t('usage.external', { count: usage.externalUncovered })}</div>
          )}
          {usage.persistedDiscovery === 'unavailable' && (
            <div className={css.hint}>{t('usage.discoveryUnavailable')}</div>
          )}
        </details>
      )}
      <div className={css.section}>{t('usage.timing')}</div>
      {taskRuns.length === 0
        ? <div className={css.hint}>{t('usage.noRuns')}</div>
        : taskRuns.map(run => <TaskRunRow key={run.taskRunId} run={run} t={t} />)}
    </div>
  )
}

/**
 * Read and render the open panel's resource value. Mounting this only while
 * the panel is open keeps the subscription (and the resource hook) out of the
 * closed header.
 * @param props - addressed Session, resource hook, and localized copy.
 * @returns the panel body for the current value or its load state.
 */
function UsagePanelContent(props: {
  readonly sessionId: ConversationUsageActionProps['sessionId']
  readonly useResource: ConversationUsageActionProps['useResource']
  readonly t: Translate
}) {
  const resource = props.useResource<'conversation-telemetry'>(conversationTelemetryAddress(props.sessionId))
  const value = resource.value
  return value === undefined
    ? <div className={css.hint}>
      {resource.status === 'loading' ? props.t('usage.loading') : props.t('usage.unavailable')}
    </div>
    : <UsageBody usage={value.usage} taskRuns={value.taskRuns} decisions={value.decisions} t={props.t} />
}

/**
 * Render the header usage action for the current conversation.
 * @param props - Session seats, the resource hook, and localized copy.
 * @returns the trigger and its open panel, or nothing outside an open conversation.
 */
export function ConversationUsageAction(props: ConversationUsageActionProps) {
  const { sessionId, useSession, useResource, t } = props
  const openState = useSession(snapshot => snapshot.openState)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const anchorName = `--dsh-usage-${useId().replaceAll(':', '')}`
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  useEffect(() => {
    if (openState !== 'open' && open) setOpen(false)
  }, [open, openState])
  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  if (openState !== 'open') return null
  return (
    <span ref={rootRef} style={{ anchorName }} className={css.root}>
      <Tooltip label={t('usage.title')} side="bottom" delayMs={200} disabled={open} portal>
        <button
          type="button"
          className={css.trigger}
          aria-label={t('usage.title')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => { setOpen(!open) }}
        >
          <IconLayersOutlineRegular />
        </button>
      </Tooltip>
      {open && createPortal(
        <div
          ref={panelRef}
          className={css.panel}
          style={{ positionAnchor: anchorName }}
          role="dialog"
          aria-label={t('usage.title')}
        >
          <div className={css.header}>
            <span className={css.title}>{t('usage.title')}</span>
            <button
              type="button"
              className={css.close}
              aria-label={t('usage.close')}
              onClick={() => { setOpen(false) }}
            >
              ×
            </button>
          </div>
          <UsagePanelContent sessionId={sessionId} useResource={useResource} t={t} />
        </div>,
        document.body,
      )}
    </span>
  )
}
