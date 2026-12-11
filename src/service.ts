import type { PluginContext, ToolActor } from '@qqbot/sdk'
import {
  executeCocCheck,
  formatCocCheckReply,
  lookupSheetAttr,
  normalizeAttrName,
  type CocSuccessLevel,
} from './coc.js'
import {
  cryptoRandomInt,
  DiceError,
  evaluateRollInput,
  evaluateStrictExpression,
  formatRollReply,
  type RandomIntFn,
} from './dice.js'
import { buildDiceLimits } from './handlers.js'
import {
  getGroupSettings,
  getProfile,
  getSheet,
  listSheetCards,
  MAX_ATTR_NAME_LENGTH,
  MAX_ATTRS_PER_CARD,
  MAX_CARDS_PER_USER,
  upsertSheet,
  type SheetCardSummary,
} from './store.js'
import {
  DEFAULT_CARD_NAME,
  getScopeId,
  normalizeCocRule,
  validateCardName,
  validateDisplayLabel,
  type CocHouseRule,
  type Config,
  type SheetAttrs,
} from './types.js'

export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string }

export interface RollToolInput {
  expression?: string
  reason?: string
  defaultSides?: number
}

export interface RollToolOutput {
  expression: string
  total: number
  totals: number[]
  rounds: Array<{ total: number; detail: string }>
  detail: string
  reason: string
  formatted: string
}

export interface CheckToolInput {
  skill?: string
  target?: number
  modifier?: number
  bonus?: number
  penalty?: number
  rule?: number
}

export interface CheckToolOutput {
  skill: string
  canonicalSkill: string | null
  cardName: string
  baseTarget: number
  modifier: number
  target: number
  roll: number
  level: CocSuccessLevel
  success: boolean
  isCritical: boolean
  isFumble: boolean
  rule: CocHouseRule
  detail: string
  formatted: string
}

export interface SheetToolInput {
  action: 'get' | 'set' | 'adjust' | 'list_cards'
  cardName?: string
  attributes?: Record<string, number | string>
  keys?: string[]
}

export interface SheetAdjustChange {
  key: string
  before: number
  delta: number
  after: number
  detail: string
}

export type SheetToolOutput =
  | { action: 'list_cards'; activeCard: string; cards: SheetCardSummary[] }
  | { action: 'get'; cardName: string; attributes: SheetAttrs; missingKeys?: string[] }
  | { action: 'set'; cardName: string; updated: Record<string, number>; attributes: SheetAttrs }
  | { action: 'adjust'; cardName: string; changes: SheetAdjustChange[]; attributes: SheetAttrs }

export interface DiceService {
  roll(input: RollToolInput, rng?: RandomIntFn): ServiceResult<RollToolOutput>
  check(actor: ToolActor, input: CheckToolInput, rng?: RandomIntFn): Promise<ServiceResult<CheckToolOutput>>
  sheet(actor: ToolActor, input: SheetToolInput, rng?: RandomIntFn): Promise<ServiceResult<SheetToolOutput>>
}

function diceErrorResult(err: DiceError): { ok: false; code: string; message: string } {
  return { ok: false, code: `DICE_${err.code}`, message: err.message }
}

function validateAttrKeyInput(rawKey: string): { key: string } | { error: string } {
  const err = validateDisplayLabel(rawKey, '属性名', MAX_ATTR_NAME_LENGTH)
  if (err) return { error: err }
  const key = normalizeAttrName(rawKey)
  if (!key) return { error: `属性名无效：「${rawKey}」` }
  return { key }
}

export function createDiceService(ctx: PluginContext<Config>): DiceService {
  return {
    roll(input, rng = cryptoRandomInt) {
      try {
        const limits = buildDiceLimits(ctx.config, input.defaultSides)
        const evalResult = evaluateRollInput(input.expression ?? '', limits, rng)
        const reason = input.reason?.trim() || evalResult.reason
        const detail =
          evalResult.rounds.length === 1
            ? evalResult.rounds[0]!.detail
            : evalResult.rounds.map((r, i) => `#${i + 1}:${r.detail}=${r.total}`).join(' | ')
        const formatted = formatRollReply('骰娘', evalResult, { reasonOverride: reason })
        return {
          ok: true,
          data: {
            expression: evalResult.normalizedExpr,
            total: evalResult.total,
            totals: evalResult.totals,
            rounds: evalResult.rounds.map((r) => ({ total: r.total, detail: r.detail })),
            detail,
            reason,
            formatted,
          },
        }
      } catch (err) {
        if (err instanceof DiceError) return diceErrorResult(err)
        throw err
      }
    },

    async check(actor, input, rng = cryptoRandomInt) {
      if (input.bonus !== undefined && input.penalty !== undefined) {
        return { ok: false, code: 'INVALID_INPUT', message: 'bonus（奖励骰）与 penalty（惩罚骰）不能同时指定。' }
      }
      const rawSkill = input.skill?.trim()
      if (!rawSkill && input.target === undefined) {
        return { ok: false, code: 'INVALID_INPUT', message: '请至少提供 skill（技能名）或 target（目标值）。' }
      }

      const scopeId = getScopeId(actor)
      const [profile, group] = await Promise.all([
        getProfile(ctx.db, scopeId, actor.userId),
        getGroupSettings(ctx.db, scopeId),
      ])
      const activeCard = profile?.activeCard || DEFAULT_CARD_NAME
      const actorName = profile?.nickname?.trim() || '调查员'

      const rule: CocHouseRule =
        input.rule !== undefined
          ? normalizeCocRule(input.rule)
          : (group.cocRule ?? normalizeCocRule(ctx.config.default_coc_rule, 0))

      let baseTarget: number
      let skillLabel: string
      let canonicalSkill: string | null = null

      if (input.target !== undefined) {
        if (!Number.isSafeInteger(input.target) || input.target < 0 || input.target > 1000) {
          return { ok: false, code: 'INVALID_INPUT', message: 'target 必须是 0~1000 之间的整数。' }
        }
        baseTarget = input.target
        skillLabel = rawSkill || '检定'
        canonicalSkill = rawSkill ? normalizeAttrName(rawSkill) : null
      } else {
        canonicalSkill = normalizeAttrName(rawSkill!)
        const sheet = await getSheet(ctx.db, scopeId, actor.userId, activeCard)
        const hit = sheet ? lookupSheetAttr(sheet, rawSkill!) : null
        if (!hit) {
          return {
            ok: false,
            code: 'ATTR_NOT_FOUND',
            message: `角色卡「${activeCard}」中未找到属性「${rawSkill}」，请先录入角色卡或传入显式 target。`,
          }
        }
        baseTarget = hit.value
        skillLabel = rawSkill!
      }

      const bonusPenalty =
        input.bonus !== undefined
          ? ({ mode: 'b', count: input.bonus } as const)
          : input.penalty !== undefined
            ? ({ mode: 'p', count: input.penalty } as const)
            : undefined

      try {
        const res = executeCocCheck({
          skillLabel,
          canonicalSkill,
          baseTarget,
          modifier: input.modifier ?? 0,
          ...(bonusPenalty ? { bonusPenalty } : {}),
          rule,
          rng,
        })

        return {
          ok: true,
          data: {
            skill: res.skillLabel,
            canonicalSkill: res.canonicalSkill,
            cardName: activeCard,
            baseTarget: res.baseTarget,
            modifier: res.modifier,
            target: res.target,
            roll: res.roll,
            level: res.judgment.level,
            success: res.judgment.success,
            isCritical: res.judgment.isCritical,
            isFumble: res.judgment.isFumble,
            rule: res.rule,
            detail: res.detail,
            formatted: formatCocCheckReply(actorName, res),
          },
        }
      } catch (err) {
        if (err instanceof DiceError) return diceErrorResult(err)
        throw err
      }
    },

    async sheet(actor, input, rng = cryptoRandomInt) {
      if (input.cardName !== undefined) {
        const cardErr = validateCardName(input.cardName)
        if (cardErr) {
          return { ok: false, code: 'INVALID_INPUT', message: cardErr }
        }
      }

      const scopeId = getScopeId(actor)
      const profile = await getProfile(ctx.db, scopeId, actor.userId)
      const activeCard = profile?.activeCard || DEFAULT_CARD_NAME
      const cardName = input.cardName?.trim() || activeCard

      if (input.action === 'list_cards') {
        const cards = await listSheetCards(ctx.db, scopeId, actor.userId)
        if (!cards.some((c) => c.cardName === activeCard)) {
          cards.unshift({ cardName: activeCard, attrCount: 0, updatedAt: 0 })
        }
        return {
          ok: true,
          data: { action: 'list_cards', activeCard, cards },
        }
      }

      // 注意区分 null（新卡，未持久化）与 {}（已存在的空卡），以便检查角色卡上限
      const existingRow = await getSheet(ctx.db, scopeId, actor.userId, cardName)
      const existing: SheetAttrs = existingRow ?? {}

      if (input.action === 'get') {
        if (!input.keys || input.keys.length === 0) {
          return {
            ok: true,
            data: { action: 'get', cardName, attributes: existing },
          }
        }
        const picked: SheetAttrs = {}
        const missingKeys: string[] = []
        for (const rawKey of input.keys) {
          const hit = lookupSheetAttr(existing, rawKey)
          if (hit) picked[hit.key] = hit.value
          else missingKeys.push(rawKey)
        }
        return {
          ok: true,
          data: {
            action: 'get',
            cardName,
            attributes: picked,
            ...(missingKeys.length > 0 ? { missingKeys } : {}),
          },
        }
      }

      if (input.action !== 'set' && input.action !== 'adjust') {
        return { ok: false, code: 'INVALID_INPUT', message: `不支持的 action：${String(input.action)}` }
      }

      const attrsInput = input.attributes
      if (!attrsInput || Object.keys(attrsInput).length === 0) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          message: `${input.action} 操作需要非空的 attributes 参数。`,
        }
      }

      const rawEntries = Object.entries(attrsInput)
      if (rawEntries.length > MAX_ATTRS_PER_CARD) {
        return {
          ok: false,
          code: 'DICE_LIMIT',
          message: `单次最多操作 ${MAX_ATTRS_PER_CARD} 项属性。`,
        }
      }

      // 写操作前先统一校验所有键名与合并后的属性上限，再掷骰或写入
      const normalizedEntries: Array<{ rawKey: string; key: string; rawVal: number | string }> = []
      const projectedKeys = new Set(Object.keys(existing))
      for (const [rawKey, rawVal] of rawEntries) {
        const checked = validateAttrKeyInput(rawKey)
        if ('error' in checked) {
          return { ok: false, code: 'INVALID_INPUT', message: checked.error }
        }
        projectedKeys.add(checked.key)
        normalizedEntries.push({ rawKey, key: checked.key, rawVal })
      }
      if (projectedKeys.size > MAX_ATTRS_PER_CARD) {
        return {
          ok: false,
          code: 'DICE_LIMIT',
          message: `单张角色卡最多保存 ${MAX_ATTRS_PER_CARD} 项属性。`,
        }
      }

      // 若目标卡尚未创建，校验单用户每会话最大角色卡数配额（与 .pc new 一致）
      if (existingRow === null) {
        const cards = await listSheetCards(ctx.db, scopeId, actor.userId)
        if (cards.length >= MAX_CARDS_PER_USER) {
          return {
            ok: false,
            code: 'DICE_LIMIT',
            message: `每个会话最多创建 ${MAX_CARDS_PER_USER} 张角色卡，请先删除不需要的卡。`,
          }
        }
      }

      if (input.action === 'set') {
        const next: SheetAttrs = { ...existing }
        const updated: Record<string, number> = {}
        for (const { rawKey, key, rawVal } of normalizedEntries) {
          let num: number
          if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
            num = rawVal
          } else if (typeof rawVal === 'string' && /^[+-]?\d+$/.test(rawVal.trim())) {
            num = Number(rawVal.trim())
            if (!Number.isSafeInteger(num)) {
              return { ok: false, code: 'INVALID_INPUT', message: `set 属性「${rawKey}」的数值超出安全整数范围。` }
            }
          } else {
            return { ok: false, code: 'INVALID_INPUT', message: `set 属性「${rawKey}」的值必须是安全整数。` }
          }
          next[key] = num
          updated[key] = num
        }
        // D1 写入若抛出非预期存储异常，直接向上传播以便工具框架返回 status: 'unknown'
        await upsertSheet(ctx.db, scopeId, actor.userId, cardName, next)
        return {
          ok: true,
          data: { action: 'set', cardName, updated, attributes: next },
        }
      }

      // adjust：直接按有符号表达式求值并共享全局单次总骰子预算
      const group = await getGroupSettings(ctx.db, scopeId)
      const limits = buildDiceLimits(ctx.config, group.defaultDice)
      let remainingDiceBudget = limits.maxDiceCount
      const next: SheetAttrs = { ...existing }
      const changes: SheetAdjustChange[] = []

      try {
        for (const { rawKey, key, rawVal } of normalizedEntries) {
          const before = next[key] ?? 0
          let delta: number
          let detail: string

          if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
            delta = rawVal
            detail = String(rawVal)
          } else if (typeof rawVal === 'string') {
            const expr = rawVal.trim()
            if (!expr) {
              return { ok: false, code: 'INVALID_INPUT', message: `属性「${rawKey}」的调整表达式不能为空。` }
            }
            const evalRes = evaluateStrictExpression(
              expr,
              { ...limits, maxDiceCount: remainingDiceBudget },
              rng,
            )
            remainingDiceBudget -= evalRes.diceRolled
            delta = evalRes.total
            detail = evalRes.detail
          } else {
            return { ok: false, code: 'INVALID_INPUT', message: `属性「${rawKey}」的调整值格式无效。` }
          }

          const after = before + delta
          if (!Number.isSafeInteger(after)) {
            return { ok: false, code: 'DICE_LIMIT', message: `属性「${rawKey}」调整后的数值超出安全整数范围。` }
          }
          next[key] = after
          changes.push({ key, before, delta, after, detail })
        }
      } catch (err) {
        if (err instanceof DiceError) return diceErrorResult(err)
        throw err
      }

      await upsertSheet(ctx.db, scopeId, actor.userId, cardName, next)
      return {
        ok: true,
        data: { action: 'adjust', cardName, changes, attributes: next },
      }
    },
  }
}
