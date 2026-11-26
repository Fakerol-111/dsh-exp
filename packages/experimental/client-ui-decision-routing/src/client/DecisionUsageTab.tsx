/** Decision and model consumption across Sessions, on the Plugins page's usage tab. */

import { useEffect, useId, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import type { DecisionUsageInjected, UsageSessionOption } from './usage-source.ts'
import type { UsageDashboard } from './usage-model.ts'
import css from './DecisionUsageTab.module.css'

/** Full props for the usage tab. */
export type DecisionUsageTabProps =
  PropsRuntime<'plugins.tab'>
  & PropsLocale<typeof NS>
  & InjectFace<DecisionUsageInjected>

/** Which Sessions the tab aggregates. */
type Scope = 'all' | 'one'

interface LoadState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly dashboard?: UsageDashboard
  /** Sessions whose stored log could not be read. */
  readonly skipped?: number
  readonly error?: string
  readonly done?: number
  readonly total?: number
}

/** Format one count with thousands separators. */
function count(value: number): string {
  return value.toLocaleString('en-US')
}

/** Format one share as a whole percentage. */
function percent(share: number): string {
  return `${String(Math.round(share * 100))}%`
}

/** Format one duration in whole milliseconds, or a second when it is long. */
function duration(ms: number): string {
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  return `${String(Math.round(ms))} ms`
}

/** Render the aggregate and per-Session usage tables. */
export function DecisionUsageTab(props: DecisionUsageTabProps) {
  const { t, listSessions, loadDashboard } = props
  const id = useId()
  const [scope, setScope] = useState<Scope>('all')
  const [sessions, setSessions] = useState<readonly UsageSessionOption[]>([])
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)
  const [reload, setReload] = useState(0)
  const [state, setState] = useState<LoadState>({ status: 'idle' })

  useEffect(() => {
    let cancelled = false
    listSessions().then(
      (options) => { if (!cancelled) setSessions(options) },
      () => { if (!cancelled) setSessions([]) },
    )
    return () => { cancelled = true }
  }, [listSessions, reload])

  useEffect(() => {
    const targets = scope === 'all' ? sessions.map(option => option.sessionId)
      : sessionId === undefined ? [] : [sessionId]
    if (scope === 'one' && sessionId === undefined) return undefined
    if (scope === 'all' && sessions.length === 0) return undefined
    const controller = new AbortController()
    setState({ status: 'loading', done: 0, total: targets.length })
    loadDashboard(targets, controller.signal, (done, total) => {
      setState(current => (current.status === 'loading' ? { status: 'loading', done, total } : current))
    }).then(
      (loaded) => { setState({ status: 'ready', dashboard: loaded.dashboard, skipped: loaded.skipped }) },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setState({ status: 'error', error: error instanceof Error ? error.message : String(error) })
      },
    )
    return () => { controller.abort() }
  }, [scope, sessionId, sessions, reload, loadDashboard])

  const dashboard = state.dashboard
  return (
    <div className={css.page}>
      <header className={css.header}>
        <div className={css.heading}>
          <h2 className={css.title}>{t('usageTitle')}</h2>
          <p className={css.description}>{t('usageDescription')}</p>
        </div>
        <div className={css.controls}>
          <div className={css.segmented} role="group" aria-label={t('usageScope')}>
            {(['all', 'one'] as const).map(option => (
              <button
                key={option}
                type="button"
                className={scope === option ? `${css.segment} ${css.segmentActive}` : css.segment}
                aria-pressed={scope === option}
                onClick={() => {
                  setScope(option)
                  // Opening the single-Session scope starts on the newest Session.
                  if (option === 'one' && sessionId === undefined && sessions.length > 0) {
                    setSessionId(sessions[0]?.sessionId)
                  }
                }}
              >
                {option === 'all' ? t('usageScopeAll') : t('usageScopeOne')}
              </button>
            ))}
          </div>
          {scope === 'one'
            ? (
              <select
                className={css.select}
                aria-label={t('usageSession')}
                value={sessionId ?? ''}
                onChange={(event) => { setSessionId(event.target.value === '' ? undefined : event.target.value) }}
              >
                <option value="">{t('usageSessionPlaceholder')}</option>
                {sessions.map(option => (
                  <option key={option.sessionId} value={option.sessionId}>
                    {option.sessionId.replace(/^session-/, '').slice(0, 8)} · {new Date(option.updatedAt).toLocaleString()}
                  </option>
                ))}
              </select>
            )
            : null}
          <button type="button" className={css.refresh} onClick={() => { setReload(value => value + 1) }}>
            {t('usageRefresh')}
          </button>
        </div>
      </header>

      {state.status === 'loading'
        ? (
          <p className={css.status} role="status">
            {t('usageLoading')} {state.total === undefined || state.total === 0 ? '' : `${String(state.done ?? 0)}/${String(state.total)}`}
          </p>
        )
        : null}
      {state.status === 'error' ? <p className={css.error} role="alert">{state.error}</p> : null}
      {state.status === 'idle' ? <p className={css.status}>{t('usageIdle')}</p> : null}

      {dashboard === undefined
        ? null
        : (
          <>
            {(state.skipped ?? 0) > 0
              ? <p className={css.error}>{t('usageSkipped').replace('{count}', String(state.skipped))}</p>
              : null}
            <p className={css.meta}>
              {t('usageSummary')
                .replace('{sessions}', count(dashboard.sessions))
                .replace('{calls}', count(dashboard.decision.calls))
                .replace('{blocking}', duration(dashboard.decision.blockingMsTotal))}
            </p>

            <section className={css.section} aria-labelledby={`${id}-decision`}>
              <h3 className={css.sectionTitle} id={`${id}-decision`}>{t('usageDecisionTitle')}</h3>
              {dashboard.decision.calls === 0
                ? <p className={css.status}>{t('usageDecisionEmpty')}</p>
                : (
                  <>
                    <table className={css.table}>
                      <thead>
                        <tr>
                          <th scope="col">{t('usageModel')}</th>
                          <th scope="col">{t('usageCalls')}</th>
                          <th scope="col">{t('usageInput')}</th>
                          <th scope="col">{t('usageAvgBlocking')}</th>
                          <th scope="col">{t('usageMaxBlocking')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.decision.models.map(row => (
                          <tr key={`${row.provider}/${row.model}`}>
                            <td><code>{row.provider}/{row.model}</code></td>
                            <td className={css.number}>{count(row.calls)}</td>
                            <td className={css.number}>{count(row.inputTokens)}</td>
                            <td className={css.number}>{duration(row.calls === 0 ? 0 : row.blockingMsTotal / row.calls)}</td>
                            <td className={css.number}>{duration(row.blockingMsMax)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className={css.legend}>
                      {t('usageOutcomes')
                        .replace('{shadow}', count(dashboard.decision.outcomes.shadow))
                        .replace('{applied}', count(dashboard.decision.outcomes.applied))
                        .replace('{abstained}', count(dashboard.decision.outcomes.abstained))
                        .replace('{unavailable}', count(dashboard.decision.outcomes.unavailable))}
                      {' · '}
                      {t('usageStages')
                        .replace('{taskStart}', count(dashboard.decision.stages.task_start))
                        .replace('{agentLoop}', count(dashboard.decision.stages.agent_loop))}
                    </p>
                  </>
                )}
            </section>

            <section className={css.section} aria-labelledby={`${id}-models`}>
              <h3 className={css.sectionTitle} id={`${id}-models`}>{t('usageModelsTitle')}</h3>
              {dashboard.models.length === 0
                ? <p className={css.status}>{t('usageModelsEmpty')}</p>
                : (
                  <table className={css.table}>
                    <thead>
                      <tr>
                        <th scope="col">{t('usageModel')}</th>
                        <th scope="col">{t('usageInput')}</th>
                        <th scope="col">{t('usageOutput')}</th>
                        <th scope="col">{t('usageCacheRead')}</th>
                        <th scope="col">{t('usageTotal')}</th>
                        <th scope="col">{t('usageAttempts')}</th>
                        <th scope="col">{t('usageShare')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dashboard.models.map(row => (
                        <tr key={`${row.provider}/${row.model}`}>
                          <td><code>{row.provider}/{row.model}</code></td>
                          <td className={css.number}>{count(row.uncachedInputTokens)}</td>
                          <td className={css.number}>{count(row.outputTokens)}</td>
                          <td className={css.number}>{count(row.cacheReadTokens)}</td>
                          <td className={css.number}>{count(row.totalTokens)}</td>
                          <td className={css.number}>{count(row.attempts)}</td>
                          <td className={css.number}>{percent(row.share)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              <p className={css.legend}>
                {t('usageTiming')
                  .replace('{runs}', count(dashboard.timing.runs))
                  .replace('{elapsed}', duration(dashboard.timing.elapsedMs))
                  .replace('{blocking}', duration(dashboard.timing.blockingMs))}
              </p>
            </section>
          </>
        )}
    </div>
  )
}
