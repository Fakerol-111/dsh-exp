/** Decision routing configuration form: staged edits over the plugin's volatile fields. */

import { SettingsFormModel, type SettingsFieldState, type SettingsFormActions, type SettingsFormScope,
  type SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** The volatile fields of the decision-routing row's Config. */
export interface DecisionRoutingSettings {
  enabled?: boolean
  mode?: 'off' | 'shadow' | 'apply'
  evidence?: boolean
  requireToolBatch?: boolean
}

/** What the page renders. */
export interface DecisionRoutingFormState extends SettingsFormShell {
  enabled: SettingsFieldState
  mode: SettingsFieldState
  evidence: SettingsFieldState
  requireToolBatch: SettingsFieldState
}

/** Registration-side observable and edit callbacks. */
export interface DecisionRoutingInjected extends SettingsFormActions {
  hooks: { decisionRoutingForm: SnapshotStore<DecisionRoutingFormState> }
}

const booleanField = (field: string) => ({
  field,
  format: (value: unknown) => value === true ? 'true' : value === false ? 'false' : '',
  parse: (text: string) => text === 'true' ? { kind: 'set' as const, value: true }
    : text === 'false' ? { kind: 'set' as const, value: false } : undefined,
})

const modeField = {
  field: 'mode',
  format: (value: unknown) => typeof value === 'string' ? value : '',
  parse: (text: string) => text === 'off' || text === 'shadow' || text === 'apply'
    ? { kind: 'set' as const, value: text }
    : undefined,
}

/** Stage the Decision routing row's edits until the reader saves them. */
export class DecisionRoutingForm {
  private readonly form: SettingsFormModel<DecisionRoutingSettings>
  private readonly state: SnapshotStore<DecisionRoutingFormState>

  /** @param scope - Host-backed configuration form of the decision-routing row. */
  constructor(scope: SettingsFormScope<DecisionRoutingSettings>) {
    this.form = new SettingsFormModel(scope, [
      booleanField('enabled'), modeField,
      booleanField('evidence'), booleanField('requireToolBatch'),
    ])
    this.state = this.form.bind(() => ({
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      mode: this.form.field('mode'),
      evidence: this.form.field('evidence'),
      requireToolBatch: this.form.field('requireToolBatch'),
    }))
  }

  /**
   * Hand the row page its observable and edit callbacks.
   * @returns the registration face for the row page.
   */
  inject(): DecisionRoutingInjected {
    return { hooks: { decisionRoutingForm: this.state }, ...this.form.actions() }
  }

  /** Release the accepted-value subscription. */
  dispose(): void { this.form.dispose() }
}
