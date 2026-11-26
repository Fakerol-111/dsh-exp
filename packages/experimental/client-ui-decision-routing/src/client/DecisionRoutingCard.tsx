/** Decision routing configuration on the dsh web client's Plugins page. */

import { useId } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { SettingsForm, SettingsValueField, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsFormLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { DecisionRoutingInjected } from './decision-routing-form.ts'
import type { NS } from './locales.ts'
import css from './DecisionRoutingCard.module.css'

export type DecisionRoutingProps =
  PropsRuntime<'plugins.row.config'>
  & PropsLocale<typeof NS>
  & InjectFace<DecisionRoutingInjected>

function labels(t: DecisionRoutingProps['t']): SettingsFormLabels {
  return {
    unavailable: t('unavailable'), readOnly: t('readOnly'), saveFailed: t('saveFailed'),
    save: t('save'), saving: t('saving'),
  }
}

/** Render the row's summary or its staged form over volatile configuration fields. */
export function DecisionRoutingCard(props: DecisionRoutingProps) {
  const { t } = props
  const id = useId()
  const state = props.useDecisionRoutingForm(snapshot => snapshot)
  if (props.view === 'summary') return t('summary')
  const disabled = !state.writable || state.saving
  return (
    <SettingsForm labels={labels(t)} state={state} onSave={props.save} onDiscard={props.discard}>
      <SettingsValueField
        id={`${id}-mode`}
        label={t('mode')}
        hint={t('modeHint')}
        overriddenLabel={t('overridden')}
        resetLabel={t('reset')}
        invalidLabel={t('invalidMode')}
        disabled={disabled}
        {...state.mode}
        onEdit={(text) => { props.edit('mode', text) }}
        onReset={() => { props.resetField('mode') }}
      />
      {([['enabled', t('enabled'), t('enabledHint')], ['evidence', t('evidence'), t('evidenceHint')],
        ['requireToolBatch', t('requireToolBatch'), t('requireToolBatchHint')]] as const).map(([field, label, hint]) => (
        <div className={css.row} key={field}>
          <div className={css.text}>
            <label className={css.title} htmlFor={`${id}-${field}`}>{label}</label>
            <p className={css.description}>{hint}</p>
          </div>
          <Switch checked={state[field].text === 'true'} disabled={disabled} label={label}
            onChange={(next) => { props.edit(field, next ? 'true' : 'false') }} />
        </div>
      ))}
    </SettingsForm>
  )
}
