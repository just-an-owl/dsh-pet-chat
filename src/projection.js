/** desktopPetAttention projection: approval lifecycle + open-turn tracking only. */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Minimal parse validator compatible with the projection registry's stateSchema contract. */
function parseState(value) {
  if (!isRecord(value)) throw new Error('desktopPetAttention state must be an object')
  const openTurn = value.openTurn === null || Number.isFinite(value.openTurn) ? value.openTurn : null
  const asked = Array.isArray(value.asked)
    ? value.asked
        .filter(item => isRecord(item) && typeof item.id === 'string')
        .map(item => ({
          id: item.id,
          turn: Number.isFinite(item.turn) ? item.turn : null,
          toolName: typeof item.toolName === 'string' ? item.toolName : '',
        }))
    : []
  return { openTurn, asked }
}

/** Empty state. */
export function initState() {
  return { openTurn: null, asked: [] }
}

/** Fold one session event; returns the same object when nothing changed. */
export function applyState(state, event) {
  switch (event.type) {
    case 'turn/start': {
      const turn = event.data?.turn
      const asked = (state.asked ?? []).filter(item => item.turn === null || item.turn === turn)
      if (state.openTurn === turn && asked.length === (state.asked ?? []).length) return state
      return { openTurn: turn, asked }
    }
    case 'turn/end': {
      const turn = event.data?.turn
      const asked = (state.asked ?? []).filter(item => item.turn !== null && item.turn !== turn)
      const openTurn = state.openTurn === turn ? null : state.openTurn
      if (openTurn === state.openTurn && asked.length === (state.asked ?? []).length) return state
      return { openTurn, asked }
    }
    case 'approval/asked': {
      const id = event.data?.id
      if (typeof id !== 'string') return state
      if ((state.asked ?? []).some(item => item.id === id)) return state
      return {
        openTurn: state.openTurn,
        asked: [...(state.asked ?? []), {
          id,
          turn: state.openTurn,
          toolName: typeof event.data?.toolName === 'string' ? event.data.toolName : '',
        }],
      }
    }
    case 'approval/decided': {
      const id = event.data?.id
      if (!(state.asked ?? []).some(item => item.id === id)) return state
      return { openTurn: state.openTurn, asked: (state.asked ?? []).filter(item => item.id !== id) }
    }
    default:
      return state
  }
}

/** Registered definition for ctx.sessionProjections. */
export const desktopPetAttentionDefinition = {
  key: 'desktopPetAttention',
  stateVersion: 1,
  stateSchema: {
    parse: parseState,
  },
  init: () => initState(),
  apply: (state, event) => applyState(state, event),
}
