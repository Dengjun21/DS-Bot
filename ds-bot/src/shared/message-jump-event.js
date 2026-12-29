// Bridge message jumps requested by the DS Bot plugin into the desktop team's own
// navigation action, which can page history before highlighting an older transcript row.
export const MESSAGE_JUMP_EVENT = 'ds-bot:message-jump'

export function dispatchMessageJump(sessionId, target, browserWindow = globalThis.window) {
  if (typeof sessionId !== 'string' || sessionId === '' || target === null || typeof target !== 'object') return false
  const CustomEventClass = browserWindow?.CustomEvent ?? globalThis.CustomEvent
  if (typeof browserWindow?.dispatchEvent !== 'function' || typeof CustomEventClass !== 'function') return false
  const event = new CustomEventClass(MESSAGE_JUMP_EVENT, {
    detail: { sessionId, target },
    cancelable: true,
  })
  browserWindow.dispatchEvent(event)
  return event.defaultPrevented === true
}
