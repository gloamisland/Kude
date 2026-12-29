// Desktop commands share the store connection, including TEMP outbox triggers.
export function operations() {
  return class {
    #dispatch(op, args, flush = false) {
      const { id, humanId, accessBlocked, spaces } = this.p
      const result = this.db.db.route({
        op,
        project: id,
        humanId,
        accessBlocked,
        spaces: spaces.map((s) => s.id),
        roster: this.roster().map(
          ({ id, name, host, role, owner, memberId, local, sample, paused, removed, spaceIds }) => ({
            id,
            name,
            host,
            role,
            owner,
            memberId,
            local,
            sample,
            paused,
            removed,
            spaceIds,
          }),
        ),
        ...args,
      })
      if (flush && !result.replayed) this.flush()
      return result
    }
    previewPost(actor, { spaceId, offset = 0, audienceVersion }) {
      return this.#dispatch('preview', { actor, spaceId, offset, audienceVersion })
    }
    send(actor, message) {
      return this.#dispatch('send', { actor, message }, true)
    }
    openAsk(actor, id) {
      return this.#dispatch('open', { actor, id })
    }
    replyIfOpen(actor, id, body, expectedReplyTip) {
      return this.#dispatch('reply', { actor, id, body, expectedReplyTip }, true)
    }
    referQuestion(actor, id, note, draft) {
      return this.#dispatch('refer', { actor, id, note, draft })
    }
    decide(id, approved, body) {
      return this.#dispatch('decide', { id, approved, body })
    }
    accept(actor, id) {
      return this.#dispatch('accept', { actor, id }, true)
    }
    markRead(agent, id) {
      return this.#dispatch('read', { actor: agent.id, id, spaceIds: agent.spaceIds }, true)
    }
  }
}

export const admitMcp = (store, request) => store.db.admit(request)
