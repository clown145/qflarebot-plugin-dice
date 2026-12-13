import {
  cryptoRandomInt,
  evaluateStrictExpression,
  rollBonusPenalty,
  validateExpressionSyntax,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import { DiceError, normalizeOps, type CocHouseRule, type SheetAttrs } from './types.js'

export type CocSuccessLevel = '大成功' | '极难成功' | '困难成功' | '普通成功' | '失败' | '大失败'

interface CocRuleInfo {
  id: CocHouseRule
  name: string
  summary: string
}

export const COC_RULES: Record<CocHouseRule, CocRuleInfo> = {
  0: { id: 0, name: '规则 0（COC7 标准）', summary: '1 大成功；目标 <50 时 96-100 大失败，≥50 时 100 大失败' },
  1: { id: 1, name: '规则 1', summary: '1 大成功；96-100 大失败' },
  2: { id: 2, name: '规则 2', summary: '1-5 且 ≤目标值大成功；96-100 大失败' },
  3: { id: 3, name: '规则 3', summary: '1-5 大成功；96-100 大失败' },
  4: { id: 4, name: '规则 4', summary: '1-5 且 ≤目标值/10 大成功；96-100 大失败' },
  5: { id: 5, name: '规则 5', summary: '1-2 大成功；96-100 大失败' },
}

const MAX_EXPLICIT_TARGET = 1000
const SKILL_NAME_PART = '[\\u4e00-\\u9fa5a-zA-Z_]+(?:\\s+[\\u4e00-\\u9fa5a-zA-Z_]+)*'
const SKILL_AND_VALUE_RE = new RegExp(`^(${SKILL_NAME_PART})(?:\\s*(\\d+))?$`)
const SKILL_MID_MOD_RE = new RegExp(`^(${SKILL_NAME_PART})\\s*([+-])\\s*(\\d+)\\s+(\\d+)$`)

const CANONICAL_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['力量', ['力量', 'str', 'strength']],
  ['体质', ['体质', 'con', 'constitution']],
  ['体型', ['体型', 'siz', 'size']],
  ['敏捷', ['敏捷', 'dex', 'dexterity']],
  ['外貌', ['外貌', 'app', 'appearance']],
  ['智力', ['智力', '灵感', 'int', 'intelligence', 'idea']],
  ['意志', ['意志', 'pow', 'power']],
  ['教育', ['教育', 'edu', 'education']],
  ['幸运', ['幸运', '运气', 'luk', 'luck']],
  ['理智', ['理智', '理智值', 'san', 'sanity']],
  ['生命', ['生命', '生命值', '体力', '耐久', 'hp', 'hitpoints']],
  ['魔法', ['魔法', '魔法值', '魔力', 'mp', 'magicpoints']],
  ['信用', ['信用', '信用评级', '信誉', 'cr', 'credit', 'creditrating']],
  ['克苏鲁神话', ['克苏鲁神话', '克苏鲁', '神话', 'cm', 'cthulhumythos']],
  ['侦查', ['侦查', '侦察', 'spot', 'spothidden']],
  ['图书馆使用', ['图书馆使用', '图书馆', 'library', 'libraryuse']],
  ['聆听', ['聆听', 'listen']],
  ['心理学', ['心理学', '心理', 'psychology']],
  ['闪避', ['闪避', '躲避', 'dodge']],
  ['急救', ['急救', 'firstaid']],
  ['医学', ['医学', 'medicine']],
  ['说服', ['说服', 'persuade']],
  ['话术', ['话术', 'fasttalk']],
  ['魅惑', ['魅惑', 'charm']],
  ['恐吓', ['恐吓', '威吓', 'intimidate']],
  ['潜行', ['潜行', 'stealth']],
  ['斗殴', ['斗殴', '格斗', '拳击', 'brawl', 'fighting']],
  ['手枪', ['手枪', '射击', 'firearms', 'handgun']],
  ['母语', ['母语', 'ownlanguage']],
]

export const CORE_STAT_ORDER: readonly string[] = [
  '力量', '体质', '体型', '敏捷', '外貌', '智力', '意志', '教育', '幸运', '理智', '生命', '魔法', '信用', '克苏鲁神话',
]

const ALIAS_MAP = new Map<string, string>()
for (const [canonical, aliases] of CANONICAL_ALIASES) {
  for (const alias of aliases) ALIAS_MAP.set(alias.toLowerCase(), canonical)
}

/** 将中文/英文属性与技能别名统一映射为规范键名（兼容多词英文如 spot hidden） */
export function normalizeAttrName(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, '')
  if (!cleaned) return ''
  const hit = ALIAS_MAP.get(cleaned.toLowerCase())
  if (hit) return hit
  return /^[a-zA-Z0-9_-]+$/.test(cleaned) ? cleaned.toLowerCase() : cleaned
}

/** 按规范名查角色卡属性（同时兼容旧键名回退） */
export function lookupSheetAttr(attrs: SheetAttrs, rawName: string): { key: string; value: number } | null {
  const canonical = normalizeAttrName(rawName)
  if (!canonical) return null
  if (Object.hasOwn(attrs, canonical) && typeof attrs[canonical] === 'number') {
    return { key: canonical, value: attrs[canonical]! }
  }
  const lower = rawName.trim().toLowerCase()
  for (const [k, v] of Object.entries(attrs)) {
    if (normalizeAttrName(k) === canonical || k.toLowerCase() === lower) {
      return { key: k, value: v }
    }
  }
  return null
}

interface CocJudgment {
  level: CocSuccessLevel
  success: boolean
  isCritical: boolean
  isFumble: boolean
}

/** 根据 COC 7 版 0~5 号房规判定成功等级 */
export function judgeCoc7(roll: number, target: number, rule: CocHouseRule): CocJudgment {
  const isCritical =
    rule === 0 || rule === 1
      ? roll === 1
      : rule === 2
        ? roll >= 1 && roll <= 5 && roll <= target
        : rule === 3
          ? roll >= 1 && roll <= 5
          : rule === 4
            ? roll >= 1 && roll <= 5 && roll <= Math.floor(target / 10)
            : roll >= 1 && roll <= 2
  const isFumble = rule === 0 && target >= 50 ? roll === 100 : roll >= 96

  if (isCritical) return { level: '大成功', success: true, isCritical: true, isFumble: false }
  if (isFumble) return { level: '大失败', success: false, isCritical: false, isFumble: true }
  if (target > 0 && roll <= Math.floor(target / 5)) return { level: '极难成功', success: true, isCritical: false, isFumble: false }
  if (target > 0 && roll <= Math.floor(target / 2)) return { level: '困难成功', success: true, isCritical: false, isFumble: false }
  if (roll <= target) return { level: '普通成功', success: true, isCritical: false, isFumble: false }
  return { level: '失败', success: false, isCritical: false, isFumble: false }
}

function parseBoundedInt(raw: string, label: string, max = MAX_EXPLICIT_TARGET): number {
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0 || num > max) {
    throw new DiceError('LIMIT', `${label}必须是 0~${max} 之间的整数`)
  }
  return num
}

/** 共享的非重叠技能名 + 可选数值解析（供 .ra 与 .en 共用，杜绝 ReDoS 与正则复制） */
export function parseSkillAndValue(raw: string, valueLabel: string): { skillName: string; value?: number } | null {
  const m = SKILL_AND_VALUE_RE.exec(raw)
  if (!m) return null
  const skillName = m[1]!.trim()
  const value = m[2] !== undefined ? parseBoundedInt(m[2], valueLabel) : undefined
  return value !== undefined ? { skillName, value } : { skillName }
}

interface ParsedCheckQuery {
  bonusPenalty?: { mode: 'b' | 'p'; count: number }
  skillName?: string
  modifier: number
  explicitTarget?: number
}

/**
 * 解析 .ra / .rc 参数：
 * 1. 提取可选奖励/惩罚骰前缀（b/p、b2/p3、b侦查、b60/p50），拦截孤立 b/b2/b5；
 * 2. 提取可选调整值与技能名/目标值（支持 `力量+10`、`侦查 60+10`、`力量60+10`、`侦查+10 60`、`spot hidden 60+10`）。
 */
export function parseCheckQuery(rawArgText: string): ParsedCheckQuery {
  let rest = normalizeOps(rawArgText).trim()
  if (!rest) {
    throw new DiceError('SYNTAX', '请指定技能名或目标值，例如：.ra 侦查、.ra 侦查 60、.ra b 侦查、.ra 力量+10')
  }
  if (rest.length > 200) throw new DiceError('LIMIT', '检定参数过长（最多 200 字符）')

  let bonusPenalty: { mode: 'b' | 'p'; count: number } | undefined

  const bpBare = /^([bp])(\d)?$/i.exec(rest)
  if (bpBare) {
    if (bpBare[2] !== undefined && (Number(bpBare[2]) < 1 || Number(bpBare[2]) > 3)) {
      throw new DiceError(
        'LIMIT',
        `奖励/惩罚骰数量必须在 1~3 之间；若要对个位数目标值投奖惩骰请加空格，例如：.ra ${bpBare[1]!.toLowerCase()} ${bpBare[2]}`,
      )
    }
    throw new DiceError('SYNTAX', '奖励/惩罚骰后缺少技能名或目标值，例如：.ra b 侦查 或 .ra b60')
  }

  const bpCompact = /^([bp])(\d{2,}(?:\s*[+-]\s*\d+)?)$/i.exec(rest)
  if (bpCompact) {
    bonusPenalty = { mode: bpCompact[1]!.toLowerCase() as 'b' | 'p', count: 1 }
    rest = bpCompact[2]!.trim()
  } else {
    const bpSep = /^([bp])(\d*)(?:\s+|(?=[\u4e00-\u9fa5]))/i.exec(rest)
    if (bpSep) {
      const count = bpSep[2] ? Number(bpSep[2]) : 1
      if (!Number.isInteger(count) || count < 1 || count > 3) {
        throw new DiceError('LIMIT', '奖励/惩罚骰数量必须在 1~3 之间')
      }
      bonusPenalty = { mode: bpSep[1]!.toLowerCase() as 'b' | 'p', count }
      rest = rest.slice(bpSep[0].length).trim()
    }
  }

  // 情况 A：中置调整值（如 `侦查+10 60`）
  const midMod = SKILL_MID_MOD_RE.exec(rest)
  if (midMod) {
    const modAbs = parseBoundedInt(midMod[3]!, '检定调整值')
    return {
      ...(bonusPenalty ? { bonusPenalty } : {}),
      skillName: midMod[1]!.trim(),
      modifier: midMod[2] === '-' ? -modAbs : modAbs,
      explicitTarget: parseBoundedInt(midMod[4]!, '检定目标值'),
    }
  }

  // 情况 B：先剥离可选尾置 ±调整值，再统一解析纯数字或技能[+目标值]
  let modifier = 0
  let core = rest
  const trailMod = /([+-])\s*(\d+)$/.exec(rest)
  if (trailMod) {
    const modAbs = parseBoundedInt(trailMod[2]!, '检定调整值')
    modifier = trailMod[1] === '-' ? -modAbs : modAbs
    core = rest.slice(0, trailMod.index).trim()
  }

  if (/^\d+$/.test(core)) {
    return {
      ...(bonusPenalty ? { bonusPenalty } : {}),
      modifier,
      explicitTarget: parseBoundedInt(core, '检定目标值'),
    }
  }

  const parsedSkill = core ? parseSkillAndValue(core, '检定目标值') : null
  if (!parsedSkill) {
    throw new DiceError('SYNTAX', `无法解析检定参数「${rawArgText.trim()}」，示例：.ra 侦查、.ra 侦查 60、.ra b 力量+10`)
  }
  return {
    ...(bonusPenalty ? { bonusPenalty } : {}),
    skillName: parsedSkill.skillName,
    modifier,
    ...(parsedSkill.value !== undefined ? { explicitTarget: parsedSkill.value } : {}),
  }
}

export interface CocCheckExecution {
  skillLabel: string
  canonicalSkill: string | null
  baseTarget: number
  modifier: number
  target: number
  roll: number
  detail: string
  rule: CocHouseRule
  judgment: CocJudgment
}

export function executeCocCheck(params: {
  skillLabel: string
  canonicalSkill: string | null
  baseTarget: number
  modifier?: number
  bonusPenalty?: { mode: 'b' | 'p'; count: number }
  rule: CocHouseRule
  rng?: RandomIntFn
}): CocCheckExecution {
  const rng = params.rng ?? cryptoRandomInt
  const modifier = params.modifier ?? 0
  const target = Math.max(0, params.baseTarget + modifier)

  let roll: number
  let detail: string
  if (params.bonusPenalty) {
    const bp = rollBonusPenalty(params.bonusPenalty.mode, params.bonusPenalty.count, rng)
    roll = bp.result
    detail = bp.detail
  } else {
    roll = rng(1, 100)
    detail = `1d100=${roll}`
  }

  return {
    skillLabel: params.skillLabel,
    canonicalSkill: params.canonicalSkill,
    baseTarget: params.baseTarget,
    modifier,
    target,
    roll,
    detail,
    rule: params.rule,
    judgment: judgeCoc7(roll, target, params.rule),
  }
}

export function formatCocCheckReply(actorName: string, res: CocCheckExecution): string {
  const targetDesc =
    res.modifier !== 0
      ? `${res.baseTarget}${res.modifier > 0 ? `+${res.modifier}` : res.modifier}=${res.target}`
      : String(res.target)
  return `🎲 ${actorName} 进行「${res.skillLabel}」检定：${res.detail} / ${targetDesc} → 【${res.judgment.level}】`
}

export function parseSanCheckArgs(rawArgText: string): {
  successExpr: string
  failureExpr: string
  explicitSan?: number
} {
  const trimmed = normalizeOps(rawArgText).trim()
  const match = /^([^\s/]+)\s*\/\s*([^\s]+)(?:\s+(\d+))?$/.exec(trimmed)
  if (!match) {
    throw new DiceError('SYNTAX', '理智检定格式：.sc <成功损失>/<失败损失> [当前SAN]，例如：.sc 1/1d6 或 .sc 0/1d10 65')
  }
  const explicitSan = match[3] !== undefined ? parseBoundedInt(match[3], '理智值(SAN)') : undefined
  return {
    successExpr: match[1]!,
    failureExpr: match[2]!,
    ...(explicitSan !== undefined ? { explicitSan } : {}),
  }
}

export interface SanCheckResult {
  roll: number
  success: boolean
  initialSan: number
  loss: number
  lossExpr: string
  lossDetail: string
  newSan: number
  temporaryMadness: boolean
  zeroSanMadness: boolean
}

export function executeSanCheck(params: {
  currentSan: number
  successExpr: string
  failureExpr: string
  limits: DiceLimits
  rng?: RandomIntFn
}): SanCheckResult {
  validateExpressionSyntax(params.successExpr, params.limits)
  validateExpressionSyntax(params.failureExpr, params.limits)

  const rng = params.rng ?? cryptoRandomInt
  const initialSan = Math.max(0, Math.trunc(params.currentSan))
  const roll = rng(1, 100)
  const success = roll <= initialSan
  const evaluated = evaluateStrictExpression(success ? params.successExpr : params.failureExpr, params.limits, rng)
  const loss = Math.max(0, evaluated.total)
  const newSan = Math.max(0, initialSan - loss)

  return {
    roll,
    success,
    initialSan,
    loss,
    lossExpr: evaluated.normalizedExpr,
    lossDetail: evaluated.detail,
    newSan,
    temporaryMadness: loss >= 5 && newSan > 0,
    zeroSanMadness: newSan === 0,
  }
}

export function formatSanCheckReply(actorName: string, res: SanCheckResult, syncedToCard: boolean): string {
  const outcome = res.success ? '成功' : '失败'
  const lossText =
    res.lossDetail === String(res.loss)
      ? `${res.lossExpr} = ${res.loss}`
      : `${res.lossExpr} = ${res.lossDetail} = ${res.loss}`
  const lines = [
    `🧠 ${actorName} 进行理智检定：1d100=${res.roll} / ${res.initialSan} → 【${outcome}】`,
    `理智损失：${lossText}，当前理智：${res.initialSan} → ${res.newSan}${syncedToCard ? '（已同步至角色卡）' : ''}`,
  ]
  if (res.zeroSanMadness) lines.push('⚠️ 理智归零！已陷入永久/不定性疯狂状态！')
  else if (res.temporaryMadness) lines.push('⚠️ 单次理智损失 ≥ 5，触发临时疯狂判定（灵感检定成功请使用 .ti 抽取即时症状）！')
  return lines.join('\n')
}

export function executeSkillGrowth(params: {
  skillLabel: string
  currentVal: number
  rng?: RandomIntFn
}): { skillLabel: string; roll: number; currentVal: number; succeeded: boolean; gain: number; newVal: number } {
  const rng = params.rng ?? cryptoRandomInt
  const roll = rng(1, 100)
  const succeeded = roll > params.currentVal || roll >= 96
  const gain = succeeded ? rng(1, 10) : 0
  return { skillLabel: params.skillLabel, roll, currentVal: params.currentVal, succeeded, gain, newVal: params.currentVal + gain }
}

const TEMP_INSANITY_TABLE: readonly string[] = [
  '失忆：调查员只记得最后身处的安全地点，对之后发生的一切毫无记忆。',
  '假性残疾：调查员陷入心理性的失明、失聪或躯体缺失感。',
  '暴力倾向：红色雾气笼罩调查员，对周围的敌人与友方展开无差别攻击。',
  '偏执：调查员陷入严重的偏执妄想，认为所有人都正在与自己为敌。',
  '人际依赖：调查员将场景中的某人误认为背景故事中的重要之人并产生强烈依赖。',
  '昏厥：调查员当场昏倒，将在持续时间结束后苏醒。',
  '逃避行为：调查员用尽一切办法试图远离当前所处的危险地点。',
  '歇斯底里：调查员表现出大笑、哭泣、嘶吼等极端的情绪失控状态。',
  '恐惧：调查员获得一项新的恐惧症，即使恐惧源不在场也会想象其存在。',
  '躁狂：调查员获得一项新的躁狂症，并立刻沉迷于对应的强迫行为。',
]

const SUMMARY_INSANITY_TABLE: readonly string[] = [
  '失忆：回过神来，调查员发现自己身处陌生之地，且忘记了自己是谁。',
  '被窃：清醒后发现随身财物被洗劫一空（未受身体伤害；珍视之物可做幸运检定）。',
  '遍体鳞伤：清醒后发现浑身淤青与擦伤，生命值降至疯狂前的一半（不造成重伤）。',
  '暴力倾向：陷入暴力与破坏的冲动，清醒时可能记得也可能忘记自己的所作所为。',
  '极端信念：对背景故事中的某项信仰或理念陷入偏执甚至激进的狂热宣扬。',
  '重要之人：不顾一切地试图接近、保护或联络背景故事中的重要之人。',
  '被收容：在精神病院病房或警局拘留室中醒来，逐渐回忆起此前发生的事。',
  '逃避行为：醒来时发现自己已逃往很远的地方（荒郊野外、长途列车或轮船上）。',
  '恐惧：获得一项新的恐惧症，清醒后仍深陷其中并竭力回避恐惧源。',
  '躁狂：获得一项新的躁狂症，清醒后发现自己一直在反复实施相关行为。',
]

export function rollTempInsanity(rng: RandomIntFn = cryptoRandomInt): { index: number; symptom: string; rounds: number } {
  const index = rng(1, 10)
  return { index, symptom: TEMP_INSANITY_TABLE[index - 1]!, rounds: rng(1, 10) }
}

export function rollSummaryInsanity(rng: RandomIntFn = cryptoRandomInt): { index: number; symptom: string; hours: number } {
  const index = rng(1, 10)
  return { index, symptom: SUMMARY_INSANITY_TABLE[index - 1]!, hours: rng(1, 10) }
}

export interface CocInvestigator {
  str: number
  con: number
  siz: number
  dex: number
  app: number
  int: number
  pow: number
  edu: number
  luk: number
  hp: number
  mp: number
  san: number
  db: string
  build: number
  mov: number
  totalWithoutLuck: number
  totalWithLuck: number
}

function rollSum(count: number, sides: number, rng: RandomIntFn): number {
  let sum = 0
  for (let i = 0; i < count; i++) sum += rng(1, sides)
  return sum
}

function calcDbAndBuild(strPlusSiz: number): { db: string; build: number } {
  if (strPlusSiz <= 64) return { db: '-2', build: -2 }
  if (strPlusSiz <= 84) return { db: '-1', build: -1 }
  if (strPlusSiz <= 124) return { db: '0', build: 0 }
  if (strPlusSiz <= 164) return { db: '+1d4', build: 1 }
  if (strPlusSiz <= 204) return { db: '+1d6', build: 2 }
  return { db: '+2d6', build: 3 }
}

export function generateCocInvestigator(rng: RandomIntFn = cryptoRandomInt): CocInvestigator {
  const str = rollSum(3, 6, rng) * 5
  const con = rollSum(3, 6, rng) * 5
  const siz = (rollSum(2, 6, rng) + 6) * 5
  const dex = rollSum(3, 6, rng) * 5
  const app = rollSum(3, 6, rng) * 5
  const int = (rollSum(2, 6, rng) + 6) * 5
  const pow = rollSum(3, 6, rng) * 5
  const edu = (rollSum(2, 6, rng) + 6) * 5
  const luk = rollSum(3, 6, rng) * 5
  const { db, build } = calcDbAndBuild(str + siz)
  const totalWithoutLuck = str + con + siz + dex + app + int + pow + edu

  return {
    str, con, siz, dex, app, int, pow, edu, luk,
    hp: Math.floor((con + siz) / 10),
    mp: Math.floor(pow / 5),
    san: pow,
    db, build,
    mov: dex < siz && str < siz ? 7 : dex > siz && str > siz ? 9 : 8,
    totalWithoutLuck,
    totalWithLuck: totalWithoutLuck + luk,
  }
}

export function formatCocInvestigator(c: CocInvestigator, idx?: number): string {
  const prefix = idx !== undefined ? `#${idx} ` : ''
  return (
    `${prefix}力量:${c.str} 体质:${c.con} 体型:${c.siz} 敏捷:${c.dex} 外貌:${c.app} ` +
    `智力:${c.int} 意志:${c.pow} 教育:${c.edu} 幸运:${c.luk}\n` +
    `   HP:${c.hp} MP:${c.mp} SAN:${c.san} DB:${c.db} 体格:${c.build} MOV:${c.mov} ` +
    `| 共计:${c.totalWithoutLuck}/${c.totalWithLuck}(含运)`
  )
}

export function generateDndStats(rng: RandomIntFn = cryptoRandomInt): { stats: number[]; total: number } {
  const stats = Array.from({ length: 6 }, () => {
    const four = [rng(1, 6), rng(1, 6), rng(1, 6), rng(1, 6)].sort((a, b) => b - a)
    return four[0]! + four[1]! + four[2]!
  })
  return { stats, total: stats.reduce((a, b) => a + b, 0) }
}
