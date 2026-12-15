// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

import { useState } from 'react'

import { errorText } from '../errorText'
import { ModalFrame } from '../ModalFrame'
import type { Item, PairedParticipant, PublishedRound } from '../types'
import type { PublishContext } from '../secret/types'
import { ModalCloseButton } from './primitives'
import { ProtectRoundProgress } from './ProtectRoundProgress'
import { PublishOptionsPanel } from './PublishOptionsPanel'
import { withRecognitionMessage } from './recognitionMessage'
import { roundProgress } from './roundProgress'
import { bagSizeProblem } from './secretLimits'
import { usePublishOptions } from './usePublishOptions'

type RecognitionMessageStatus =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'confirming'; participantIds: string[]; version: number; threshold: number }
  | { kind: 'error'; message: string }

interface RecognitionMessageModalProps {
  participants: PairedParticipant[]
  /** Channels the library holds `Pending`, which a round sends nothing — see `publishTargets`. */
  pendingChannelIds: ReadonlySet<string>
  /** The items the new version starts from, the current recognition message among them if set. */
  items: readonly Item[]
  /** The message set now, or `null` when the owner has not set one. */
  currentMessage: string | null
  publishContext: PublishContext
  onClose: () => void
  onSave: (message: string) => Promise<PublishedRound | null>
}

/**
 * Set or change the recognition message: a line the owner writes to
 * themselves, shown back to them after a recovery so they can tell their own
 * secret from one forged by colluding helpers. Saving publishes a new version.
 */
export function RecognitionMessageModal({
  participants,
  pendingChannelIds,
  items,
  currentMessage,
  publishContext,
  onClose,
  onSave,
}: RecognitionMessageModalProps) {
  const options = usePublishOptions(participants, pendingChannelIds, publishContext)
  const [message, setMessage] = useState(currentMessage ?? '')
  const [status, setStatus] = useState<RecognitionMessageStatus>({ kind: 'idle' })
  const sending = status.kind === 'sending'

  const draft = message.trim()
  const unchanged = draft === (currentMessage ?? '')
  const sizeProblem = draft ? bagSizeProblem(withRecognitionMessage(items, draft)) : null
  const canSubmit = draft.length > 0 && !unchanged && sizeProblem === null && options.canPublish

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmit || !options.canPublish) return
    setStatus({ kind: 'sending' })
    try {
      const round = await onSave(draft)
      if (round === null) {
        setStatus({
          kind: 'error',
          message: 'No round was started, so nothing changed. Check the Console for the reason, then try again.',
        })
        return
      }
      setStatus({
        kind: 'confirming',
        participantIds: round.recipientIds,
        version: round.version,
        threshold: round.threshold,
      })
    } catch (err) {
      setStatus({ kind: 'error', message: errorText(err) })
    }
  }

  const confirming = status.kind === 'confirming' ? status : null
  const progress = confirming ? roundProgress(participants, confirming.participantIds, confirming.version) : null
  const isBlocking = sending || (progress !== null && !progress.allResolved)
  const title = currentMessage === null ? 'Set Recognition Message' : 'Change Recognition Message'

  return (
    <ModalFrame
      overlayClassName="modal-overlay"
      className="modal"
      label={title}
      onEscape={isBlocking ? undefined : onClose}
    >
      <div className="modal-header">
        <h2 className="modal-title">{title}</h2>
        {!isBlocking && <ModalCloseButton onClose={onClose} />}
      </div>

      {progress && confirming ? (
        <ProtectRoundProgress
          progress={progress}
          threshold={confirming.threshold}
          version={confirming.version}
          failureHeading="The recognition message was not published."
          onClose={onClose}
        />
      ) : (
        <form className="modal-body" onSubmit={handleSubmit}>
          <p className="modal-description">
            Write a message to yourself that you would recognise as coming from you, and that an
            attacker could not guess. If you ever lose this device and recover your secret, it is shown
            to you first, so you can tell your real secret from a fake made by helpers working together.
          </p>

          <div className="form-field">
            <label className="form-label" htmlFor="recognition-message">Message</label>
            <input
              id="recognition-message"
              className="full-input"
              type="text"
              placeholder="e.g. Grandma's lemon cake and the blue bicycle"
              value={message}
              onChange={e => setMessage(e.target.value)}
              disabled={sending}
              autoComplete="off"
              aria-describedby={sizeProblem ? 'recognition-message-error' : 'recognition-message-help'}
              aria-invalid={sizeProblem !== null || undefined}
              autoFocus
            />
            {sizeProblem ? (
              <p className="field-error" id="recognition-message-error" role="alert">{sizeProblem}</p>
            ) : (
              <p className="empty-hint" id="recognition-message-help">
                You only need to recognise it later, not type it again. Do not reuse a password or anything
                sensitive: whoever recovers this secret reads it.
              </p>
            )}
          </div>

          <PublishOptionsPanel
            helpers={options.helpers}
            policy={publishContext.policy}
          />

          {status.kind === 'error' && <p className="field-error">{status.message}</p>}

          <div className="modal-actions">
            <button type="button" className="secondary" onClick={onClose} disabled={sending}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!canSubmit || sending}>
              {sending ? 'Publishing…' : 'Save Message'}
            </button>
          </div>
        </form>
      )}
    </ModalFrame>
  )
}
