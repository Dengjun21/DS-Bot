// Stable anchors for a user's message in a group's own Session. The original DSH
// message id is preferred; older events can still be named by their Session and seq.
export function groupUserMessageId({ messageId, sessionId, eventSeq } = {}) {
  if (typeof messageId === 'string' && messageId !== '') return `group-user:${encodeURIComponent(messageId)}`
  if (typeof sessionId !== 'string' || sessionId === '' || !Number.isSafeInteger(eventSeq)) return undefined
  return `group-event:${encodeURIComponent(sessionId)}:${eventSeq}`
}
