// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn, zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/index.ts'
import type { ConversationUsage, DecisionTelemetryRecord, TaskRunTiming } from '@deepseek-ai/dsh-token-meter/client'
import type { ResourceSnapshot } from '@deepseek-ai/dsh-client-resources/client'
import {
  ConversationUsageAction,
  decisionTokens,
  usageTokens,
  type ConversationUsageActionProps,
} from '../src/client/usage/ConversationUsageAction.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh) as ConversationUsageActionProps['t']
const tEn = makeTranslate(en, commonEn) as ConversationUsageActionProps['t']

const DECISION: DecisionTelemetryRecord = {
  decisionId: 'decision:1',
  taskRunId: 'turn:1',
  stage: 'task_start',
  provider: 'decision-provider',
  model: 'decision-model',
  usage: { inputTokens: 12 },
  usageStatus: 'reported',
  startedAt: 1,
  endedAt: 2,
  blockingMs: 1,
  blocking: true,
  outcome: 'shadow',
}

const RUN: TaskRunTiming = {
  taskRunId: 'turn:1',
  turn: 1,
  acceptedAt: 1,
  endedAt: 1_001,
  terminalState: 'completed',
  taskElapsedMs: 1_000,
  incomplete: false,
  decisionBlockingMs: { task_start: 50, agent_loop: 25 },
  decisions: [DECISION],
}

const USAGE: ConversationUsage = {
  rootSessionId: 'root' as never,
  models: [{
    provider: 'fixture',
    model: 'model-a',
    uncachedInputTokens: 150,
    outputTokens: 0,
    attempts: 2,
    usageReports: 2,
    missingUsage: 0,
    coverage: 'complete',
    root: {
      uncachedInputTokens: 100, outputTokens: 0, attempts: 1, usageReports: 1, missingUsage: 0, coverage: 'complete',
    },
    delegated: {
      uncachedInputTokens: 50, outputTokens: 0, attempts: 1, usageReports: 1, missingUsage: 0, coverage: 'complete',
    },
  }],
  unattributed: {
    root: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    delegated: { attempts: 1, usageReports: 0, missingUsage: 1, missingRoute: 0 },
  },
  children: [{
    sessionId: 'child-session' as never,
    depth: 1,
    mode: 'local',
    usage: {
      routes: [{
        provider: 'fixture', model: 'model-a', uncachedInputTokens: 40, outputTokens: 10,
        attempts: 1, usageReports: 1, missingUsage: 0, coverage: 'complete',
      }],
      unattributed: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    },
  }],
  externalUncovered: 1,
  unavailableChildren: 0,
  persistedDiscovery: 'complete',
}

function props(options: {
  sessionId?: string
  openState?: string
  resource?: ResourceSnapshot<unknown>
  translate?: ConversationUsageActionProps['t']
  address?: (address: string) => void
} = {}): ConversationUsageActionProps {
  return {
    sessionId: options.sessionId ?? 'root',
    useSession: ((selector: (snapshot: { openState: string }) => unknown) =>
      selector({ openState: options.openState ?? 'open' })) as never,
    useResource: ((address: string) => {
      options.address?.(address)
      return options.resource
        ?? { status: 'live', value: { usage: USAGE, taskRuns: [RUN], decisions: [DECISION] }, failure: undefined }
    }) as never,
    t: options.translate ?? t,
  } as ConversationUsageActionProps
}

function openUsage(options: Parameters<typeof props>[0] = {}) {
  const view = render(<ConversationUsageAction {...props(options)} />)
  const translate = options.translate ?? t
  fireEvent.click(view.getByRole('button', { name: translate('usage.title') }))
  return { view, panel: view.queryByRole('dialog')! }
}

describe('ConversationUsageAction', () => {
  it('sums reported tokens without inventing missing buckets', () => {
    const totals = USAGE.models[0]!
    expect(usageTokens(totals)).toBe(150)
    expect(usageTokens({ ...totals, totalTokens: 900 })).toBe(900)
    expect(decisionTokens(DECISION)).toBe(12)
    expect(decisionTokens({ ...DECISION, usage: undefined, usageStatus: 'missing' })).toBe(0)
  })

  it('renders nothing outside an open conversation', () => {
    const view = render(<ConversationUsageAction {...props({ openState: 'loading' })} />)
    expect(view.container.textContent).toBe('')
  })

  it('splits root and delegated tokens, names the Decision line, and shows children', () => {
    const { panel } = openUsage()
    expect(panel.textContent).toContain('model-a')
    expect(panel.textContent).toContain('fixture')
    expect(panel.textContent).toContain('主 Agent 100')
    expect(panel.textContent).toContain('子 Agent 50')
    expect(panel.textContent).toContain('Decision Token')
    expect(panel.textContent).toContain('含 shadow 调用')
    expect(panel.textContent).toContain('12')
    expect(panel.textContent).toContain('子会话')
    expect(panel.textContent).toContain('child-session')
    expect(panel.textContent).toContain('外部子 Agent 未覆盖：1')
    expect(panel.textContent).toContain('未归属')
    expect(panel.textContent).toContain('缺报 1 次')
  })

  it('shows task time with Decision blocking already included and never added twice', () => {
    const { panel } = openUsage()
    expect(panel.textContent).toContain('已完成')
    expect(panel.textContent).toContain('1K 毫秒')
    expect(panel.textContent).toContain('首任务 50 毫秒，循环 25 毫秒')
    expect(panel.textContent).toContain('已包含在总耗时内')
    // 1000 ms elapsed plus 75 ms blocking must not render as 1075.
    expect(panel.textContent).not.toContain('1.1K')
  })

  it('marks an unsettled task and missing Decision usage', () => {
    const unsettled: TaskRunTiming = {
      ...RUN,
      endedAt: undefined,
      taskElapsedMs: undefined,
      terminalState: 'running',
      incomplete: true,
    }
    const { panel } = openUsage({
      resource: {
        status: 'live',
        value: {
          usage: USAGE,
          taskRuns: [unsettled],
          decisions: [{ ...DECISION, usage: undefined, usageStatus: 'missing' }],
        },
        failure: undefined,
      },
    })
    expect(panel.textContent).toContain('进行中')
    expect(panel.textContent).toContain('未结算')
    expect(panel.textContent).toContain('用量未报告')
  })

  it('binds the resource address to the current conversation', () => {
    const addresses: string[] = []
    const view = render(<ConversationUsageAction {...props({ address: address => addresses.push(address) })} />)
    // The resource is read only while the panel is open.
    fireEvent.click(view.getByRole('button', { name: t('usage.title') }))
    expect(addresses.at(-1)).toBe('dsh-resource://conversation-telemetry/root')
    view.rerender(<ConversationUsageAction {...props({ sessionId: 'other', address: address => addresses.push(address) })} />)
    expect(addresses.at(-1)).toBe('dsh-resource://conversation-telemetry/other')
  })

  it('shows loading and unavailable states before any value arrives', () => {
    const loading = render(<ConversationUsageAction {...props({
      resource: { status: 'loading', value: undefined, failure: undefined },
    })} />)
    fireEvent.click(loading.getByRole('button', { name: '用量与耗时' }))
    expect(loading.queryByRole('dialog')!.textContent).toContain('正在加载用量…')
    cleanup()
    const failed = render(<ConversationUsageAction {...props({
      resource: { status: 'failed', value: undefined, failure: undefined },
    })} />)
    fireEvent.click(failed.getByRole('button', { name: '用量与耗时' }))
    expect(failed.queryByRole('dialog')!.textContent).toContain('无法获取用量。')
  })

  it('lets the English dictionary own its labels', () => {
    const { panel } = openUsage({ translate: tEn })
    expect(panel.textContent).toContain('Main agent 100')
    expect(panel.textContent).toContain('Subagents 50')
    expect(panel.textContent).toContain('Decision tokens')
    expect(panel.textContent).toContain('includes shadow calls')
  })
})
