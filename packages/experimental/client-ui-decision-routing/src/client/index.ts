/**
 * Decision routing browser half: the row configuration page on the Plugins page
 * (while the Host serves the decision-routing namespace) and the usage tab that
 * reports Decision and per-model consumption across Sessions.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { DecisionRoutingCard } from './DecisionRoutingCard.tsx'
import { DecisionUsageTab } from './DecisionUsageTab.tsx'
import { DecisionRoutingForm } from './decision-routing-form.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import { createUsageSource } from './usage-source.ts'

/** Host configuration namespace: the profile row id of the plugin. */
const CONFIG_NS = 'decision-routing'
/** Plugins page registration key: package name plus row id. */
const ROW_KEY = '@deepseek-ai/dsh-decision-routing#decision-routing'
/** Plugins page tab id; any value other than `installed` is a contributed tab. */
const USAGE_TAB_ID = 'decision-usage'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'configForms', 'remote', 'remote.session']

/** Register the row configuration page and the usage tab. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-decision-routing: dictionaries')
  const form = new DecisionRoutingForm(ctx.configForms.get(CONFIG_NS))
  ctx.effect(() => () => { form.dispose() }, 'client-ui-decision-routing: form subscription')
  ctx.effect(() => ctx.configForms.whileServed([CONFIG_NS], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config', key: ROW_KEY, locale: NS, inject: () => form.inject(),
  }, DecisionRoutingCard))), 'client-ui-decision-routing: page')
  const usage = createUsageSource(ctx)
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.slots.inject('plugins.tab', () => ctx.slots.register({
    name: 'plugins.tab', id: USAGE_TAB_ID, order: 40, label: () => t('usageTabLabel'), locale: NS,
    inject: () => usage,
  }, DecisionUsageTab)), 'client-ui-decision-routing: usage tab')
}
