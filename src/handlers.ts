import { meetsPermission, type PluginContext, type Session } from '@qqbot/sdk'
import {
  COC_RULES,
  executeCocCheck,
  executeSanCheck,
  executeSkillGrowth,
  formatCocCheckReply,
  formatCocInvestigator,
  formatSanCheckReply,
  generateCocInvestigator,
  generateDndStats,
  lookupSheetAttr,
  MAX_EXPLICIT_TARGET,
  normalizeAttrName,
  parseCheckQuery,
  parseSanCheckArgs,
  rollSummaryInsanity,
  rollTempInsanity,
} from './coc.js'
import {
  cryptoRandomInt,
  DiceError,
  evaluateRollInput,
  formatRollReply,
  formatSingleRollLine,
  startsWithDiceExpression,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import {
  advanceInitTurn,
  consumeBindCode,
  createBindCode,
  createCharacterCard,
  deleteDmLinks,
  deleteSheet,
  emptyInitState,
  formatInitList,
  formatSheetAttributes,
  getDmLink,
  getGroupSettings,
  getProfile,
  getSheet,
  listSheetCards,
  MAX_ATTRS_PER_CARD,
  MAX_CARDS_PER_USER,
  parseAndEvalStOperations,
  removeInitEntry,
  sortAndUpsertInit,
  upsertGroupSettings,
  upsertProfile,
  upsertSheet,
} from './store.js'
import {
  clampInt,
  DEFAULT_CARD_NAME,
  fallbackDisplayName,
  getScopeId,
  normalizeCocRule,
  validateCardName,
  validateDisplayLabel,
  type CocHouseRule,
  type Config,
} from './types.js'

export interface HandlerEnv {
  session: Session
  ctx: PluginContext<Config>
  rng?: RandomIntFn
}

export function buildDiceLimits(config: Config, overrideDefaultSides?: number | null): DiceLimits {
  const maxDiceSides = clampInt(config.max_dice_sides, 10000, 2, 100000)
  const fallbackSides = clampInt(config.default_dice, 100, 2, maxDiceSides)
  const defaultSides =
    overrideDefaultSides != null ? clampInt(overrideDefaultSides, fallbackSides, 2, maxDiceSides) : fallbackSides
  return {
    defaultSides,
    maxDiceCount: clampInt(config.max_dice_count, 100, 1, 500),
    maxDiceSides,
    maxRounds: clampInt(config.max_rounds, 20, 1, 50),
  }
}

async function resolveActorContext(env: HandlerEnv): Promise<{
  scopeId: string
  displayName: string
  activeCard: string
  nickname: string | null
}> {
  const scopeId = getScopeId(env.session)
  const profile = await getProfile(env.ctx.db, scopeId, env.session.userId)
  const displayName = profile?.nickname?.trim() || fallbackDisplayName(env.session)
  return {
    scopeId,
    displayName,
    activeCard: profile?.activeCard || DEFAULT_CARD_NAME,
    nickname: profile?.nickname ?? null,
  }
}

/** 仅向用户返回明确的 DiceError 业务错误；非预期存储/运行时异常记录日志后上抛，避免泄露底层错误细节 */
function handleKnownError(env: HandlerEnv, err: unknown, action: string): string {
  if (err instanceof DiceError) return `❌ ${err.message}`
  env.ctx.logger.error(`${action}执行异常`, {
    error: err instanceof Error ? err.message : String(err),
  })
  throw err
}

function normalizeRdArgText(argText: string, command: string): string {
  const trimmed = argText.trim()
  if (
    command.toLowerCase() === 'rd' &&
    /^(\d+)(?!\s*[#＃])(?=\s|$|[+\-＋－*＊×/／÷\u4e00-\u9fa5])/.test(trimmed)
  ) {
    return `1d${trimmed}`
  }
  return trimmed
}

function formatSignedDelta(expr: string, detail: string, delta: number): string {
  const signed = delta >= 0 ? `+${delta}` : String(delta)
  const normExpr = expr.replace(/^＋/, '+').replace(/^－/, '-').replace(/\s+/g, '')
  if (normExpr === signed || normExpr === String(delta)) {
    return signed
  }
  if (detail === signed || detail === String(delta) || detail === normExpr) {
    return `${normExpr}(=${signed})`
  }
  return `${normExpr}(${detail}=${signed})`
}

export async function handleRoll(env: HandlerEnv, argText: string, command = 'r'): Promise<string> {
  try {
    const normalizedInput = normalizeRdArgText(argText, command)
    const [{ displayName }, group] = await Promise.all([
      resolveActorContext(env),
      getGroupSettings(env.ctx.db, getScopeId(env.session)),
    ])
    const limits = buildDiceLimits(env.ctx.config, group.defaultDice)
    const evalResult = evaluateRollInput(normalizedInput, limits, env.rng ?? cryptoRandomInt)
    return formatRollReply(displayName, evalResult)
  } catch (err) {
    return handleKnownError(env, err, '掷骰')
  }
}

export async function handleHiddenRoll(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const [{ displayName }, group] = await Promise.all([
      resolveActorContext(env),
      getGroupSettings(env.ctx.db, getScopeId(env.session)),
    ])
    const limits = buildDiceLimits(env.ctx.config, group.defaultDice)
    const evalResult = evaluateRollInput(argText, limits, env.rng ?? cryptoRandomInt)

    // 单聊/频道私信本身就是私密环境，直接回复结果
    if (env.session.scene === 'c2c' || env.session.scene === 'guild_dm') {
      return formatRollReply(displayName, evalResult, { prefix: '🎲 [暗骰]' })
    }

    const c2cUserId = await getDmLink(env.ctx.db, env.session.userId)
    if (!c2cUserId) {
      return [
        '🔒 你尚未绑定私聊暗骰接收通道，为避免泄露本次暗骰已取消。',
        '绑定步骤：先私聊机器人发送 /dice bind 获取 6 位绑定码，再回到群内发送 /dice bind <绑定码>，绑定后即可用 .rh 接收暗骰结果。',
      ].join('\n')
    }

    const privateMsg = formatRollReply(displayName, evalResult, { prefix: '🔒 [暗骰结果]' })
    const sendRes = await env.ctx.api.sendMessage({ scene: 'c2c', id: c2cUserId }, privateMsg)
    if (!sendRes.ok) {
      env.ctx.logger.warn('暗骰私聊推送失败', {
        userId: env.session.userId,
        status: sendRes.status,
        code: sendRes.code,
        error: sendRes.error,
      })
      return [
        '⚠️ 暗骰结果私聊发送失败（可能未开启私聊互动或主动消息额度受限）。',
        '请先私聊机器人发送任意消息，或私聊重新发送 /dice bind 并在群内绑定。',
      ].join('\n')
    }

    const reasonText = evalResult.reason ? `（${evalResult.reason}）` : ''
    return `🎲 ${displayName} 进行了一次暗骰${reasonText}，结果已私聊发送。`
  } catch (err) {
    return handleKnownError(env, err, '暗骰')
  }
}

export async function handleCocCheck(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const parsed = parseCheckQuery(argText)
    const [{ scopeId, displayName, activeCard }, group] = await Promise.all([
      resolveActorContext(env),
      getGroupSettings(env.ctx.db, getScopeId(env.session)),
    ])

    const rule: CocHouseRule = group.cocRule ?? normalizeCocRule(env.ctx.config.default_coc_rule, 0)
    let baseTarget: number
    let skillLabel: string
    let canonicalSkill: string | null = null

    if (parsed.explicitTarget !== undefined) {
      baseTarget = parsed.explicitTarget
      skillLabel = parsed.skillName ?? '检定'
      canonicalSkill = parsed.skillName ? normalizeAttrName(parsed.skillName) : null
    } else if (parsed.skillName) {
      canonicalSkill = normalizeAttrName(parsed.skillName)
      const sheet = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
      const hit = sheet ? lookupSheetAttr(sheet, parsed.skillName) : null
      if (!hit) {
        return `❌ 角色卡「${activeCard}」中未找到属性「${parsed.skillName}」，请先用 .st ${parsed.skillName}60 录入，或使用 .ra ${parsed.skillName} <目标值> 临时检定。`
      }
      baseTarget = hit.value
      skillLabel = parsed.skillName
    } else {
      return '❌ 请指定技能名或目标值，例如：.ra 侦查、.ra 侦查 60、.ra b 侦查'
    }

    const res = executeCocCheck({
      skillLabel,
      canonicalSkill,
      baseTarget,
      modifier: parsed.modifier,
      ...(parsed.bonusPenalty ? { bonusPenalty: parsed.bonusPenalty } : {}),
      rule,
      rng: env.rng ?? cryptoRandomInt,
    })
    return formatCocCheckReply(displayName, res)
  } catch (err) {
    return handleKnownError(env, err, 'COC7检定')
  }
}

export async function handleSanCheck(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const parsed = parseSanCheckArgs(argText)
    const [{ scopeId, displayName, activeCard }, group] = await Promise.all([
      resolveActorContext(env),
      getGroupSettings(env.ctx.db, getScopeId(env.session)),
    ])
    const limits = buildDiceLimits(env.ctx.config, group.defaultDice)

    let currentSan: number
    let fromCard = false
    let sheet: Record<string, number> | null = null

    if (parsed.explicitSan !== undefined) {
      currentSan = parsed.explicitSan
    } else {
      sheet = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
      const hit = sheet ? lookupSheetAttr(sheet, '理智') : null
      if (!hit) {
        return `❌ 角色卡「${activeCard}」中未设置理智(SAN)，请先用 .st san65 录入，或使用 .sc ${parsed.successExpr}/${parsed.failureExpr} <当前SAN>。`
      }
      currentSan = Math.max(0, hit.value)
      fromCard = true
    }

    const res = executeSanCheck({
      currentSan,
      successExpr: parsed.successExpr,
      failureExpr: parsed.failureExpr,
      limits,
      rng: env.rng ?? cryptoRandomInt,
    })

    if (fromCard) {
      const updatedSheet = { ...(sheet ?? {}), 理智: res.newSan }
      await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, updatedSheet)
    }

    return formatSanCheckReply(displayName, res, fromCard)
  } catch (err) {
    return handleKnownError(env, err, '理智检定')
  }
}

export async function handleSkillGrowth(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const trimmed = argText.trim()
    if (!trimmed) {
      return '❌ 请指定要成长的技能，例如：.en 侦查 或 .en 侦查 60'
    }
    if (trimmed.length > 200) {
      return '❌ 技能成长参数过长（最多 200 字符）'
    }
    const match = /^([\u4e00-\u9fa5a-zA-Z_]+(?:\s+[\u4e00-\u9fa5a-zA-Z_]+)*)(?:\s+(\d+)|(\d+))?$/.exec(trimmed)
    if (!match) {
      return '❌ 技能成长格式：.en <技能名> [当前值]，例如：.en 侦查 或 .en 侦查 60'
    }
    const skillName = match[1]!.trim()
    const explicitStr = match[2] ?? match[3]
    let explicitVal: number | undefined
    if (explicitStr !== undefined) {
      const parsedVal = Number(explicitStr)
      if (!Number.isSafeInteger(parsedVal) || parsedVal < 0 || parsedVal > MAX_EXPLICIT_TARGET) {
        throw new DiceError('LIMIT', `技能当前值必须是 0~${MAX_EXPLICIT_TARGET} 之间的整数`)
      }
      explicitVal = parsedVal
    }

    const { scopeId, displayName, activeCard } = await resolveActorContext(env)
    let sheet: Record<string, number> | null = null
    let currentVal: number
    let fromCard = false
    let canonicalKey = normalizeAttrName(skillName)

    if (explicitVal !== undefined) {
      currentVal = explicitVal
    } else {
      sheet = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
      const hit = sheet ? lookupSheetAttr(sheet, skillName) : null
      if (!hit) {
        return `❌ 角色卡「${activeCard}」中未找到属性「${skillName}」，请先用 .st ${skillName}50 录入，或使用 .en ${skillName} <当前值>。`
      }
      currentVal = hit.value
      canonicalKey = hit.key
      fromCard = true
    }

    const res = executeSkillGrowth({
      skillLabel: skillName,
      currentVal,
      rng: env.rng ?? cryptoRandomInt,
    })

    if (res.succeeded && fromCard) {
      const updatedSheet = { ...(sheet ?? {}), [canonicalKey]: res.newVal }
      await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, updatedSheet)
    }

    if (res.succeeded) {
      return (
        `📈 ${displayName} 进行「${res.skillLabel}」成长检定：1d100=${res.roll} / ${res.currentVal} → 【成长成功】\n` +
        `技能提升：1d10=${res.gain}，${res.skillLabel}：${res.currentVal} → ${res.newVal}${fromCard ? '（已同步至角色卡）' : ''}`
      )
    }
    return `📈 ${displayName} 进行「${res.skillLabel}」成长检定：1d100=${res.roll} / ${res.currentVal} → 【未成长】（${res.skillLabel} 维持 ${res.currentVal}）`
  } catch (err) {
    return handleKnownError(env, err, '技能成长')
  }
}

export async function handleTempInsanity(env: HandlerEnv): Promise<string> {
  const { displayName } = await resolveActorContext(env)
  const { index, symptom, rounds } = rollTempInsanity(env.rng ?? cryptoRandomInt)
  return `🌀 ${displayName} 的临时疯狂（即时症状 1d10=${index}）：\n${symptom}\n持续时间：1d10=${rounds} 轮`
}

export async function handleSummaryInsanity(env: HandlerEnv): Promise<string> {
  const { displayName } = await resolveActorContext(env)
  const { index, symptom, hours } = rollSummaryInsanity(env.rng ?? cryptoRandomInt)
  return `🌀 ${displayName} 的总结疯狂（不定性症状 1d10=${index}）：\n${symptom}\n持续时间：1d10=${hours} 小时`
}

export async function handleCocGen(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  let count = 1
  if (trimmed) {
    if (!/^\d+$/.test(trimmed)) {
      return '❌ 格式：.coc [次数]（1~5），例如：.coc 3'
    }
    count = Number(trimmed)
    if (count < 1 || count > 5) {
      return '❌ 单次最多生成 1~5 组 COC7 调查员属性。'
    }
  }
  const { displayName } = await resolveActorContext(env)
  const rng = env.rng ?? cryptoRandomInt
  const lines = [`🕵️ ${displayName} 的 COC7 调查员生成：`]
  for (let i = 0; i < count; i++) {
    const inv = generateCocInvestigator(rng)
    lines.push(formatCocInvestigator(inv, count > 1 ? i + 1 : undefined))
  }
  return lines.join('\n')
}

export async function handleDndGen(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  let count = 1
  if (trimmed) {
    if (!/^\d+$/.test(trimmed)) {
      return '❌ 格式：.dnd [次数]（1~5），例如：.dnd 3'
    }
    count = Number(trimmed)
    if (count < 1 || count > 5) {
      return '❌ 单次最多生成 1~5 组 DND 人物属性。'
    }
  }
  const { displayName } = await resolveActorContext(env)
  const rng = env.rng ?? cryptoRandomInt
  const lines = [`⚔️ ${displayName} 的 DND 属性生成（6×4d6kh3）：`]
  for (let i = 0; i < count; i++) {
    const set = generateDndStats(rng)
    const prefix = count > 1 ? `#${i + 1} ` : ''
    lines.push(`${prefix}[${set.stats.join(', ')}] 共计：${set.total}`)
  }
  return lines.join('\n')
}

export async function handleSheet(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const trimmed = argText.trim()
    const { scopeId, displayName, activeCard } = await resolveActorContext(env)
    const existingSheet = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
    const sheet = existingSheet ?? {}

    if (!trimmed || /^(show|list)$/i.test(trimmed)) {
      return formatSheetAttributes(activeCard, sheet)
    }

    const showMatch = /^show\s+(.+)$/i.exec(trimmed)
    if (showMatch) {
      const query = showMatch[1]!.trim()
      const hit = lookupSheetAttr(sheet, query)
      if (!hit) return `📋 角色卡「${activeCard}」中未找到属性「${query}」。`
      return `📋 ${displayName}（${activeCard}）的「${hit.key}」= ${hit.value}`
    }

    const delMatch = /^(?:del|rm)\s+(.+)$/i.exec(trimmed)
    if (delMatch) {
      const targets = delMatch[1]!.trim().split(/[\s,，]+/).filter(Boolean)
      const next = { ...sheet }
      const removed: string[] = []
      for (const t of targets) {
        const hit = lookupSheetAttr(next, t)
        if (hit) {
          delete next[hit.key]
          removed.push(hit.key)
        }
      }
      if (removed.length === 0) {
        return `📋 角色卡「${activeCard}」中未找到可删除的属性。`
      }
      await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, next)
      return `🗑️ 已从角色卡「${activeCard}」删除：${removed.join('、')}`
    }

    if (/^(?:clr|clear)$/i.test(trimmed)) {
      if (existingSheet === null) {
        return `🧹 角色卡「${activeCard}」本就为空。`
      }
      await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, {})
      return `🧹 已清空角色卡「${activeCard}」的全部属性。`
    }

    // 若当前激活卡尚未落库（如切回未保存的「默认」卡），同样受单用户 20 张卡配额限制
    if (existingSheet === null) {
      const cards = await listSheetCards(env.ctx.db, scopeId, env.session.userId)
      if (cards.length >= MAX_CARDS_PER_USER) {
        throw new DiceError('LIMIT', `每个会话最多创建 ${MAX_CARDS_PER_USER} 张角色卡，请先删除不需要的卡。`)
      }
    }

    const group = await getGroupSettings(env.ctx.db, scopeId)
    const limits = buildDiceLimits(env.ctx.config, group.defaultDice)
    const ops = parseAndEvalStOperations(trimmed, limits, env.rng ?? cryptoRandomInt)
    const next = { ...sheet }
    const changes: string[] = []

    for (const op of ops) {
      if (op.kind === 'set') {
        next[op.key] = op.value
        changes.push(`${op.key}=${op.value}`)
      } else {
        const prev = next[op.key] ?? 0
        const updated = prev + op.delta
        if (!Number.isSafeInteger(updated)) {
          throw new DiceError('LIMIT', `属性「${op.key}」调整后的数值超出安全整数范围`)
        }
        next[op.key] = updated
        const deltaStr = formatSignedDelta(op.expr, op.detail, op.delta)
        changes.push(`${op.key}：${prev}${deltaStr}→${updated}`)
      }
    }

    if (Object.keys(next).length > MAX_ATTRS_PER_CARD) {
      throw new DiceError('LIMIT', `单张角色卡最多保存 ${MAX_ATTRS_PER_CARD} 项属性`)
    }

    await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, next)
    return `✅ ${displayName} 已更新角色卡「${activeCard}」：${changes.join('，')}`
  } catch (err) {
    return handleKnownError(env, err, '角色卡更新')
  }
}

export async function handlePc(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const trimmed = argText.trim()
    const { scopeId, displayName, activeCard, nickname } = await resolveActorContext(env)

    if (!trimmed || /^list$/i.test(trimmed)) {
      const cards = await listSheetCards(env.ctx.db, scopeId, env.session.userId)
      const names = new Set(cards.map((c) => c.cardName))
      if (!names.has(activeCard)) {
        cards.unshift({ cardName: activeCard, attrCount: 0, updatedAt: 0 })
      }
      const lines = [`🗂️ ${displayName} 的角色卡列表（当前激活：${activeCard}）`]
      for (const c of cards) {
        const mark = c.cardName === activeCard ? '▶' : '  '
        lines.push(`${mark} ${c.cardName}（${c.attrCount} 项属性）`)
      }
      return lines.join('\n')
    }

    const subMatch = /^([a-zA-Z]+)(?:\s+(.+))?$/.exec(trimmed)
    if (!subMatch) {
      return '❌ 角色卡管理用法：.pc new <卡名> | .pc tag <卡名> | .pc list | .pc del <卡名>'
    }
    const action = subMatch[1]!.toLowerCase()
    const cardName = subMatch[2]?.trim() ?? ''

    if (action === 'new') {
      const err = validateCardName(cardName)
      if (err) return `❌ ${err}`
      const res = await createCharacterCard(env.ctx.db, scopeId, env.session.userId, cardName)
      if (!res.created) return `❌ ${res.reason}`
      return `✅ 已创建并切换到角色卡「${cardName}」。`
    }

    if (action === 'tag' || action === 'use' || action === 'switch') {
      const err = validateCardName(cardName)
      if (err) return `❌ ${err}`
      const existing = await getSheet(env.ctx.db, scopeId, env.session.userId, cardName)
      if (!existing && cardName !== DEFAULT_CARD_NAME) {
        return `❌ 未找到角色卡「${cardName}」，请先使用 .pc new ${cardName} 创建。`
      }
      await upsertProfile(env.ctx.db, scopeId, env.session.userId, nickname, cardName)
      return `✅ ${displayName} 已切换当前角色卡为「${cardName}」。`
    }

    if (action === 'del' || action === 'rm') {
      const err = validateCardName(cardName)
      if (err) return `❌ ${err}`
      const removed = await deleteSheet(env.ctx.db, scopeId, env.session.userId, cardName)
      if (!removed) {
        return `❌ 未找到角色卡「${cardName}」。`
      }
      if (activeCard === cardName) {
        const remaining = await listSheetCards(env.ctx.db, scopeId, env.session.userId)
        const fallback = remaining[0]?.cardName ?? DEFAULT_CARD_NAME
        await upsertProfile(env.ctx.db, scopeId, env.session.userId, nickname, fallback)
        return `🗑️ 已删除角色卡「${cardName}」，当前激活卡自动切回「${fallback}」。`
      }
      return `🗑️ 已删除角色卡「${cardName}」。`
    }

    return '❌ 未知子命令，用法：.pc new <卡名> | .pc tag <卡名> | .pc list | .pc del <卡名>'
  } catch (err) {
    return handleKnownError(env, err, '角色卡管理')
  }
}

export async function handleNickname(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const { scopeId, displayName, activeCard } = await resolveActorContext(env)

  if (!trimmed) {
    return `🏷️ 当前会话昵称：${displayName}（使用 .nn <新昵称> 修改，.nn clr 重置）`
  }
  if (/^(?:clr|clear)$/i.test(trimmed)) {
    await upsertProfile(env.ctx.db, scopeId, env.session.userId, null, activeCard)
    const fallback = fallbackDisplayName(env.session)
    return `🏷️ 已清除自定义昵称，恢复默认名称：${fallback}`
  }
  const labelErr = validateDisplayLabel(trimmed, '昵称', 32)
  if (labelErr) {
    return `❌ ${labelErr}`
  }
  await upsertProfile(env.ctx.db, scopeId, env.session.userId, trimmed, activeCard)
  return `🏷️ 已将当前会话骰娘昵称设置为：${trimmed}`
}

export async function handleRollInit(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const trimmed = argText.trim()
    const [{ scopeId, displayName }, group] = await Promise.all([
      resolveActorContext(env),
      getGroupSettings(env.ctx.db, getScopeId(env.session)),
    ])
    const limits = buildDiceLimits(env.ctx.config, 20)

    let exprInput: string
    let nameOverride: string | undefined

    if (!trimmed) {
      exprInput = '1d20'
    } else if (/^[+＋\-－]/.test(trimmed)) {
      // `.ri +3` 或 `.ri +2 哥布林` -> 1d20+2 哥布林
      exprInput = `1d20${trimmed}`
    } else if (startsWithDiceExpression(trimmed)) {
      // `.ri 1d20+4 魔王` 或 `.ri 15 守卫`
      exprInput = trimmed
    } else {
      // `.ri 哥布林` -> 以 1d20 为哥布林掷先攻
      exprInput = '1d20'
      nameOverride = trimmed
    }

    const evalResult = evaluateRollInput(exprInput, { ...limits, maxRounds: 1 }, env.rng ?? cryptoRandomInt)
    const round = evalResult.rounds[0]!
    const entryName = (nameOverride || evalResult.reason || displayName).trim()
    const nameErr = validateDisplayLabel(entryName, '先攻单位名称', 32)
    if (nameErr) {
      return `❌ ${nameErr}`
    }

    const isPlainConst = round.normalizedExpr === String(round.total) && round.detail === String(round.total)
    const rollDisplay = isPlainConst ? String(round.total) : formatSingleRollLine(round)

    const nextInit = sortAndUpsertInit(group.init, {
      name: entryName,
      value: round.total,
      ...(isPlainConst ? {} : { detail: rollDisplay }),
      userId: env.session.userId,
    })

    await upsertGroupSettings(env.ctx.db, {
      scopeId,
      defaultDice: group.defaultDice,
      cocRule: group.cocRule,
      init: nextInit,
    })

    return `⚔️ ${entryName} 投掷先攻：${rollDisplay}（已加入先攻列表）`
  } catch (err) {
    return handleKnownError(env, err, '先攻投掷')
  }
}

export async function handleInit(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  const group = await getGroupSettings(env.ctx.db, scopeId)

  if (!trimmed || /^list$/i.test(trimmed)) {
    return formatInitList(group.init)
  }

  if (/^(?:next|n)$/i.test(trimmed)) {
    if (group.init.entries.length === 0) {
      return '⚔️ 当前先攻列表为空，使用 .ri 加入先攻。'
    }
    const nextInit = advanceInitTurn(group.init)
    await upsertGroupSettings(env.ctx.db, {
      scopeId,
      defaultDice: group.defaultDice,
      cocRule: group.cocRule,
      init: nextInit,
    })
    const active = nextInit.entries[nextInit.turnIndex]!
    return `🔔 第 ${nextInit.round} 轮 · 轮到「${active.name}」（先攻 ${active.value}）行动！\n${formatInitList(nextInit)}`
  }

  const delMatch = /^(?:del|rm)\s+(.+)$/i.exec(trimmed)
  if (delMatch) {
    const targetName = delMatch[1]!.trim()
    const { state: nextInit, removed } = removeInitEntry(group.init, targetName)
    if (!removed) {
      return `❌ 先攻列表中未找到「${targetName}」。`
    }
    await upsertGroupSettings(env.ctx.db, {
      scopeId,
      defaultDice: group.defaultDice,
      cocRule: group.cocRule,
      init: nextInit,
    })
    return `🗑️ 已从先攻列表移除「${targetName}」。\n${formatInitList(nextInit)}`
  }

  if (/^(?:clr|clear)$/i.test(trimmed)) {
    if (!env.ctx.config.allow_member_clear_init && !meetsPermission(env.session, 'group_admin')) {
      return '❌ 权限不足：当前配置仅允许群管理员或 Bot 管理员清空先攻列表。'
    }
    await upsertGroupSettings(env.ctx.db, {
      scopeId,
      defaultDice: group.defaultDice,
      cocRule: group.cocRule,
      init: emptyInitState(),
    })
    return '🧹 已清空当前会话的先攻列表。'
  }

  return '❌ 先攻指令用法：.init [list|next|del <名称>|clr]'
}

export async function handleSetCoc(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  const group = await getGroupSettings(env.ctx.db, scopeId)
  const currentRule = group.cocRule ?? normalizeCocRule(env.ctx.config.default_coc_rule, 0)

  if (!trimmed) {
    const lines = [
      `📜 当前 COC7 房规：${COC_RULES[currentRule].name}`,
      ...Object.values(COC_RULES).map((r) => `  ${r.id}: ${r.summary}`),
      '使用 .setcoc <0-5> 切换当前会话房规。',
    ]
    return lines.join('\n')
  }

  if (!/^[0-5]$/.test(trimmed)) {
    return '❌ 房规编号必须为 0~5 的整数，发送 .setcoc 查看全部规则说明。'
  }
  const nextRule = Number(trimmed) as CocHouseRule
  await upsertGroupSettings(env.ctx.db, {
    scopeId,
    defaultDice: group.defaultDice,
    cocRule: nextRule,
    init: group.init,
  })
  return `✅ 已将当前会话 COC7 房规设置为：${COC_RULES[nextRule].name}（${COC_RULES[nextRule].summary}）`
}

export async function handleDiceBind(env: HandlerEnv, argText: string): Promise<string> {
  try {
    const codeArg = argText.trim()

    if (env.session.scene === 'guild_dm') {
      return 'ℹ️ 频道私信本身已经是私密会话，无需绑定，直接使用 .rh 即可。'
    }

    if (env.session.scene === 'c2c') {
      if (codeArg) {
        return '🔗 请在私聊直接发送 /dice bind（不带参数）获取 6 位绑定码，然后到目标群聊中发送 /dice bind <绑定码> 完成绑定。'
      }
      const { code } = await createBindCode(env.ctx.db, env.session.userId, Date.now(), env.rng ?? cryptoRandomInt)
      return [
        `🔗 已生成暗骰私聊绑定码：${code}（5 分钟内有效）`,
        `请在目标群聊中发送：/dice bind ${code}`,
        '请勿将绑定码转发给他人；核销后立即失效。',
      ].join('\n')
    }

    // 群聊 / 频道中仅允许核销私聊签发的绑定码，绝不在公开群内广播新绑定码
    if (!codeArg) {
      return '🔒 为防止绑定码在群内泄露，请先私聊机器人发送 /dice bind 获取 6 位绑定码，再回到本群发送 /dice bind <绑定码> 完成绑定。'
    }
    const c2cUserId = await consumeBindCode(env.ctx.db, codeArg, env.session.userId)
    if (!c2cUserId) {
      return '❌ 绑定码无效或已过期，请私聊机器人重新发送 /dice bind 获取新的绑定码。'
    }
    return '✅ 暗骰私聊通道绑定成功！现在可以在群聊中使用 .rh 进行暗骰，结果将通过私聊发送给你。'
  } catch (err) {
    return handleKnownError(env, err, '暗骰绑定')
  }
}

export async function handleDiceUnbind(env: HandlerEnv): Promise<string> {
  const { linksRemoved, codesRemoved } = await deleteDmLinks(env.ctx.db, env.session.userId)
  if (linksRemoved === 0 && codesRemoved === 0) {
    return 'ℹ️ 当前没有已绑定的暗骰私聊通道或未核销的绑定码。'
  }
  return '✅ 已解除暗骰私聊绑定并清理未使用的绑定码。'
}

export async function handleDiceDefaultSides(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  const group = await getGroupSettings(env.ctx.db, scopeId)
  const maxSides = clampInt(env.ctx.config.max_dice_sides, 10000, 2, 100000)

  if (!trimmed) {
    const effective = group.defaultDice ?? clampInt(env.ctx.config.default_dice, 100, 2, maxSides)
    return `🎲 当前会话默认骰面：d${effective}（使用 /dice default <面数> 修改，/dice default clr 恢复全局默认）`
  }
  if (/^(?:clr|clear|reset)$/i.test(trimmed)) {
    await upsertGroupSettings(env.ctx.db, {
      scopeId,
      defaultDice: null,
      cocRule: group.cocRule,
      init: group.init,
    })
    return `✅ 已恢复默认骰面为全局配置：d${env.ctx.config.default_dice}`
  }
  if (!/^\d+$/.test(trimmed)) {
    return `❌ 默认面数必须为 2~${maxSides} 的整数。`
  }
  const sides = Number(trimmed)
  if (sides < 2 || sides > maxSides) {
    return `❌ 默认面数必须在 2~${maxSides} 之间。`
  }
  await upsertGroupSettings(env.ctx.db, {
    scopeId,
    defaultDice: sides,
    cocRule: group.cocRule,
    init: group.init,
  })
  return `✅ 已将当前会话默认骰面设置为：d${sides}`
}

export function buildHelpText(): string {
  return [
    '🎲 TRPG 跑团骰娘 指令速查',
    '支持 / 与 . / 。 前缀（如 .r1d100、.ra侦查、.st力量60）',
    '• 掷骰：.r [表达式] [原因]（支持 kh/kl/dh/dl、b/p、dF、N# 多轮）',
    '• 暗骰：.rh [表达式] [原因]（先私聊 /dice bind 获取绑定码，再到群内 /dice bind <码>）',
    '• COC7 检定：.ra [b|p] <技能|数值> [目标值] / .ra 力量+10 / .ra b60',
    '• 理智/成长/疯狂：.sc <成功>/<失败> [SAN] | .en <技能> | .ti | .li',
    '• 人物生成：.coc [1-5] | .dnd [1-5]',
    '• 角色卡与昵称：.st 力量60 侦查70 / .st hp-3 / .st show | .pc new/tag/list/del | .nn <昵称>',
    '• 先攻追踪：.ri [表达式] [名称] | .init [next|del|clr]',
    '• 会话规则：.setcoc [0-5] | /dice default [面数] | /dice bind / /dice unbind',
  ].join('\n')
}

export async function handleDiceRoot(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  if (!trimmed || /^help$/i.test(trimmed)) {
    return buildHelpText()
  }
  const [sub = '', ...rest] = trimmed.split(/\s+/)
  const restText = rest.join(' ')
  switch (sub.toLowerCase()) {
    case 'bind':
      return handleDiceBind(env, restText)
    case 'unbind':
      return handleDiceUnbind(env)
    case 'default':
    case 'set':
      return handleDiceDefaultSides(env, restText)
    default:
      return buildHelpText()
  }
}

/** 统一分发器：供点号正则规则调用，与 / 命令完全复用同一套处理器 */
export async function dispatchDotCommand(
  env: HandlerEnv,
  rawCmd: string,
  rawAfterCmd: string,
): Promise<string | undefined> {
  const cmd = rawCmd.toLowerCase()
  const argText = rawAfterCmd.trim()

  switch (cmd) {
    case 'r':
      return handleRoll(env, argText, 'r')
    case 'rd': {
      // 兼容 .rd100 / .rd% / .rd％ / .rdF / .rdFkh1 等紧凑写法，以及 .rd 100
      if (rawAfterCmd.length > 0 && /^[\d%％fF]/.test(rawAfterCmd)) {
        return handleRoll(env, `d${rawAfterCmd.trim()}`, 'r')
      }
      return handleRoll(env, argText, 'rd')
    }
    case 'rh':
      return handleHiddenRoll(env, argText)
    case 'ra':
    case 'rc':
      return handleCocCheck(env, argText)
    case 'st':
      return handleSheet(env, argText)
    case 'sc':
      return handleSanCheck(env, argText)
    case 'ri':
      return handleRollInit(env, argText)
    case 'init':
      return handleInit(env, argText)
    case 'pc':
      return handlePc(env, argText)
    case 'nn':
      return handleNickname(env, argText)
    case 'coc':
      return handleCocGen(env, argText)
    case 'dnd':
      return handleDndGen(env, argText)
    case 'en':
      return handleSkillGrowth(env, argText)
    case 'ti':
      return handleTempInsanity(env)
    case 'li':
      return handleSummaryInsanity(env)
    case 'setcoc':
      return handleSetCoc(env, argText)
    case 'dice':
      return handleDiceRoot(env, argText)
    default:
      return undefined
  }
}
