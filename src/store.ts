import type { PluginDB } from '@qqbot/sdk'
import { CORE_STAT_ORDER, normalizeAttrName } from './coc.js'
import {
  cryptoRandomInt,
  DiceError,
  evaluatePrefixExpression,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import {
  DEFAULT_CARD_NAME,
  normalizeCocRule,
  type GroupSettings,
  type InitEntry,
  type InitState,
  type SheetAttrs,
  type UserProfile,
} from './types.js'

const BIND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const BIND_CODE_LENGTH = 6
export const BIND_CODE_TTL_MS = 5 * 60_000
export const MAX_ATTRS_PER_CARD = 200
export const MAX_CARDS_PER_USER = 20
export const MAX_INIT_ENTRIES = 50
export const MAX_ATTR_NAME_LENGTH = 40

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS {sheets} (
  scope_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  card_name TEXT NOT NULL,
  attrs_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, user_id, card_name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS {profiles} (
  scope_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  nickname TEXT,
  active_card TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, user_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS {groups} (
  scope_id TEXT NOT NULL PRIMARY KEY,
  default_dice INTEGER,
  coc_rule INTEGER,
  init_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS {dm_links} (
  group_user_id TEXT NOT NULL PRIMARY KEY,
  c2c_user_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS {bind_codes} (
  code TEXT NOT NULL PRIMARY KEY,
  c2c_user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
`

export async function initStore(db: PluginDB): Promise<void> {
  await db.exec(SCHEMA_SQL)
}

export function emptyInitState(): InitState {
  return { round: 1, turnIndex: 0, entries: [] }
}

function parseJsonObject<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback
  } catch {
    return fallback
  }
}

function parseSheetAttrs(raw: string | null | undefined): SheetAttrs {
  const obj = parseJsonObject<Record<string, unknown>>(raw, {})
  const out: SheetAttrs = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = Math.trunc(v)
    }
  }
  return out
}

function parseInitState(raw: string | null | undefined): InitState {
  const obj = parseJsonObject<Partial<InitState>>(raw, {})
  const entries: InitEntry[] = Array.isArray(obj.entries)
    ? obj.entries
        .filter((e): e is InitEntry => Boolean(e && typeof e.name === 'string' && typeof e.value === 'number'))
        .map((e) => ({
          name: e.name,
          value: Math.trunc(e.value),
          ...(typeof e.detail === 'string' ? { detail: e.detail } : {}),
          ...(typeof e.userId === 'string' ? { userId: e.userId } : {}),
        }))
    : []
  const round = typeof obj.round === 'number' && obj.round >= 1 ? Math.trunc(obj.round) : 1
  const turnIndex =
    entries.length === 0
      ? 0
      : typeof obj.turnIndex === 'number'
        ? Math.max(0, Math.min(entries.length - 1, Math.trunc(obj.turnIndex)))
        : 0
  return { round, turnIndex, entries }
}

interface ProfileRow {
  scope_id: string
  user_id: string
  nickname: string | null
  active_card: string
  updated_at: number
}

export async function getProfile(db: PluginDB, scopeId: string, userId: string): Promise<UserProfile | null> {
  const row = await db.first<ProfileRow>(
    'SELECT scope_id, user_id, nickname, active_card, updated_at FROM {profiles} WHERE scope_id = ? AND user_id = ?',
    scopeId,
    userId,
  )
  if (!row) return null
  return {
    scopeId: row.scope_id,
    userId: row.user_id,
    nickname: row.nickname,
    activeCard: row.active_card || DEFAULT_CARD_NAME,
    updatedAt: row.updated_at,
  }
}

export async function upsertProfile(
  db: PluginDB,
  scopeId: string,
  userId: string,
  nickname: string | null,
  activeCard: string,
  now = Date.now(),
): Promise<UserProfile> {
  const card = activeCard.trim() || DEFAULT_CARD_NAME
  await db.run(
    'INSERT INTO {profiles} (scope_id, user_id, nickname, active_card, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id, user_id) DO UPDATE SET nickname = excluded.nickname, active_card = excluded.active_card, updated_at = excluded.updated_at',
    scopeId,
    userId,
    nickname,
    card,
    now,
  )
  return { scopeId, userId, nickname, activeCard: card, updatedAt: now }
}

export async function getSheet(
  db: PluginDB,
  scopeId: string,
  userId: string,
  cardName: string,
): Promise<SheetAttrs | null> {
  const row = await db.first<{ attrs_json: string }>(
    'SELECT attrs_json FROM {sheets} WHERE scope_id = ? AND user_id = ? AND card_name = ?',
    scopeId,
    userId,
    cardName,
  )
  if (!row) return null
  return parseSheetAttrs(row.attrs_json)
}

export async function upsertSheet(
  db: PluginDB,
  scopeId: string,
  userId: string,
  cardName: string,
  attrs: SheetAttrs,
  now = Date.now(),
): Promise<void> {
  const entries = Object.entries(attrs)
  if (entries.length > MAX_ATTRS_PER_CARD) {
    throw new DiceError('LIMIT', `单张角色卡最多保存 ${MAX_ATTRS_PER_CARD} 项属性`)
  }
  await db.run(
    'INSERT INTO {sheets} (scope_id, user_id, card_name, attrs_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id, user_id, card_name) DO UPDATE SET attrs_json = excluded.attrs_json, updated_at = excluded.updated_at',
    scopeId,
    userId,
    cardName,
    JSON.stringify(attrs),
    now,
  )
}

export interface SheetCardSummary {
  cardName: string
  attrCount: number
  updatedAt: number
}

export async function listSheetCards(
  db: PluginDB,
  scopeId: string,
  userId: string,
): Promise<SheetCardSummary[]> {
  const rows = await db.all<{ card_name: string; attrs_json: string; updated_at: number }>(
    'SELECT card_name, attrs_json, updated_at FROM {sheets} WHERE scope_id = ? AND user_id = ? ORDER BY updated_at DESC, card_name ASC',
    scopeId,
    userId,
  )
  return rows.map((row) => ({
    cardName: row.card_name,
    attrCount: Object.keys(parseSheetAttrs(row.attrs_json)).length,
    updatedAt: row.updated_at,
  }))
}

export async function deleteSheet(
  db: PluginDB,
  scopeId: string,
  userId: string,
  cardName: string,
): Promise<boolean> {
  const res = await db.run(
    'DELETE FROM {sheets} WHERE scope_id = ? AND user_id = ? AND card_name = ?',
    scopeId,
    userId,
    cardName,
  )
  return res.changes > 0
}

export async function createCharacterCard(
  db: PluginDB,
  scopeId: string,
  userId: string,
  cardName: string,
  now = Date.now(),
): Promise<{ created: boolean; reason?: string }> {
  const cards = await listSheetCards(db, scopeId, userId)
  if (cards.some((c) => c.cardName === cardName)) {
    return { created: false, reason: `角色卡「${cardName}」已存在，请使用 .pc tag ${cardName} 切换。` }
  }
  if (cards.length >= MAX_CARDS_PER_USER) {
    return { created: false, reason: `每个会话最多创建 ${MAX_CARDS_PER_USER} 张角色卡，请先删除不需要的卡。` }
  }
  const profile = await getProfile(db, scopeId, userId)
  await db.batch([
    {
      sql: 'INSERT INTO {sheets} (scope_id, user_id, card_name, attrs_json, updated_at) VALUES (?, ?, ?, ?, ?)',
      params: [scopeId, userId, cardName, '{}', now],
    },
    {
      sql: 'INSERT INTO {profiles} (scope_id, user_id, nickname, active_card, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id, user_id) DO UPDATE SET active_card = excluded.active_card, updated_at = excluded.updated_at',
      params: [scopeId, userId, profile?.nickname ?? null, cardName, now],
    },
  ])
  return { created: true }
}

interface GroupRow {
  scope_id: string
  default_dice: number | null
  coc_rule: number | null
  init_json: string
  updated_at: number
}

export async function getGroupSettings(db: PluginDB, scopeId: string): Promise<GroupSettings> {
  const row = await db.first<GroupRow>(
    'SELECT scope_id, default_dice, coc_rule, init_json, updated_at FROM {groups} WHERE scope_id = ?',
    scopeId,
  )
  if (!row) {
    return {
      scopeId,
      defaultDice: null,
      cocRule: null,
      init: emptyInitState(),
      updatedAt: 0,
    }
  }
  return {
    scopeId: row.scope_id,
    defaultDice: typeof row.default_dice === 'number' ? row.default_dice : null,
    cocRule: typeof row.coc_rule === 'number' ? normalizeCocRule(row.coc_rule) : null,
    init: parseInitState(row.init_json),
    updatedAt: row.updated_at,
  }
}

export async function upsertGroupSettings(
  db: PluginDB,
  settings: Omit<GroupSettings, 'updatedAt'>,
  now = Date.now(),
): Promise<GroupSettings> {
  await db.run(
    'INSERT INTO {groups} (scope_id, default_dice, coc_rule, init_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id) DO UPDATE SET default_dice = excluded.default_dice, coc_rule = excluded.coc_rule, init_json = excluded.init_json, updated_at = excluded.updated_at',
    settings.scopeId,
    settings.defaultDice,
    settings.cocRule,
    JSON.stringify(settings.init),
    now,
  )
  return { ...settings, updatedAt: now }
}

export async function getDmLink(db: PluginDB, groupUserId: string): Promise<string | null> {
  const row = await db.first<{ c2c_user_id: string }>(
    'SELECT c2c_user_id FROM {dm_links} WHERE group_user_id = ?',
    groupUserId,
  )
  return row?.c2c_user_id ?? null
}

export function generateBindCode(rng: RandomIntFn = cryptoRandomInt): string {
  let code = ''
  for (let i = 0; i < BIND_CODE_LENGTH; i++) {
    code += BIND_CODE_ALPHABET[rng(0, BIND_CODE_ALPHABET.length - 1)]!
  }
  return code
}

/**
 * 在私聊（C2C）生成一次性绑定码：
 * 1. 先清理已过期记录及该私聊用户此前未核销的旧绑定码；
 * 2. 使用 INSERT OR IGNORE + 碰撞重试，绝不覆盖他人的有效绑定码。
 */
export async function createBindCode(
  db: PluginDB,
  c2cUserId: string,
  now = Date.now(),
  rng: RandomIntFn = cryptoRandomInt,
): Promise<{ code: string; expiresAt: number }> {
  const expiresAt = now + BIND_CODE_TTL_MS
  await db.run('DELETE FROM {bind_codes} WHERE expires_at <= ? OR c2c_user_id = ?', now, c2cUserId)

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateBindCode(rng)
    const res = await db.run(
      'INSERT OR IGNORE INTO {bind_codes} (code, c2c_user_id, expires_at) VALUES (?, ?, ?)',
      code,
      c2cUserId,
      expiresAt,
    )
    if (res.changes === 1) {
      return { code, expiresAt }
    }
  }
  throw new DiceError('LIMIT', '生成绑定码冲突次数过多，请稍后重试')
}

/**
 * 在群聊/频道原子核销绑定码（单条 DELETE ... RETURNING 消除 TOCTOU 并发竞态），
 * 随后写入 group_user_id -> c2c_user_id 映射并清理该私聊用户其他过期绑定码。
 */
export async function consumeBindCode(
  db: PluginDB,
  rawCode: string,
  groupUserId: string,
  now = Date.now(),
): Promise<string | null> {
  const code = rawCode.trim().toUpperCase()
  if (!/^[A-Z0-9]{4,12}$/.test(code)) return null

  const row = await db.first<{ c2c_user_id: string }>(
    'DELETE FROM {bind_codes} WHERE code = ? AND expires_at > ? RETURNING c2c_user_id',
    code,
    now,
  )
  if (!row) {
    // 顺手清理可能已过期的同码记录
    await db.run('DELETE FROM {bind_codes} WHERE code = ? AND expires_at <= ?', code, now)
    return null
  }

  const c2cUserId = row.c2c_user_id
  await db.batch([
    {
      sql: 'INSERT INTO {dm_links} (group_user_id, c2c_user_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(group_user_id) DO UPDATE SET c2c_user_id = excluded.c2c_user_id, updated_at = excluded.updated_at',
      params: [groupUserId, c2cUserId, now],
    },
    { sql: 'DELETE FROM {bind_codes} WHERE c2c_user_id = ?', params: [c2cUserId] },
  ])
  return c2cUserId
}

export async function deleteDmLinks(
  db: PluginDB,
  userId: string,
): Promise<{ linksRemoved: number; codesRemoved: number }> {
  const [linksRes, codesRes] = await db.batch([
    { sql: 'DELETE FROM {dm_links} WHERE group_user_id = ? OR c2c_user_id = ?', params: [userId, userId] },
    { sql: 'DELETE FROM {bind_codes} WHERE c2c_user_id = ?', params: [userId] },
  ])
  return {
    linksRemoved: linksRes?.changes ?? 0,
    codesRemoved: codesRes?.changes ?? 0,
  }
}

export type StOperation =
  | { kind: 'set'; rawName: string; key: string; value: number }
  | { kind: 'delta'; rawName: string; key: string; expr: string; delta: number; detail: string }

function isNameChar(ch: string | undefined): boolean {
  if (!ch) return false
  return /[\u4e00-\u9fa5a-zA-Z_]/.test(ch)
}

/**
 * 解析 .st 属性录入与增减语句：
 * 支持 `力量60敏捷50体质55`、`力量60 侦查70 hp12 san65`、`STR:60 san=65`、`hp-3`、`hp-2-3`、`san+1d3`、`生命-1d4-2`
 * 直接按有符号算术表达式求值，避免错误吞掉复合负号表达式；并在全语句内共享单次总骰子预算。
 */
export function parseAndEvalStOperations(
  rawText: string,
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): StOperation[] {
  const text = rawText.trim()
  const ops: StOperation[] = []
  let pos = 0
  let remainingDiceBudget = limits.maxDiceCount

  const skipSep = () => {
    while (pos < text.length && /[\s,，;；]/.test(text[pos]!)) pos += 1
  }

  while (pos < text.length) {
    skipSep()
    if (pos >= text.length) break

    if (ops.length >= MAX_ATTRS_PER_CARD) {
      throw new DiceError('LIMIT', `单次最多操作 ${MAX_ATTRS_PER_CARD} 项属性`)
    }

    const nameStart = pos
    while (pos < text.length && isNameChar(text[pos])) pos += 1
    const rawName = text.slice(nameStart, pos)
    if (!rawName) {
      throw new DiceError('SYNTAX', `无法解析属性片段：「${text.slice(pos, pos + 16)}」`)
    }
    if ([...rawName].length > MAX_ATTR_NAME_LENGTH) {
      throw new DiceError('LIMIT', `属性名「${rawName.slice(0, 12)}…」长度不能超过 ${MAX_ATTR_NAME_LENGTH} 字符`)
    }
    const key = normalizeAttrName(rawName)
    if (!key) {
      throw new DiceError('SYNTAX', `属性名无效：「${rawName}」`)
    }

    // 允许属性名和分隔符/符号之间有空格
    while (pos < text.length && /\s/.test(text[pos]!)) pos += 1
    const next = text[pos]
    if (next === undefined) {
      throw new DiceError('SYNTAX', `属性「${rawName}」缺少数值`)
    }

    // 情况 1：显式 `:` / `：` / `=` 赋值
    if (next === ':' || next === '：' || next === '=') {
      pos += 1
      while (pos < text.length && /\s/.test(text[pos]!)) pos += 1
      const numMatch = /^([+＋\-－]?\d+)/.exec(text.slice(pos))
      if (!numMatch) {
        throw new DiceError('SYNTAX', `属性「${rawName}」后需要整数数值`)
      }
      const valStr = numMatch[1]!.replace('＋', '+').replace('－', '-')
      const value = Number(valStr)
      if (!Number.isSafeInteger(value)) {
        throw new DiceError('LIMIT', `属性「${rawName}」数值超出安全范围`)
      }
      pos += numMatch[0].length
      ops.push({ kind: 'set', rawName, key, value })
      continue
    }

    // 情况 2：+/- 增减（支持复合有符号表达式与骰子，如 hp-3、hp-2-3、hp-1d4-2、hp+1-5、san+1d3）
    if (next === '+' || next === '-' || next === '＋' || next === '－') {
      const normalizedSign = next === '-' || next === '－' ? '-' : '+'
      const hasEq = text[pos + 1] === '='
      const signedSlice = hasEq
        ? `${normalizedSign}${text.slice(pos + 2)}`
        : `${normalizedSign}${text.slice(pos + 1)}`

      if (!signedSlice.slice(1).trim()) {
        throw new DiceError('SYNTAX', `属性「${rawName}${normalizedSign}」缺少调整数值或表达式`)
      }

      const { result, endPos, rawExpr } = evaluatePrefixExpression(
        signedSlice,
        { ...limits, maxDiceCount: remainingDiceBudget },
        rng,
      )
      remainingDiceBudget -= result.diceRolled
      pos += endPos + (hasEq ? 1 : 0)

      ops.push({
        kind: 'delta',
        rawName,
        key,
        expr: rawExpr || result.normalizedExpr,
        delta: result.total,
        detail: result.detail,
      })
      continue
    }

    // 情况 3：直接跟数字（含紧贴链式 `力量60敏捷50` 与空格分隔 `力量 60`）
    const numMatch = /^(\d+)/.exec(text.slice(pos))
    if (numMatch) {
      const value = Number(numMatch[1])
      if (!Number.isSafeInteger(value)) {
        throw new DiceError('LIMIT', `属性「${rawName}」数值超出安全范围`)
      }
      pos += numMatch[0].length
      ops.push({ kind: 'set', rawName, key, value })
      continue
    }

    throw new DiceError('SYNTAX', `属性「${rawName}」后缺少有效数值（遇到「${text.slice(pos, pos + 8)}」）`)
  }

  if (ops.length === 0) {
    throw new DiceError('SYNTAX', '未解析到任何属性设置，示例：.st 力量60 侦查70 hp-3')
  }
  return ops
}

/** 将角色卡属性按核心属性优先、技能按名称排序后格式化输出 */
export function formatSheetAttributes(cardName: string, attrs: SheetAttrs): string {
  const entries = Object.entries(attrs)
  if (entries.length === 0) {
    return `📋 角色卡「${cardName}」暂无属性，使用 .st 力量60 侦查70 录入。`
  }

  const coreSet = new Map<string, number>()
  CORE_STAT_ORDER.forEach((name, idx) => coreSet.set(name, idx))

  const core: Array<[string, number]> = []
  const skills: Array<[string, number]> = []
  for (const item of entries) {
    if (coreSet.has(item[0])) core.push(item)
    else skills.push(item)
  }

  core.sort((a, b) => (coreSet.get(a[0]) ?? 999) - (coreSet.get(b[0]) ?? 999))
  skills.sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))

  const lines = [`📋 角色卡「${cardName}」（共 ${entries.length} 项）`]
  if (core.length > 0) {
    lines.push(`基础：${core.map(([k, v]) => `${k}:${v}`).join(' ')}`)
  }
  if (skills.length > 0) {
    lines.push(`技能：${skills.map(([k, v]) => `${k}:${v}`).join(' ')}`)
  }
  return lines.join('\n')
}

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
    return {
      round: state.round + 1,
      turnIndex: 0,
      entries: state.entries,
    }
  }
  return {
    round: state.round,
    turnIndex: nextIdx,
    entries: state.entries,
  }
}

export function removeInitEntry(state: InitState, name: string): { state: InitState; removed: boolean } {
  const lower = name.trim().toLowerCase()
  const idx = state.entries.findIndex((e) => e.name.toLowerCase() === lower)
  if (idx < 0) return { state, removed: false }

  const nextEntries = [...state.entries.slice(0, idx), ...state.entries.slice(idx + 1)]
  if (nextEntries.length === 0) {
    return { state: emptyInitState(), removed: true }
  }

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

  return {
    state: {
      round: nextRound,
      turnIndex: nextTurn,
      entries: nextEntries,
    },
    removed: true,
  }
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
