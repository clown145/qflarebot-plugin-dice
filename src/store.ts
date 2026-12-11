import type { PluginDB } from '@qqbot/sdk'
import {
  DEFAULT_CARD_NAME,
  DiceError,
  isReservedObjectKey,
  normalizeCocRule,
  type CocHouseRule,
  type GroupSettings,
  type InitEntry,
  type InitState,
  type SheetAttrs,
  type UserProfile,
} from './types.js'

const BIND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 32 = 2^5，字节掩码无取模偏差
const BIND_CODE_LENGTH = 6
const BIND_CODE_TTL_MS = 5 * 60_000
export const MAX_ATTRS_PER_CARD = 200
export const MAX_CARDS_PER_USER = 20

const SCHEMA_SQL = `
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
    if (!isReservedObjectKey(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.trunc(v)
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
  return row ? parseSheetAttrs(row.attrs_json) : null
}

export async function upsertSheet(
  db: PluginDB,
  scopeId: string,
  userId: string,
  cardName: string,
  attrs: SheetAttrs,
  now = Date.now(),
): Promise<void> {
  if (Object.keys(attrs).length > MAX_ATTRS_PER_CARD) {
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

export async function listSheetCards(db: PluginDB, scopeId: string, userId: string): Promise<SheetCardSummary[]> {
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

export async function deleteSheet(db: PluginDB, scopeId: string, userId: string, cardName: string): Promise<boolean> {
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
): Promise<void> {
  const cards = await listSheetCards(db, scopeId, userId)
  if (cards.some((c) => c.cardName === cardName)) {
    throw new DiceError('SYNTAX', `角色卡「${cardName}」已存在，请使用 .pc tag ${cardName} 切换。`)
  }
  if (cards.length >= MAX_CARDS_PER_USER) {
    throw new DiceError('LIMIT', `每个会话最多创建 ${MAX_CARDS_PER_USER} 张角色卡，请先删除不需要的卡。`)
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
    return { scopeId, defaultDice: null, cocRule: null, init: emptyInitState(), updatedAt: 0 }
  }
  return {
    scopeId: row.scope_id,
    defaultDice: typeof row.default_dice === 'number' ? row.default_dice : null,
    cocRule: typeof row.coc_rule === 'number' ? normalizeCocRule(row.coc_rule) : null,
    init: parseInitState(row.init_json),
    updatedAt: row.updated_at,
  }
}

interface GroupSettingsPatch {
  defaultDice?: number | null
  cocRule?: CocHouseRule | null
  init?: InitState
}

/** 按列局部 UPSERT 会话设置，避免并发 .ri / .setcoc / /dice default 相互覆盖 */
export async function patchGroupSettings(
  db: PluginDB,
  scopeId: string,
  patch: GroupSettingsPatch,
  now = Date.now(),
): Promise<void> {
  const updates = ['updated_at = excluded.updated_at']
  if (patch.defaultDice !== undefined) updates.push('default_dice = excluded.default_dice')
  if (patch.cocRule !== undefined) updates.push('coc_rule = excluded.coc_rule')
  if (patch.init !== undefined) updates.push('init_json = excluded.init_json')

  await db.run(
    `INSERT INTO {groups} (scope_id, default_dice, coc_rule, init_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_id) DO UPDATE SET ${updates.join(', ')}`,
    scopeId,
    patch.defaultDice ?? null,
    patch.cocRule ?? null,
    JSON.stringify(patch.init ?? emptyInitState()),
    now,
  )
}

export async function getDmLink(db: PluginDB, groupUserId: string): Promise<string | null> {
  const row = await db.first<{ c2c_user_id: string }>(
    'SELECT c2c_user_id FROM {dm_links} WHERE group_user_id = ?',
    groupUserId,
  )
  return row?.c2c_user_id ?? null
}

function generateBindCode(rng?: (min: number, max: number) => number): string {
  if (rng) {
    let code = ''
    for (let i = 0; i < BIND_CODE_LENGTH; i++) {
      code += BIND_CODE_ALPHABET[rng(0, BIND_CODE_ALPHABET.length - 1)]!
    }
    return code
  }
  const bytes = new Uint8Array(BIND_CODE_LENGTH)
  crypto.getRandomValues(bytes)
  let code = ''
  for (const b of bytes) code += BIND_CODE_ALPHABET[b & 31]!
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
  rng?: (min: number, max: number) => number,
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
    if (res.changes === 1) return { code, expiresAt }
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
