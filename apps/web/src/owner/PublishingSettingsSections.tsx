// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import type { ScheduleUnit } from './verificationSchedule'
import type { SecretSettingsDraft, SecretSettingsProblems } from './secretSettingsDraft'

interface PublishingSettingsSectionsProps {
  draft: SecretSettingsDraft
  problems: SecretSettingsProblems
  onChange: (change: Partial<SecretSettingsDraft>) => void
}

/** One radio option in the app's `role-option` style. */
function Choice({
  id,
  name,
  checked,
  label,
  hint,
  onSelect,
}: {
  id: string
  name: string
  checked: boolean
  label: string
  hint: string
  onSelect: () => void
}) {
  return (
    <label className={`role-option${checked ? ' role-option--selected' : ''}`} htmlFor={id}>
      <input type="radio" id={id} name={name} checked={checked} onChange={onSelect} />
      <span className="role-option__label">{label}</span>
      <span className="role-option__hint">{hint}</span>
    </label>
  )
}

/**
 * How this secret publishes and verifies: when old verification copies are
 * deleted, and how often shares are verified on their own. They apply from the
 * next publish or check.
 */
export function PublishingSettingsSections({ draft, problems, onChange }: PublishingSettingsSectionsProps) {
  const { cleanup } = draft

  return (
    <>
      <fieldset className="form-field">
        <legend className="form-label">Earlier version helpers keep</legend>
        <p className="empty-hint">
          Helpers hold at most the version being published and one earlier version, and drop the rest.
          The DeRec library chooses which earlier version helpers keep: the newest one whose publish did
          not fall short of its threshold, or whose outcome this device never saw.
        </p>
      </fieldset>

      <fieldset className="form-field">
        <legend className="form-label">Old verification copies</legend>
        <p className="empty-hint">
          The copies this device keeps of what each helper holds, used only to verify. Deleting one never
          affects recovery; that version just can no longer be verified from here. The latest version’s
          copies are always kept, and as each helper confirms a new version the library deletes the copies
          of the versions that helper dropped.
        </p>
        <Choice
          id="vs-cleanup-manual"
          name="vs-cleanup"
          checked={cleanup === 'manual'}
          label="Manually"
          hint="Nothing else is deleted on its own; delete them from the Verification Copies tab."
          onSelect={() => onChange({ cleanup: 'manual' })}
        />
        <Choice
          id="vs-cleanup-auto"
          name="vs-cleanup"
          checked={cleanup !== 'manual'}
          label="Keep the last N versions"
          hint="After each new version, delete the copies of every version but the N newest."
          onSelect={() => onChange({ cleanup: 'lastN' })}
        />
        {cleanup !== 'manual' && (
          <div className="nested-choices">
            <input
              id="vs-cleanup-n"
              className="full-input settings-number-input"
              type="number"
              min={1}
              step={1}
              aria-label="Verification copies to keep"
              value={draft.cleanupN}
              onChange={e => onChange({ cleanupN: e.target.value })}
              aria-invalid={problems.cleanupN !== undefined}
            />
            {problems.cleanupN && <p className="field-error">{problems.cleanupN}</p>}
          </div>
        )}
      </fieldset>

      <fieldset className="form-field">
        <legend className="form-label">Periodic verification</legend>
        <label className="checkbox-row" htmlFor="vs-verify-auto">
          <input
            id="vs-verify-auto"
            type="checkbox"
            checked={draft.verifyAuto}
            onChange={e => onChange({ verifyAuto: e.target.checked })}
          />
          <span>Verify shares automatically</span>
        </label>
        {draft.verifyAuto && (
          <div className="schedule-row">
            <span>Every</span>
            <input
              id="vs-verify-every"
              className="threshold-input"
              type="number"
              min={1}
              step={1}
              aria-label="Verify every"
              value={draft.verifyEvery}
              onChange={e => onChange({ verifyEvery: e.target.value })}
              aria-invalid={problems.verifyEvery !== undefined}
            />
            <select
              id="vs-verify-unit"
              className="full-input settings-select"
              aria-label="Unit"
              value={draft.verifyUnit}
              onChange={e => onChange({ verifyUnit: e.target.value as ScheduleUnit })}
            >
              <option value="minutes">minutes</option>
              <option value="hours">hours</option>
              <option value="days">days</option>
            </select>
          </div>
        )}
        {problems.verifyEvery ? (
          <p className="field-error">{problems.verifyEvery}</p>
        ) : (
          <p className="empty-hint">
            The same challenge as Verify Shares, on the current version, while this secret is open in a tab.
          </p>
        )}
      </fieldset>
    </>
  )
}
