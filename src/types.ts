import type { JsonSchema, Session } from '@qqbot/sdk'

export type CocHouseRule = 0 | 1 | 2 | 3 | 4 | 5

export interface Config {
  default_dice: number
  default_coc_rule: CocHouseRule
  max_dice_count: number
  max_dice_sides: number
  max_rounds: number
  allow_member_clear_init: boolean
  enable_buttons: boolean
}

export const DEFAULT_CONFIG: Config = {
  default_dice: 100,
  default_coc_rule: 0,
  max_dice_count: 100,
  max_dice_sides: 10000,
  max_rounds: 20,
  allow_member_clear_init: true,
  enable_buttons: true,
}

export const CONFIG_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    default_dice: {
      type: 'integer',
      title: '默认骰子面数',
      description: '省略面数时（如 .r 或 .r d）使用的默认骰子面数。',
      default: 100,
      minimum: 2,
      maximum: 10000,
    },
    default_coc_rule: {
      type: 'integer',
      title: '默认 COC7 房规',
      description: '未在当前会话通过 .setcoc 指定时使用的 COC 7 版大成功/大失败规则。',
      default: 0,
      oneOf: [
        { const: 0, title: '规则 0：COC7 标准（1 大成功；<50 时 96-100 大失败，≥50 时 100 大失败）' },
        { const: 1, title: '规则 1：1 大成功，96-100 大失败' },
        { const: 2, title: '规则 2：1-5 且 ≤目标值大成功，96-100 大失败' },
        { const: 3, title: '规则 3：1-5 大成功，96-100 大失败' },
        { const: 4, title: '规则 4：1-5 且 ≤目标值/10 大成功，96-100 大失败' },
        { const: 5, title: '规则 5：1-2 大成功，96-100 大失败' },
      ],
    },
    max_dice_count: {
      type: 'integer',
      title: '单次最大掷骰数',
      description: '单次指令（含多轮与批量属性调整）允许掷出的最大骰子总数。',
      default: 100,
      minimum: 1,
      maximum: 500,
    },
    max_dice_sides: {
      type: 'integer',
      title: '最大骰子面数',
      description: '单个骰子允许的最大面数。',
      default: 10000,
      minimum: 2,
      maximum: 100000,
    },
    max_rounds: {
      type: 'integer',
      title: '最大多轮次数',
      description: '多轮掷骰前缀（如 3#1d100）允许的最大轮数。',
      default: 20,
      minimum: 1,
      maximum: 50,
    },
    allow_member_clear_init: {
      type: 'boolean',
      title: '允许群成员清空先攻',
      description: '关闭后仅群主、群管理员或 Bot 管理员可执行 .init clr。',
      default: true,
    },
    enable_buttons: {
      type: 'boolean',
      title: '启用交互按钮',
      description: '在帮助卡、先攻面板、车卡结果、多卡列表与临时疯狂触发时附带快捷操作按钮；关闭后全部回复纯文本。',
      default: true,
    },
  },
}

type DiceErrorCode = 'SYNTAX' | 'LIMIT' | 'MATH' | 'NOT_FOUND'

export class DiceError extends Error {
  readonly code: DiceErrorCode

  constructor(code: DiceErrorCode, message: string) {
    super(message)
    this.name = 'DiceError'
    this.code = code
  }
}

export const DEFAULT_CARD_NAME = '默认'

export type SheetAttrs = Record<string, number>

export interface UserProfile {
  scopeId: string
  userId: string
  nickname: string | null
  activeCard: string
  updatedAt: number
}

export interface InitEntry {
  name: string
  value: number
  detail?: string
  userId?: string
}

export interface InitState {
  round: number
  turnIndex: number
  entries: InitEntry[]
}

export interface GroupSettings {
  scopeId: string
  defaultDice: number | null
  cocRule: CocHouseRule | null
  init: InitState
  updatedAt: number
}

type ScopeActor = Pick<Session, 'scene' | 'userId' | 'targetId'>

export const FULLWIDTH_OPS: Readonly<Record<string, string>> = {
  '＋': '+',
  '－': '-',
  '＊': '*',
  '×': '*',
  '／': '/',
  '÷': '/',
  '（': '(',
  '）': ')',
  '＃': '#',
  '％': '%',
  '：': ':',
}

export function normalizeOps(text: string): string {
  return text.replace(/[＋－＊×／÷（）＃％：]/g, (ch) => FULLWIDTH_OPS[ch]!)
}

export function getScopeId(actor: ScopeActor): string {
  return actor.scene === 'c2c' ? `c2c:${actor.userId}` : `${actor.scene}:${actor.targetId}`
}

export function fallbackDisplayName(session: Pick<Session, 'groupNickname' | 'userName'>): string {
  return session.groupNickname?.trim() || session.userName?.trim() || '调查员'
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(num)))
}

export function normalizeCocRule(value: unknown, fallback: CocHouseRule = 0): CocHouseRule {
  return clampInt(value, fallback, 0, 5) as CocHouseRule
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isReservedObjectKey(key: string): boolean {
  return RESERVED_OBJECT_KEYS.has(key)
}

export function validateDisplayLabel(label: string, kind: string, maxLen: number): string | null {
  const trimmed = label.trim()
  if (!trimmed) return `${kind}不能为空。`
  if ([...trimmed].length > maxLen) return `${kind}不能超过 ${maxLen} 个字符。`
  if (CONTROL_CHAR_RE.test(trimmed)) return `${kind}不能包含控制字符或换行符。`
  return null
}

export const validateCardName = (name: string): string | null => validateDisplayLabel(name, '角色卡名称', 24)
