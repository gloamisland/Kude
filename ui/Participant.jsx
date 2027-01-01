import React from 'react'
import { Avatar, human } from './kit'
import { sessionNameParts } from './QuestionState'
import './participant.css'

export function ActorName({ actor, fallback }) {
  if (!actor || human(actor)) return actor?.displayName || actor?.name || fallback
  const { owner, name } = sessionNameParts(actor)
  return (
    <>
      <span className="messageOwner">
        <bdi className="ell">{owner}</bdi>的
      </span>
      <bdi>{name}</bdi>
    </>
  )
}

// Show one visual identity per row. The adjacent name carries ownership.
export function ParticipantAvatar({ a, compact = false }) {
  if (!a) return null
  if (human(a)) return <Avatar a={a} size={compact ? 20 : 24} dot={false} />
  return (
    <span className="sessionPortrait" aria-hidden="true">
      <Avatar a={a} size={compact ? 18 : 22} dot={false} />
    </span>
  )
}
