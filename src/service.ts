import type { PluginContext, ToolActor } from '@qqbot/sdk'
import { formatCocCheckReply, lookupSheetAttr, type CocSuccessLevel } from './coc.js'
import {
  buildDiceLimits,
  cryptoRandomInt,
  evaluateRollInput,
  formatRollReply,
  type RandomIntFn,
} from './dice.js'
import {
  applySheetMutations,
  listUserCards,
  runScopedCocCheck,
  validateAttrKey,
  type SheetMutation,
} from './sheet.js'
import { getProfile, getSheet, type SheetCardSummary } from './store.js'
import {
  DEFAULT_CARD_NAME,
  DiceError,
  getScopeId,
  normalizeCocRule,
  validateCardName,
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

function mapDiceError(err: DiceError, syntaxCode = `DICE_${err.code}`): { ok: false; code: string; message: string } {
  const code = err.code === 'NOT_FOUND' ? 'ATTR_NOT_FOUND' : err.code === 'SYNTAX' ? syntaxCode : `DICE_${err.code}`
  return { ok: false, code, message: err.message }
}

async function resolveTargetCard(ctx: PluginContext<Config>, scopeId: string, userId: string, requested?: string) {
  const profile = await getProfile(ctx.db, scopeId, userId)
  const activeCard = profile?.activeCard || DEFAULT_CARD_NAME
  return { activeCard, cardName: requested?.trim() || activeCard }
}

async function runSheetGet(
  ctx: PluginContext<Config>,
  scopeId: string,
  userId: string,
  cardName: string,
  keys?: string[],
): Promise<ServiceResult<SheetToolOutput>> {
  const existing = (await getSheet(ctx.db, scopeId, userId, cardName)) ?? {}
  if (!keys || keys.length === 0) {
    return { ok: true, data: { action: 'get', cardName, attributes: existing } }
  }
  const attributes: SheetAttrs = {}
  const missingKeys: string[] = []
  for (const rawKey of keys) {
    const hit = lookupSheetAttr(existing, rawKey)
    if (hit) attributes[hit.key] = hit.value
    else missingKeys.push(rawKey)
  }
  return {
    ok: true,
    data: { action: 'get', cardName, attributes, ...(missingKeys.length > 0 ? { missingKeys } : {}) },
  }
}

function parseSetMutations(attrs: Record<string, number | string>): SheetMutation[] {
  const mutations: SheetMutation[] = []
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    const key = validateAttrKey(rawKey)
    let value: number
    if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
      value = rawVal
    } else if (typeof rawVal === 'string' && /^[+-]?\d+$/.test(rawVal.trim())) {
      value = Number(rawVal.trim())
      if (!Number.isSafeInteger(value)) {
        throw new DiceError('SYNTAX', `set 属性「${rawKey}」的数值超出安全整数范围。`)
      }
    } else {
      throw new DiceError('SYNTAX', `set 属性「${rawKey}」的值必须是安全整数。`)
    }
    mutations.push({ kind: 'set', key, value })
  }
  return mutations
}

function parseAdjustMutations(attrs: Record<string, number | string>): SheetMutation[] {
  const mutations: SheetMutation[] = []
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    const key = validateAttrKey(rawKey)
    if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
      mutations.push({ kind: 'delta', key, expr: String(rawVal), numericDelta: rawVal })
    } else if (typeof rawVal === 'string') {
      const expr = rawVal.trim()
      if (!expr) throw new DiceError('SYNTAX', `属性「${rawKey}」的调整表达式不能为空。`)
      mutations.push({ kind: 'delta', key, expr })
    } else {
      throw new DiceError('SYNTAX', `属性「${rawKey}」的调整值格式无效。`)
    }
  }
  return mutations
}

async function runSheetWrite(
  ctx: PluginContext<Config>,
  scopeId: string,
  userId: string,
  cardName: string,
  action: 'set' | 'adjust',
  attrs: Record<string, number | string> | undefined,
  rng: RandomIntFn,
): Promise<ServiceResult<SheetToolOutput>> {
  if (!attrs || Object.keys(attrs).length === 0) {
    return { ok: false, code: 'INVALID_INPUT', message: `${action} 操作需要非空的 attributes 参数。` }
  }
  try {
    const mutations = action === 'set' ? parseSetMutations(attrs) : parseAdjustMutations(attrs)
    const res = await applySheetMutations({ db: ctx.db, config: ctx.config, scopeId, userId, cardName, mutations, rng })
    if (action === 'set') {
      const updated: Record<string, number> = {}
      for (const item of res.applied) if (item.kind === 'set') updated[item.key] = item.value
      return { ok: true, data: { action: 'set', cardName, updated, attributes: res.attributes } }
    }
    const changes: SheetAdjustChange[] = res.applied
      .filter((item): item is Extract<typeof item, { kind: 'delta' }> => item.kind === 'delta')
      .map(({ key, before, delta, after, detail }) => ({ key, before, delta, after, detail }))
    return { ok: true, data: { action: 'adjust', cardName, changes, attributes: res.attributes } }
  } catch (err) {
    // 仅捕获明确的 DiceError 校验/预算失败；非预期 D1 存储异常向上传播以便工具框架返回 status: 'unknown'
    if (err instanceof DiceError) return mapDiceError(err, 'INVALID_INPUT')
    throw err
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
        return {
          ok: true,
          data: {
            expression: evalResult.normalizedExpr,
            total: evalResult.total,
            totals: evalResult.totals,
            rounds: evalResult.rounds.map((r) => ({ total: r.total, detail: r.detail })),
            detail,
            reason,
            formatted: formatRollReply('骰娘', evalResult, { reasonOverride: reason }),
          },
        }
      } catch (err) {
        if (err instanceof DiceError) return mapDiceError(err)
        throw err
      }
    },

    async check(actor, input, rng = cryptoRandomInt) {
      if (input.bonus !== undefined && input.penalty !== undefined) {
        return { ok: false, code: 'INVALID_INPUT', message: 'bonus（奖励骰）与 penalty（惩罚骰）不能同时指定。' }
      }
      if (input.target !== undefined && (!Number.isSafeInteger(input.target) || input.target < 0 || input.target > 1000)) {
        return { ok: false, code: 'INVALID_INPUT', message: 'target 必须是 0~1000 之间的整数。' }
      }
      const skillName = input.skill?.trim() || undefined
      const bonusPenalty =
        input.bonus !== undefined
          ? ({ mode: 'b', count: input.bonus } as const)
          : input.penalty !== undefined
            ? ({ mode: 'p', count: input.penalty } as const)
            : undefined

      try {
        const { actorName, activeCard, execution: res } = await runScopedCocCheck({
          db: ctx.db,
          config: ctx.config,
          scopeId: getScopeId(actor),
          userId: actor.userId,
          ...(skillName ? { skillName } : {}),
          ...(input.target !== undefined ? { explicitTarget: input.target } : {}),
          ...(input.modifier !== undefined ? { modifier: input.modifier } : {}),
          ...(bonusPenalty ? { bonusPenalty } : {}),
          ...(input.rule !== undefined ? { ruleOverride: normalizeCocRule(input.rule) } : {}),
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
        if (err instanceof DiceError) return mapDiceError(err, 'INVALID_INPUT')
        throw err
      }
    },

    async sheet(actor, input, rng = cryptoRandomInt) {
      if (input.cardName !== undefined) {
        const cardErr = validateCardName(input.cardName)
        if (cardErr) return { ok: false, code: 'INVALID_INPUT', message: cardErr }
      }

      const scopeId = getScopeId(actor)
      const { activeCard, cardName } = await resolveTargetCard(ctx, scopeId, actor.userId, input.cardName)

      switch (input.action) {
        case 'list_cards':
          return {
            ok: true,
            data: { action: 'list_cards', activeCard, cards: await listUserCards(ctx.db, scopeId, actor.userId, activeCard) },
          }
        case 'get':
          return runSheetGet(ctx, scopeId, actor.userId, cardName, input.keys)
        case 'set':
        case 'adjust':
          return runSheetWrite(ctx, scopeId, actor.userId, cardName, input.action, input.attributes, rng)
        default:
          return { ok: false, code: 'INVALID_INPUT', message: `不支持的 action：${String(input.action)}` }
      }
    },
  }
}
