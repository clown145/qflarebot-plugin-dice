import type { PluginDB } from '@qqbot/sdk'
import {
  CORE_STAT_ORDER,
  executeCocCheck,
  lookupSheetAttr,
  normalizeAttrName,
  type CocCheckExecution,
} from './coc.js'
import {
  buildDiceLimits,
  cryptoRandomInt,
  evaluateStrictExpression,
  scanPrefixExpression,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import {
  getGroupSettings,
  getProfile,
  getSheet,
  listSheetCards,
  MAX_ATTRS_PER_CARD,
  MAX_CARDS_PER_USER,
  upsertSheet,
  type SheetCardSummary,
} from './store.js'
import {
  DEFAULT_CARD_NAME,
  DiceError,
  isReservedObjectKey,
  normalizeCocRule,
  normalizeOps,
  validateDisplayLabel,
  type CocHouseRule,
  type Config,
  type SheetAttrs,
} from './types.js'

const MAX_ATTR_NAME_LENGTH = 40
const CORE_STAT_INDEX = new Map<string, number>(CORE_STAT_ORDER.map((name, idx) => [name, idx]))
const NAME_CHAR_RE = /[\u4e00-\u9fa5a-zA-Z_]/

export type SheetMutation =
  | { kind: 'set'; key: string; value: number }
  | { kind: 'delta'; key: string; expr: string; numericDelta?: number }

type AppliedSheetMutation =
  | { kind: 'set'; key: string; value: number }
  | { kind: 'delta'; key: string; before: number; delta: number; after: number; expr: string; detail: string }

interface SheetMutationResult {
  cardName: string
  attributes: SheetAttrs
  applied: AppliedSheetMutation[]
}

export function validateAttrKey(rawKey: string): string {
  const err = validateDisplayLabel(rawKey, '属性名', MAX_ATTR_NAME_LENGTH)
  if (err) throw new DiceError('SYNTAX', err)
  const key = normalizeAttrName(rawKey)
  if (!key || isReservedObjectKey(key) || isReservedObjectKey(rawKey.trim().toLowerCase())) {
    throw new DiceError('SYNTAX', `属性名无效或使用了保留字：「${rawKey}」`)
  }
  return key
}

function parseSafeIntToken(raw: string, rawName: string): number {
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new DiceError('LIMIT', `属性「${rawName}」数值超出安全范围`)
  return value
}

/**
 * 纯解析 .st 属性语句（不掷骰），以便调用方在掷骰前统一检查角色卡数与 200 项属性配额。
 * 支持 `力量60敏捷50`、`STR:60 san=65`、`hp-2-3`、`hp-1d4-2`、`san+1d3`。
 */
export function parseStOperations(rawText: string, limits: DiceLimits): SheetMutation[] {
  const text = normalizeOps(rawText).trim()
  const ops: SheetMutation[] = []
  let pos = 0

  while (pos < text.length) {
    while (pos < text.length && /[\s,，;；]/.test(text[pos]!)) pos += 1
    if (pos >= text.length) break

    if (ops.length >= MAX_ATTRS_PER_CARD) {
      throw new DiceError('LIMIT', `单次最多操作 ${MAX_ATTRS_PER_CARD} 项属性`)
    }

    const nameStart = pos
    while (pos < text.length && NAME_CHAR_RE.test(text[pos]!)) pos += 1
    const rawName = text.slice(nameStart, pos)
    if (!rawName) throw new DiceError('SYNTAX', `无法解析属性片段：「${text.slice(pos, pos + 16)}」`)
    const key = validateAttrKey(rawName)

    while (pos < text.length && /\s/.test(text[pos]!)) pos += 1
    const next = text[pos]
    if (next === undefined) throw new DiceError('SYNTAX', `属性「${rawName}」缺少数值`)

    if (next === ':' || next === '=') {
      pos += 1
      while (pos < text.length && /\s/.test(text[pos]!)) pos += 1
      const numMatch = /^([+-]?\d+)/.exec(text.slice(pos))
      if (!numMatch) throw new DiceError('SYNTAX', `属性「${rawName}」后需要整数数值`)
      pos += numMatch[0].length
      ops.push({ kind: 'set', key, value: parseSafeIntToken(numMatch[1]!, rawName) })
      continue
    }

    if (next === '+' || next === '-') {
      const hasEq = text[pos + 1] === '='
      const signedSlice = hasEq ? `${next}${text.slice(pos + 2)}` : text.slice(pos)
      if (!signedSlice.slice(1).trim()) {
        throw new DiceError('SYNTAX', `属性「${rawName}${next}」缺少调整数值或表达式`)
      }
      const { rawExpr, endPos } = scanPrefixExpression(signedSlice, limits)
      pos += endPos + (hasEq ? 1 : 0)
      ops.push({ kind: 'delta', key, expr: rawExpr })
      continue
    }

    const numMatch = /^(\d+)/.exec(text.slice(pos))
    if (numMatch) {
      pos += numMatch[0].length
      ops.push({ kind: 'set', key, value: parseSafeIntToken(numMatch[1]!, rawName) })
      continue
    }

    throw new DiceError('SYNTAX', `属性「${rawName}」后缺少有效数值（遇到「${text.slice(pos, pos + 8)}」）`)
  }

  if (ops.length === 0) throw new DiceError('SYNTAX', '未解析到任何属性设置，示例：.st 力量60 侦查70 hp-3')
  return ops
}

/** 将批量变更中的键映射回角色卡已有同义键（避免历史 `san` 与 `理智` 产生双键或误报超限） */
function resolveMutationKeys(existing: SheetAttrs, mutations: SheetMutation[]): SheetMutation[] {
  return mutations.map((m) => ({
    ...m,
    key: lookupSheetAttr(existing, m.key)?.key ?? m.key,
  }))
}

/** 共享纯求值器：在配额校验之后按序求值 set/delta，共享单次总骰数预算并校验安全整数 */
export function evaluateSheetMutations(
  existing: SheetAttrs,
  mutations: SheetMutation[],
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): { attributes: SheetAttrs; applied: AppliedSheetMutation[] } {
  const resolved = resolveMutationKeys(existing, mutations)
  let remainingDiceBudget = limits.maxDiceCount
  const next: SheetAttrs = { ...existing }
  const applied: AppliedSheetMutation[] = []

  for (const m of resolved) {
    if (m.kind === 'set') {
      next[m.key] = m.value
      applied.push({ kind: 'set', key: m.key, value: m.value })
      continue
    }

    const before = Object.hasOwn(next, m.key) ? next[m.key]! : 0
    let delta: number
    let detail: string
    if (m.numericDelta !== undefined) {
      delta = m.numericDelta
      detail = String(delta)
    } else {
      const res = evaluateStrictExpression(m.expr, { ...limits, remainingDiceBudget }, rng)
      remainingDiceBudget -= res.diceRolled
      delta = res.total
      detail = res.detail
    }

    const after = before + delta
    if (!Number.isSafeInteger(after)) {
      throw new DiceError('LIMIT', `属性「${m.key}」调整后的数值超出安全整数范围`)
    }
    next[m.key] = after
    applied.push({ kind: 'delta', key: m.key, before, delta, after, expr: m.expr, detail })
  }

  return { attributes: next, applied }
}

/**
 * 角色卡写入共享用例（.st 与 dice.sheet 共用）：
 * 1. 先解析历史别名键并检查单卡属性上限（200）与新建卡配额（20），通过后才掷骰；
 * 2. 所有 delta 表达式通过 evaluateSheetMutations 共享单次总骰子预算并校验安全整数；
 * 3. 非预期 D1 写入异常直接上抛（确保工具框架归类为 status: 'unknown'）。
 */
export async function applySheetMutations(params: {
  db: PluginDB
  config: Config
  scopeId: string
  userId: string
  cardName: string
  mutations: SheetMutation[]
  rng?: RandomIntFn
}): Promise<SheetMutationResult> {
  const { db, config, scopeId, userId, cardName, mutations } = params
  if (mutations.length > MAX_ATTRS_PER_CARD) {
    throw new DiceError('LIMIT', `单次最多操作 ${MAX_ATTRS_PER_CARD} 项属性`)
  }

  const existingRow = await getSheet(db, scopeId, userId, cardName)
  const existing: SheetAttrs = existingRow ?? {}
  const resolved = resolveMutationKeys(existing, mutations)

  const projectedKeys = new Set(Object.keys(existing))
  for (const m of resolved) projectedKeys.add(m.key)
  if (projectedKeys.size > MAX_ATTRS_PER_CARD) {
    throw new DiceError('LIMIT', `单张角色卡最多保存 ${MAX_ATTRS_PER_CARD} 项属性`)
  }

  if (existingRow === null) {
    const cards = await listSheetCards(db, scopeId, userId)
    if (cards.length >= MAX_CARDS_PER_USER) {
      throw new DiceError('LIMIT', `每个会话最多创建 ${MAX_CARDS_PER_USER} 张角色卡，请先删除不需要的卡。`)
    }
  }

  const hasExprDelta = resolved.some((m) => m.kind === 'delta' && m.numericDelta === undefined)
  const limits = hasExprDelta
    ? buildDiceLimits(config, (await getGroupSettings(db, scopeId)).defaultDice)
    : buildDiceLimits(config)

  const { attributes, applied } = evaluateSheetMutations(existing, resolved, limits, params.rng ?? cryptoRandomInt)
  await upsertSheet(db, scopeId, userId, cardName, attributes)
  return { cardName, attributes, applied }
}

/** 列出用户在当前会话的角色卡，确保当前激活卡（即使尚未落库）始终可见 */
export async function listUserCards(
  db: PluginDB,
  scopeId: string,
  userId: string,
  activeCard: string,
): Promise<SheetCardSummary[]> {
  const cards = await listSheetCards(db, scopeId, userId)
  if (!cards.some((c) => c.cardName === activeCard)) {
    cards.unshift({ cardName: activeCard, attrCount: 0, updatedAt: 0 })
  }
  return cards
}

/** 将角色卡属性按核心属性优先、技能按名称排序后格式化输出 */
export function formatSheetAttributes(cardName: string, attrs: SheetAttrs): string {
  const entries = Object.entries(attrs)
  if (entries.length === 0) {
    return `📋 角色卡「${cardName}」暂无属性，使用 .st 力量60 侦查70 录入。`
  }

  const core: Array<[string, number]> = []
  const skills: Array<[string, number]> = []
  for (const item of entries) (CORE_STAT_INDEX.has(item[0]) ? core : skills).push(item)

  core.sort((a, b) => (CORE_STAT_INDEX.get(a[0]) ?? 999) - (CORE_STAT_INDEX.get(b[0]) ?? 999))
  skills.sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))

  const lines = [`📋 角色卡「${cardName}」（共 ${entries.length} 项）`]
  if (core.length > 0) lines.push(`基础：${core.map(([k, v]) => `${k}:${v}`).join(' ')}`)
  if (skills.length > 0) lines.push(`技能：${skills.map(([k, v]) => `${k}:${v}`).join(' ')}`)
  return lines.join('\n')
}

interface ScopedCocCheckResult {
  actorName: string
  activeCard: string
  execution: CocCheckExecution
}

/** 共享 COC7 检定用例（.ra/.rc 与 dice.check 共用）：统一读取昵称、激活卡、会话房规与技能属性 */
export async function runScopedCocCheck(params: {
  db: PluginDB
  config: Config
  scopeId: string
  userId: string
  fallbackName?: string
  skillName?: string
  explicitTarget?: number
  modifier?: number
  bonusPenalty?: { mode: 'b' | 'p'; count: number }
  ruleOverride?: CocHouseRule
  rng?: RandomIntFn
}): Promise<ScopedCocCheckResult> {
  const [profile, group] = await Promise.all([
    getProfile(params.db, params.scopeId, params.userId),
    getGroupSettings(params.db, params.scopeId),
  ])
  const activeCard = profile?.activeCard || DEFAULT_CARD_NAME
  const actorName = profile?.nickname?.trim() || params.fallbackName || '调查员'
  const rule: CocHouseRule =
    params.ruleOverride ?? group.cocRule ?? normalizeCocRule(params.config.default_coc_rule, 0)

  let baseTarget: number
  let skillLabel: string
  let canonicalSkill: string | null = null

  if (params.explicitTarget !== undefined) {
    baseTarget = params.explicitTarget
    skillLabel = params.skillName || '检定'
    canonicalSkill = params.skillName ? normalizeAttrName(params.skillName) : null
  } else if (params.skillName) {
    canonicalSkill = normalizeAttrName(params.skillName)
    const sheet = await getSheet(params.db, params.scopeId, params.userId, activeCard)
    const hit = sheet ? lookupSheetAttr(sheet, params.skillName) : null
    if (!hit) {
      throw new DiceError(
        'NOT_FOUND',
        `角色卡「${activeCard}」中未找到属性「${params.skillName}」，请先用 .st ${params.skillName}60 录入，或指定临时目标值。`,
      )
    }
    baseTarget = hit.value
    skillLabel = params.skillName
  } else {
    throw new DiceError('SYNTAX', '请至少提供技能名或目标值，例如：.ra 侦查、.ra 侦查 60、.ra b 侦查')
  }

  const execution = executeCocCheck({
    skillLabel,
    canonicalSkill,
    baseTarget,
    modifier: params.modifier ?? 0,
    ...(params.bonusPenalty ? { bonusPenalty: params.bonusPenalty } : {}),
    rule,
    rng: params.rng ?? cryptoRandomInt,
  })
  return { actorName, activeCard, execution }
}
