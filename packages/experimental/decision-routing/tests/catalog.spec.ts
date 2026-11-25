/**
 * Candidate and baseline effort catalog resolution, including unusable routes
 * and models that only resolve to generic metadata without catalog membership.
 */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmModelInfo, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { resolveCatalog } from '../src/catalog.ts'

/** One declared effort. */
function effort(id: string, description?: string): { id: ReasoningEffortId; name: string; description?: string } {
  return {
    id: brandString<ReasoningEffortId>(id),
    name: id,
    ...description === undefined ? {} : { description },
  }
}

/** One advertised model row. */
function listed(provider: string, id: string): LlmModelInfo {
  return { provider, id, name: id }
}

const BASELINE = { provider: 'base', model: 'model' } as const

/** Reject when a promise has not settled, so a hung adapter fails loudly instead of stalling the suite. */
async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`${label} did not settle within ${String(ms)}ms`)) }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

describe('routing catalog', () => {
  it('keeps declared effort descriptions and only usable candidates', async () => {
    const llm = {
      listProviders: () => [
        { id: 'base', name: 'Base' },
        { id: 'target', name: 'Target' },
        { id: 'image', name: 'Image' },
      ],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => {
        if (provider === 'image') return [listed(provider, 'model')]
        return [listed(provider, 'model')]
      },
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => {
        if (provider === 'image') {
          return { provider, id: model, name: model, inputModalities: ['image'] }
        }
        if (provider === 'target') {
          return {
            provider,
            id: model,
            name: model,
            inputModalities: ['text'],
            reasoning: { efforts: [effort('high')] },
          }
        }
        return { provider, id: model, name: model, reasoning: { efforts: [effort('low', 'Small')] } }
      },
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'c1', provider: 'target', model: 'model', effort: 'high', description: 'Stronger' },
      { id: 'c2', provider: 'missing', model: 'model' },
      { id: 'c3', provider: 'image', model: 'model' },
    ], true, new AbortController().signal)
    expect(catalog.baselineEfforts).toEqual([{ id: 'low', name: 'low', description: 'Small' }])
    expect(catalog.candidates).toEqual([
      { id: 'c1', provider: 'target', model: 'model', effort: 'high', description: 'Stronger' },
    ])
  })

  it('excludes a misspelled model even when exact resolution returns generic metadata', async () => {
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => [listed(provider, 'real-model')],
      // Adapters such as DeepSeek answer an unknown id with generic metadata.
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
      }),
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'typo', provider: 'plain', model: 'real-modle' },
      { id: 'real', provider: 'plain', model: 'real-model' },
    ], false, new AbortController().signal)
    expect(catalog.candidates).toEqual([{ id: 'real', provider: 'plain', model: 'real-model' }])
  })

  it('excludes a candidate whose provider route is not registered', async () => {
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => [listed(provider, 'model')],
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
        provider,
        id: model,
        name: model,
      }),
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'ghost', provider: 'absent', model: 'model' },
    ], false, new AbortController().signal)
    expect(catalog.candidates).toEqual([])
  })

  it('excludes a candidate effort the target does not declare', async () => {
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => [listed(provider, 'model')],
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
      }),
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'c1', provider: 'plain', model: 'model', effort: 'high' },
      { id: 'c2', provider: 'plain', model: 'model' },
    ], false, new AbortController().signal)
    expect(catalog.baselineEfforts).toEqual([])
    expect(catalog.candidates).toEqual([{ id: 'c2', provider: 'plain', model: 'model' }])
  })

  it('propagates an adapter abort that is not tied to the shared signal', async () => {
    const llm = {
      listProviders: () => [],
      listModels: async (): Promise<readonly LlmModelInfo[]> => [],
      resolveModelInfo: async () => { throw new DOMException('adapter aborted', 'AbortError') },
    } as never
    await expect(resolveCatalog(llm, BASELINE, [], true, new AbortController().signal))
      .rejects.toThrow('adapter aborted')
  })

  it('propagates the caller abort reason', async () => {
    const controller = new AbortController()
    const llm = {
      listProviders: () => [],
      listModels: async (): Promise<readonly LlmModelInfo[]> => [],
      resolveModelInfo: async () => {
        controller.abort(new Error('caller stopped'))
        throw new Error('late failure')
      },
    } as never
    await expect(resolveCatalog(llm, BASELINE, [], true, controller.signal))
      .rejects.toThrow('caller stopped')
  })

  it('excludes a listed model whose capability lookup fails', async () => {
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => [listed(provider, 'model')],
      resolveModelInfo: async () => { throw new Error('capability lookup failed') },
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'c1', provider: 'plain', model: 'model' },
    ], false, new AbortController().signal)
    expect(catalog.candidates).toEqual([])
  })

  it('treats an unavailable provider listing as unverifiable instead of switching', async () => {
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: async () => { throw new Error('listing unavailable') },
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
        provider,
        id: model,
        name: model,
      }),
    } as never
    const catalog = await resolveCatalog(llm, BASELINE, [
      { id: 'c1', provider: 'plain', model: 'model' },
    ], false, new AbortController().signal)
    expect(catalog.candidates).toEqual([])
  })

  it('stops a hanging provider listing at the shared deadline', async () => {
    const controller = new AbortController()
    const llm = {
      listProviders: () => [{ id: 'plain', name: 'Plain' }],
      listModels: () => new Promise<readonly LlmModelInfo[]>(() => {}),
      resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
        provider,
        id: model,
        name: model,
      }),
    } as never
    const pending = resolveCatalog(llm, BASELINE, [
      { id: 'c1', provider: 'plain', model: 'model' },
    ], false, controller.signal)
    controller.abort(new Error('listing deadline'))
    await expect(pending).rejects.toThrow('listing deadline')
  })

  it('stops a baseline capability lookup that ignores the signal', async () => {
    const llm = {
      listProviders: () => [{ id: 'base', name: 'Base' }],
      listModels: async (): Promise<readonly LlmModelInfo[]> => [],
      resolveModelInfo: () => new Promise<LlmResolvedModelInfo>(() => {}),
    } as never
    await expect(within(
      resolveCatalog(llm, BASELINE, [], true, AbortSignal.timeout(20)),
      1_000,
      'baseline lookup',
    )).rejects.toBeDefined()
  })

  it('stops a candidate capability lookup that ignores the signal', async () => {
    const llm = {
      listProviders: () => [
        { id: 'base', name: 'Base' },
        { id: 'target', name: 'Target' },
      ],
      listModels: async (provider: string): Promise<readonly LlmModelInfo[]> => [listed(provider, 'model')],
      resolveModelInfo: (provider: string, model: string) => provider === 'base'
        ? Promise.resolve({ provider, id: model, name: model })
        : new Promise<LlmResolvedModelInfo>(() => {}),
    } as never
    await expect(within(
      resolveCatalog(llm, BASELINE, [{ id: 'c1', provider: 'target', model: 'model' }], false, AbortSignal.timeout(20)),
      1_000,
      'candidate lookup',
    )).rejects.toBeDefined()
  })
})
