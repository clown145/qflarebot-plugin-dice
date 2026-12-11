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
  upsertSheet,
  type SheetCardSummary,
} from './store.js'
import {
  DEFAULT_CARD_NAME,
  getScopeId,
  normalizeCocRule,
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

function toServiceError(err: unknown): { ok: false; code: string; message: string } {
  if (err instanceof DiceError) {
    return { ok: false, code: `DICE_${err.code}`, message: err.message }
  }
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: err instanceof Error ? err.message : String(err),
  }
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
        return toServiceError(err)
      }
    },

    async check(actor, input, rng = cryptoRandomInt) {
      try {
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
          baseTarget = Math.trunc(input.target)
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
        return toServiceError(err)
      }
    },

    async sheet(actor, input, rng = cryptoRandomInt) {
      try {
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

        const existing = (await getSheet(ctx.db, scopeId, actor.userId, cardName)) ?? {}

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

        const attrsInput = input.attributes
        if (!attrsInput || Object.keys(attrsInput).length === 0) {
          return {
            ok: false,
            code: 'INVALID_INPUT',
            message: `${input.action} 操作需要非空的 attributes 参数。`,
          }
        }

        if (input.action === 'set') {
          const next: SheetAttrs = { ...existing }
          const updated: Record<string, number> = {}
          for (const [rawKey, rawVal] of Object.entries(attrsInput)) {
            const key = normalizeAttrName(rawKey)
            if (!key) {
              return { ok: false, code: 'INVALID_INPUT', message: `属性名无效：「${rawKey}」` }
            }
            let num: number
            if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
              num = rawVal
            } else if (typeof rawVal === 'string' && /^[+-]?\d+$/.test(rawVal.trim())) {
              num = Number(rawVal.trim())
            } else {
              return { ok: false, code: 'INVALID_INPUT', message: `set 属性「${rawKey}」的值必须是整数。` }
            }
            next[key] = num
            updated[key] = num
          }
          await upsertSheet(ctx.db, scopeId, actor.userId, cardName, next)
          return {
            ok: true,
            data: { action: 'set', cardName, updated, attributes: next },
          }
        }

        if (input.action === 'adjust') {
          const group = await getGroupSettings(ctx.db, scopeId)
          const limits = buildDiceLimits(ctx.config, group.defaultDice)
          const next: SheetAttrs = { ...existing }
          const changes: SheetAdjustChange[] = []

          for (const [rawKey, rawVal] of Object.entries(attrsInput)) {
            const key = normalizeAttrName(rawKey)
            if (!key) {
              return { ok: false, code: 'INVALID_INPUT', message: `属性名无效：「${rawKey}」` }
            }
            const before = next[key] ?? 0
            let delta: number
            let detail: string

            if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
              delta = rawVal
              detail = String(rawVal)
            } else if (typeof rawVal === 'string') {
              const expr = rawVal.trim().replace(/^＋/, '+').replace(/^－/, '-')
              if (!expr) {
                return { ok: false, code: 'INVALID_INPUT', message: `属性「${rawKey}」的调整表达式不能为空。` }
              }
              if (expr.startsWith('-')) {
                const evalRes = evaluateStrictExpression(expr.slice(1), limits, rng)
                delta = -evalRes.total
                detail = `-${evalRes.detail}`
              } else if (expr.startsWith('+')) {
                const evalRes = evaluateStrictExpression(expr.slice(1), limits, rng)
                delta = evalRes.total
                detail = `+${evalRes.detail}`
              } else {
                const evalRes = evaluateStrictExpression(expr, limits, rng)
                delta = evalRes.total
                detail = evalRes.detail
              }
            } else {
              return { ok: false, code: 'INVALID_INPUT', message: `属性「${rawKey}」的调整值格式无效。` }
            }

            const after = before + delta
            next[key] = after
            changes.push({ key, before, delta, after, detail })
          }

          await upsertSheet(ctx.db, scopeId, actor.userId, cardName, next)
          return {
            ok: true,
            data: { action: 'adjust', cardName, changes, attributes: next },
          }
        }

        return { ok: false, code: 'INVALID_INPUT', message: `不支持的 action：${String(input.action)}` }
      } catch (err) {
        return toServiceError(err)
      }
    },
  }
}
