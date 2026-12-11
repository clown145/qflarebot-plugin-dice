import {
  cryptoRandomInt,
  DiceError,
  evaluateStrictExpression,
  rollBonusPenalty,
  validateExpressionSyntax,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import type { CocHouseRule, SheetAttrs } from './types.js'

export type CocSuccessLevel =
  | '大成功'
  | '极难成功'
  | '困难成功'
  | '普通成功'
  | '失败'
  | '大失败'

export interface CocRuleInfo {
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

export const MAX_EXPLICIT_TARGET = 1000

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
  '力量',
  '体质',
  '体型',
  '敏捷',
  '外貌',
  '智力',
  '意志',
  '教育',
  '幸运',
  '理智',
  '生命',
  '魔法',
  '信用',
  '克苏鲁神话',
]

const ALIAS_MAP = new Map<string, string>()
for (const [canonical, aliases] of CANONICAL_ALIASES) {
  for (const alias of aliases) {
    ALIAS_MAP.set(alias.toLowerCase(), canonical)
  }
}

/** 将中文/英文属性与技能别名统一映射为规范键名（兼容多词英文如 spot hidden） */
export function normalizeAttrName(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, '')
  if (!cleaned) return ''
  const hit = ALIAS_MAP.get(cleaned.toLowerCase())
  if (hit) return hit
  // 纯 ASCII 统一转小写以消除大小写差异；中文及混合名保留原文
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

export interface CocJudgment {
  level: CocSuccessLevel
  success: boolean
  isCritical: boolean
  isFumble: boolean
}

/** 根据 COC 7 版 0~5 号房规判定成功等级 */
export function judgeCoc7(roll: number, target: number, rule: CocHouseRule): CocJudgment {
  let isCritical = false
  let isFumble = false

  switch (rule) {
    case 0:
      isCritical = roll === 1
      isFumble = target < 50 ? roll >= 96 : roll === 100
      break
    case 1:
      isCritical = roll === 1
      isFumble = roll >= 96
      break
    case 2:
      isCritical = roll >= 1 && roll <= 5 && roll <= target
      isFumble = roll >= 96
      break
    case 3:
      isCritical = roll >= 1 && roll <= 5
      isFumble = roll >= 96
      break
    case 4:
      isCritical = roll >= 1 && roll <= 5 && roll <= Math.floor(target / 10)
      isFumble = roll >= 96
      break
    case 5:
      isCritical = roll >= 1 && roll <= 2
      isFumble = roll >= 96
      break
  }

  if (isCritical) {
    return { level: '大成功', success: true, isCritical: true, isFumble: false }
  }
  if (isFumble) {
    return { level: '大失败', success: false, isCritical: false, isFumble: true }
  }
  if (target > 0 && roll <= Math.floor(target / 5)) {
    return { level: '极难成功', success: true, isCritical: false, isFumble: false }
  }
  if (target > 0 && roll <= Math.floor(target / 2)) {
    return { level: '困难成功', success: true, isCritical: false, isFumble: false }
  }
  if (roll <= target) {
    return { level: '普通成功', success: true, isCritical: false, isFumble: false }
  }
  return { level: '失败', success: false, isCritical: false, isFumble: false }
}

function parseBoundedInt(raw: string, label: string, max = MAX_EXPLICIT_TARGET): number {
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0 || num > max) {
    throw new DiceError('LIMIT', `${label}必须是 0~${max} 之间的整数`)
  }
  return num
}

export interface ParsedCheckQuery {
  bonusPenalty?: { mode: 'b' | 'p'; count: number }
  skillName?: string
  modifier: number
  explicitTarget?: number
}

/**
 * 解析 .ra / .rc 参数：
 * 支持：
 * - `[b[N]|p[N]] <技能名或数值> [临时目标值]`（含 `b60` / `p50` 紧凑写法、多词英文别名如 `spot hidden`）
 * - `<技能名>[+-调整值]` 与 `<技能名> <目标值>[+-调整值]`（如 `力量+10`、`侦查 60+10`）
 */
export function parseCheckQuery(rawArgText: string): ParsedCheckQuery {
  let rest = rawArgText.trim()
  if (!rest) {
    throw new DiceError('SYNTAX', '请指定技能名或目标值，例如：.ra 侦查、.ra 侦查 60、.ra b 侦查、.ra 力量+10')
  }
  if (rest.length > 200) {
    throw new DiceError('LIMIT', '检定参数过长（最多 200 字符）')
  }

  let bonusPenalty: { mode: 'b' | 'p'; count: number } | undefined

  // 0. 单独的 b / b1~b3 / p / p1~p3 或单数字超限 b0 / b4~b9，不得落入「技能名 b + 目标值」误解析
  const bpBare = /^([bp])(\d)?$/i.exec(rest)
  if (bpBare) {
    if (bpBare[2] !== undefined) {
      const n = Number(bpBare[2])
      if (n < 1 || n > 3) {
        throw new DiceError('LIMIT', `奖励/惩罚骰数量必须在 1~3 之间；若要对个位数目标值投奖惩骰请加空格，例如：.ra ${bpBare[1]!.toLowerCase()} ${n}`)
      }
    }
    throw new DiceError('SYNTAX', '奖励/惩罚骰后缺少技能名或目标值，例如：.ra b 侦查 或 .ra b60')
  }

  // 1. 显式分隔或紧贴中文的奖惩骰前缀：b / b2 / p / p3 后接空白或汉字（不误吞 brawl / pow）
  const bpSepMatch = /^([bp])(\d*)(?:\s+|(?=[\u4e00-\u9fa5]))/i.exec(rest)
  if (bpSepMatch) {
    const mode = bpSepMatch[1]!.toLowerCase() as 'b' | 'p'
    const count = bpSepMatch[2] ? Number(bpSepMatch[2]) : 1
    if (!Number.isInteger(count) || count < 1 || count > 3) {
      throw new DiceError('LIMIT', '奖励/惩罚骰数量必须在 1~3 之间')
    }
    bonusPenalty = { mode, count }
    rest = rest.slice(bpSepMatch[0].length).trim()
    if (!rest) {
      throw new DiceError('SYNTAX', '奖励/惩罚骰后缺少技能名或目标值，例如：.ra b 侦查')
    }
  } else {
    // 2. 紧凑数字目标写法：b60 / p50 / b60+10 / p100-20（至少两位数字，视为 1 枚奖/惩骰 + 目标值）
    const bpCompactNum = /^([bp])(\d{2,}(?:\s*[+＋\-－]\s*\d+)?)$/i.exec(rest)
    if (bpCompactNum) {
      bonusPenalty = { mode: bpCompactNum[1]!.toLowerCase() as 'b' | 'p', count: 1 }
      rest = bpCompactNum[2]!.trim()
    }
  }

  // 情况 1：纯数字或数字±调整值（如 `70`、`70+10`、`65-15`）
  const numOnly = /^(\d+)(?:\s*([+＋\-－])\s*(\d+))?$/.exec(rest)
  if (numOnly) {
    const base = parseBoundedInt(numOnly[1]!, '检定目标值')
    const modAbs = numOnly[3] ? parseBoundedInt(numOnly[3], '检定调整值') : 0
    const mod = numOnly[2] ? (numOnly[2] === '-' || numOnly[2] === '－' ? -modAbs : modAbs) : 0
    return {
      ...(bonusPenalty ? { bonusPenalty } : {}),
      modifier: mod,
      explicitTarget: base,
    }
  }

  // 情况 2：技能名 + 空格 + 目标值 + 可选 ±调整值（严格不重叠词组，避免回溯 ReDoS）
  const skillSpacedTarget =
    /^([\u4e00-\u9fa5a-zA-Z_]+(?:\s+[\u4e00-\u9fa5a-zA-Z_]+)*)\s+(\d+)(?:\s*([+＋\-－])\s*(\d+))?$/.exec(rest)
  if (skillSpacedTarget) {
    const skillName = skillSpacedTarget[1]!.trim()
    const explicitTarget = parseBoundedInt(skillSpacedTarget[2]!, '检定目标值')
    const modAbs = skillSpacedTarget[4] ? parseBoundedInt(skillSpacedTarget[4], '检定调整值') : 0
    const modifier = skillSpacedTarget[3]
      ? skillSpacedTarget[3] === '-' || skillSpacedTarget[3] === '－'
        ? -modAbs
        : modAbs
      : 0
    return {
      ...(bonusPenalty ? { bonusPenalty } : {}),
      skillName,
      modifier,
      explicitTarget,
    }
  }

  // 情况 3：技能名 + 可选 ±调整值 + 可选紧贴或空格目标值（严格不重叠词组，避免回溯 ReDoS）
  const skillMatch =
    /^([\u4e00-\u9fa5a-zA-Z_]+(?:\s+[\u4e00-\u9fa5a-zA-Z_]+)*)(?:\s*([+＋\-－])\s*(\d+))?(?:\s+(\d+)|(\d+))?$/.exec(rest)
  if (!skillMatch) {
    throw new DiceError('SYNTAX', `无法解析检定参数「${rawArgText.trim()}」，示例：.ra 侦查、.ra 侦查 60、.ra b 力量+10`)
  }

  const skillName = skillMatch[1]!.trim()
  const modSign = skillMatch[2]
  const modVal = skillMatch[3] ? parseBoundedInt(skillMatch[3], '检定调整值') : 0
  const modifier = modSign ? (modSign === '-' || modSign === '－' ? -modVal : modVal) : 0
  const explicitStr = skillMatch[4] ?? skillMatch[5]
  const explicitTarget = explicitStr !== undefined ? parseBoundedInt(explicitStr, '检定目标值') : undefined

  return {
    ...(bonusPenalty ? { bonusPenalty } : {}),
    skillName,
    modifier,
    ...(explicitTarget !== undefined ? { explicitTarget } : {}),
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

  const judgment = judgeCoc7(roll, target, params.rule)
  return {
    skillLabel: params.skillLabel,
    canonicalSkill: params.canonicalSkill,
    baseTarget: params.baseTarget,
    modifier,
    target,
    roll,
    detail,
    rule: params.rule,
    judgment,
  }
}

export function formatCocCheckReply(actorName: string, res: CocCheckExecution): string {
  const targetDesc =
    res.modifier !== 0
      ? `${res.baseTarget}${res.modifier > 0 ? `+${res.modifier}` : res.modifier}=${res.target}`
      : String(res.target)
  return `🎲 ${actorName} 进行「${res.skillLabel}」检定：${res.detail} / ${targetDesc} → 【${res.judgment.level}】`
}

export interface SanCheckParsed {
  successExpr: string
  failureExpr: string
  explicitSan?: number
}

export function parseSanCheckArgs(rawArgText: string): SanCheckParsed {
  const trimmed = rawArgText.trim()
  const match = /^([^\s/／]+)\s*[/／]\s*([^\s]+)(?:\s+(\d+))?$/.exec(trimmed)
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
  // 预先校验成功与失败两条分支的表达式语法与预算，避免成功时掩盖失败分支错误
  validateExpressionSyntax(params.successExpr, params.limits)
  validateExpressionSyntax(params.failureExpr, params.limits)

  const rng = params.rng ?? cryptoRandomInt
  const initialSan = Math.max(0, Math.trunc(params.currentSan))
  const roll = rng(1, 100)
  const success = roll <= initialSan
  const chosenExpr = success ? params.successExpr : params.failureExpr
  const evaluated = evaluateStrictExpression(chosenExpr, params.limits, rng)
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
  if (res.zeroSanMadness) {
    lines.push('⚠️ 理智归零！已陷入永久/不定性疯狂状态！')
  } else if (res.temporaryMadness) {
    lines.push('⚠️ 单次理智损失 ≥ 5，触发临时疯狂判定（灵感检定成功请使用 .ti 抽取即时症状）！')
  }
  return lines.join('\n')
}

export interface GrowthCheckResult {
  skillLabel: string
  roll: number
  currentVal: number
  succeeded: boolean
  gain: number
  newVal: number
}

export function executeSkillGrowth(params: {
  skillLabel: string
  currentVal: number
  rng?: RandomIntFn
}): GrowthCheckResult {
  const rng = params.rng ?? cryptoRandomInt
  const roll = rng(1, 100)
  const succeeded = roll > params.currentVal || roll >= 96
  const gain = succeeded ? rng(1, 10) : 0
  return {
    skillLabel: params.skillLabel,
    roll,
    currentVal: params.currentVal,
    succeeded,
    gain,
    newVal: params.currentVal + gain,
  }
}

export const TEMP_INSANITY_TABLE: readonly string[] = [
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

export const SUMMARY_INSANITY_TABLE: readonly string[] = [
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
  const rounds = rng(1, 10)
  return { index, symptom: TEMP_INSANITY_TABLE[index - 1]!, rounds }
}

export function rollSummaryInsanity(rng: RandomIntFn = cryptoRandomInt): { index: number; symptom: string; hours: number } {
  const index = rng(1, 10)
  const hours = rng(1, 10)
  return { index, symptom: SUMMARY_INSANITY_TABLE[index - 1]!, hours }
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

  const hp = Math.floor((con + siz) / 10)
  const mp = Math.floor(pow / 5)
  const san = pow
  const { db, build } = calcDbAndBuild(str + siz)
  const mov = dex < siz && str < siz ? 7 : dex > siz && str > siz ? 9 : 8
  const totalWithoutLuck = str + con + siz + dex + app + int + pow + edu
  const totalWithLuck = totalWithoutLuck + luk

  return {
    str,
    con,
    siz,
    dex,
    app,
    int,
    pow,
    edu,
    luk,
    hp,
    mp,
    san,
    db,
    build,
    mov,
    totalWithoutLuck,
    totalWithLuck,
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

export interface DndStatsSet {
  stats: number[]
  rolls: number[][]
  total: number
}

export function generateDndStats(rng: RandomIntFn = cryptoRandomInt): DndStatsSet {
  const stats: number[] = []
  const rolls: number[][] = []
  for (let i = 0; i < 6; i++) {
    const four = [rng(1, 6), rng(1, 6), rng(1, 6), rng(1, 6)]
    const sorted = [...four].sort((a, b) => b - a)
    const sum = sorted[0]! + sorted[1]! + sorted[2]!
    stats.push(sum)
    rolls.push(four)
  }
  const total = stats.reduce((a, b) => a + b, 0)
  return { stats, rolls, total }
}
