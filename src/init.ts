import { emptyInitState } from './store.js'
import { DiceError, type InitEntry, type InitState } from './types.js'

export const MAX_INIT_ENTRIES = 50

export function sortAndUpsertInit(state: InitState, entry: InitEntry): InitState {
  const prevActiveName =
    state.entries.length > 0 && (state.round > 1 || state.turnIndex > 0)
      ? state.entries[state.turnIndex]?.name
      : undefined

  const lower = entry.name.toLowerCase()
  const existed = state.entries.some((e) => e.name.toLowerCase() === lower)
  if (!existed && state.entries.length >= MAX_INIT_ENTRIES) {
    throw new DiceError('LIMIT', `先攻列表最多容纳 ${MAX_INIT_ENTRIES} 个单位，请先使用 .init del 或 .init clr 清理。`)
  }

  const nextEntries = state.entries.filter((e) => e.name.toLowerCase() !== lower)
  nextEntries.push(entry)
  nextEntries.sort((a, b) => b.value - a.value)

  let turnIndex = 0
  if (prevActiveName) {
    const found = nextEntries.findIndex((e) => e.name.toLowerCase() === prevActiveName.toLowerCase())
    turnIndex = found >= 0 ? found : Math.min(state.turnIndex, Math.max(0, nextEntries.length - 1))
  }

  return {
    round: state.entries.length === 0 ? 1 : Math.max(1, state.round),
    turnIndex,
    entries: nextEntries,
  }
}

export function advanceInitTurn(state: InitState): InitState {
  if (state.entries.length === 0) return state
  const nextIdx = state.turnIndex + 1
  if (nextIdx >= state.entries.length) {
    return { round: state.round + 1, turnIndex: 0, entries: state.entries }
  }
  return { round: state.round, turnIndex: nextIdx, entries: state.entries }
}

export function removeInitEntry(state: InitState, name: string): { state: InitState; removed: boolean } {
  const lower = name.trim().toLowerCase()
  const idx = state.entries.findIndex((e) => e.name.toLowerCase() === lower)
  if (idx < 0) return { state, removed: false }

  const nextEntries = [...state.entries.slice(0, idx), ...state.entries.slice(idx + 1)]
  if (nextEntries.length === 0) return { state: emptyInitState(), removed: true }

  let nextRound = state.round
  let nextTurn = state.turnIndex
  if (idx < state.turnIndex) {
    nextTurn = Math.max(0, state.turnIndex - 1)
  } else if (idx === state.turnIndex && nextTurn >= nextEntries.length) {
    // 当前行动的最后一位被移除，回合自然回绕至首位并进入下一轮
    nextTurn = 0
    nextRound = state.round + 1
  } else if (nextTurn >= nextEntries.length) {
    nextTurn = 0
  }

  return { state: { round: nextRound, turnIndex: nextTurn, entries: nextEntries }, removed: true }
}

export function formatInitList(state: InitState): string {
  if (state.entries.length === 0) {
    return '⚔️ 当前先攻列表为空，使用 .ri [表达式] [名称] 加入先攻。'
  }
  const lines = [`⚔️ 先攻列表（第 ${state.round} 轮）`]
  state.entries.forEach((entry, idx) => {
    const marker = idx === state.turnIndex ? '▶' : '  '
    const detailPart = entry.detail && entry.detail !== String(entry.value) ? ` (${entry.detail})` : ''
    lines.push(`${marker} ${idx + 1}. ${entry.name}：${entry.value}${detailPart}`)
  })
  return lines.join('\n')
}
