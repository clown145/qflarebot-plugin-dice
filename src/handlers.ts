import {
  meetsPermission,
  type ButtonHandler,
  type ButtonInput,
  type InteractionCode,
  type OutgoingMessage,
  type PluginContext,
  type Session,
} from '@qqbot/sdk'
import {
  buildCocCharGenCard,
  buildDndCharGenCard,
  buildHelpCard,
  buildInitPanelCard,
  buildPcListCard,
  buildSanMadnessCard,
  decodeCocStats,
  PC_SWITCH_BUTTON_IDS,
} from './cards.js'
import {
  COC_RULES,
  executeSanCheck,
  executeSkillGrowth,
  formatCocCheckReply,
  formatCocInvestigator,
  formatSanCheckReply,
  generateCocInvestigator,
  generateDndStats,
  lookupSheetAttr,
  normalizeAttrName,
  parseCheckQuery,
  parseSanCheckArgs,
  parseSkillAndValue,
  rollSummaryInsanity,
  rollTempInsanity,
} from './coc.js'
import {
  buildDiceLimits,
  cryptoRandomInt,
  evaluateRollInput,
  formatRollReply,
  formatSingleRollLine,
  startsWithDiceExpression,
  type RandomIntFn,
} from './dice.js'
import { advanceInitTurn, formatInitList, removeInitEntry, sortAndUpsertInit } from './init.js'
import {
  applySheetMutations,
  formatSheetAttributes,
  listUserCards,
  parseStOperations,
  runScopedCocCheck,
  type SheetMutation,
} from './sheet.js'
import {
  consumeBindCode,
  createBindCode,
  createCharacterCard,
  deleteDmLinks,
  deleteSheet,
  emptyInitState,
  getDmLink,
  getGroupSettings,
  getProfile,
  getSheet,
  listSheetCards,
  patchGroupSettings,
  upsertProfile,
  upsertSheet,
} from './store.js'
import {
  clampInt,
  DEFAULT_CARD_NAME,
  DiceError,
  fallbackDisplayName,
  getScopeId,
  normalizeCocRule,
  normalizeOps,
  validateCardName,
  validateDisplayLabel,
  type CocHouseRule,
  type Config,
} from './types.js'

interface HandlerEnv {
  session: Session
  ctx: PluginContext<Config>
  rng?: RandomIntFn
}

type DiceHandler = (env: HandlerEnv, argText: string, command: string) => Promise<OutgoingMessage> | OutgoingMessage

/** 统一卡片投递：关闭按钮或频道场景自动降级纯文本，带按钮发送失败时自动回退纯文本并记告警 */
export async function replyWithCardFallback(
  session: Session,
  ctx: PluginContext<Config>,
  msg: OutgoingMessage,
): Promise<void> {
  const plainOnly =
    ctx.config.enable_buttons === false ||
    session.scene === 'guild' ||
    session.scene === 'guild_dm'

  const payload: OutgoingMessage = plainOnly
    ? typeof msg === 'string'
      ? msg
      : (msg.text ?? msg.markdown?.content ?? '')
    : msg

  const res = await session.reply(payload)
  if (res.ok) return

  if (typeof payload !== 'string' && payload.keyboard && payload.text) {
    ctx.logger.warn('带按钮消息发送失败，自动回退纯文本', {
      scene: session.scene,
      status: res.status,
      code: res.code,
      error: res.error,
    })
    const fallback = await session.reply(payload.text)
    if (!fallback.ok) {
      ctx.logger.warn('纯文本回退消息发送失败', {
        scene: session.scene,
        status: fallback.status,
        code: fallback.code,
        error: fallback.error,
      })
    }
    return
  }

  ctx.logger.warn('回复消息发送失败', {
    scene: session.scene,
    status: res.status,
    code: res.code,
    error: res.error,
  })
}

async function resolveActorContext(env: HandlerEnv) {
  const scopeId = getScopeId(env.session)
  const profile = await getProfile(env.ctx.db, scopeId, env.session.userId)
  return {
    scopeId,
    displayName: profile?.nickname?.trim() || fallbackDisplayName(env.session),
    activeCard: profile?.activeCard || DEFAULT_CARD_NAME,
    nickname: profile?.nickname ?? null,
  }
}

/** 统一标准化 /rd 与 .rd 参数：保留多轮前缀 N#，裸数字/%/F 统一补全为 1d...（保留原因原文） */
export function normalizeRdArgText(rawArgText: string): string {
  const trimmed = rawArgText.trim()
  if (!trimmed) return ''
  const norm = normalizeOps(trimmed)
  if (/^\d+\s*#/.test(norm)) return trimmed
  if (/^(?:\d+(?=\s|$|[+\-*/\u4e00-\u9fa5])|%|f(?:(?:kh|kl|dh|dl|k)\d*)?(?=\s|$|[+\-*/]))/i.test(norm)) {
    return `1d${trimmed}`
  }
  return trimmed
}

function formatSignedDelta(expr: string, detail: string, delta: number): string {
  const signed = delta >= 0 ? `+${delta}` : String(delta)
  const normExpr = normalizeOps(expr).replace(/\s+/g, '')
  if (normExpr === signed || normExpr === String(delta)) return signed
  if (detail === signed || detail === String(delta) || detail === normExpr) return `${normExpr}(=${signed})`
  return `${normExpr}(${detail}=${signed})`
}

async function prepareRoll(env: HandlerEnv, rawInput: string) {
  const [{ displayName }, group] = await Promise.all([
    resolveActorContext(env),
    getGroupSettings(env.ctx.db, getScopeId(env.session)),
  ])
  const limits = buildDiceLimits(env.ctx.config, group.defaultDice)
  const evalResult = evaluateRollInput(rawInput, limits, env.rng ?? cryptoRandomInt)
  return { displayName, evalResult }
}

async function handleRoll(env: HandlerEnv, argText: string, command: string): Promise<string> {
  const input = command.toLowerCase() === 'rd' ? normalizeRdArgText(argText) : argText
  const { displayName, evalResult } = await prepareRoll(env, input)
  return formatRollReply(displayName, evalResult)
}

async function handleHiddenRoll(env: HandlerEnv, argText: string): Promise<string> {
  const { displayName, evalResult } = await prepareRoll(env, argText)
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

  const sendRes = await env.ctx.api.sendMessage(
    { scene: 'c2c', id: c2cUserId },
    formatRollReply(displayName, evalResult, { prefix: '🔒 [暗骰结果]' }),
  )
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
}

async function handleCocCheck(env: HandlerEnv, argText: string): Promise<string> {
  const parsed = parseCheckQuery(argText)
  const { actorName, execution } = await runScopedCocCheck({
    db: env.ctx.db,
    config: env.ctx.config,
    scopeId: getScopeId(env.session),
    userId: env.session.userId,
    fallbackName: fallbackDisplayName(env.session),
    ...(parsed.skillName ? { skillName: parsed.skillName } : {}),
    ...(parsed.explicitTarget !== undefined ? { explicitTarget: parsed.explicitTarget } : {}),
    modifier: parsed.modifier,
    ...(parsed.bonusPenalty ? { bonusPenalty: parsed.bonusPenalty } : {}),
    rng: env.rng ?? cryptoRandomInt,
  })
  return formatCocCheckReply(actorName, execution)
}

async function handleSanCheck(env: HandlerEnv, argText: string): Promise<OutgoingMessage> {
  const parsed = parseSanCheckArgs(argText)
  const [{ scopeId, displayName, activeCard }, group] = await Promise.all([
    resolveActorContext(env),
    getGroupSettings(env.ctx.db, getScopeId(env.session)),
  ])
  const limits = buildDiceLimits(env.ctx.config, group.defaultDice)

  let currentSan: number
  let fromCard = false
  let sanKey = '理智'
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
    sanKey = hit.key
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
    await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, { ...(sheet ?? {}), [sanKey]: res.newSan })
  }
  return res.temporaryMadness
    ? buildSanMadnessCard(displayName, res, fromCard)
    : formatSanCheckReply(displayName, res, fromCard)
}

async function handleSkillGrowth(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  if (!trimmed) return '❌ 请指定要成长的技能，例如：.en 侦查 或 .en 侦查 60'
  if (trimmed.length > 200) return '❌ 技能成长参数过长（最多 200 字符）'

  const parsed = parseSkillAndValue(trimmed, '技能当前值')
  if (!parsed) return '❌ 技能成长格式：.en <技能名> [当前值]，例如：.en 侦查 或 .en 侦查 60'

  const { scopeId, displayName, activeCard } = await resolveActorContext(env)
  let sheet: Record<string, number> | null = null
  let currentVal: number
  let fromCard = false
  let canonicalKey = normalizeAttrName(parsed.skillName)

  if (parsed.value !== undefined) {
    currentVal = parsed.value
  } else {
    sheet = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
    const hit = sheet ? lookupSheetAttr(sheet, parsed.skillName) : null
    if (!hit) {
      return `❌ 角色卡「${activeCard}」中未找到属性「${parsed.skillName}」，请先用 .st ${parsed.skillName}50 录入，或使用 .en ${parsed.skillName} <当前值>。`
    }
    currentVal = hit.value
    canonicalKey = hit.key
    fromCard = true
  }

  const res = executeSkillGrowth({ skillLabel: parsed.skillName, currentVal, rng: env.rng ?? cryptoRandomInt })
  if (res.succeeded && fromCard) {
    await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, { ...(sheet ?? {}), [canonicalKey]: res.newVal })
  }

  return res.succeeded
    ? `📈 ${displayName} 进行「${res.skillLabel}」成长检定：1d100=${res.roll} / ${res.currentVal} → 【成长成功】\n` +
        `技能提升：1d10=${res.gain}，${res.skillLabel}：${res.currentVal} → ${res.newVal}${fromCard ? '（已同步至角色卡）' : ''}`
    : `📈 ${displayName} 进行「${res.skillLabel}」成长检定：1d100=${res.roll} / ${res.currentVal} → 【未成长】（${res.skillLabel} 维持 ${res.currentVal}）`
}

async function handleInsanity(env: HandlerEnv, mode: 'ti' | 'li'): Promise<string> {
  const { displayName } = await resolveActorContext(env)
  const rng = env.rng ?? cryptoRandomInt
  if (mode === 'ti') {
    const { index, symptom, rounds } = rollTempInsanity(rng)
    return `🌀 ${displayName} 的临时疯狂（即时症状 1d10=${index}）：\n${symptom}\n持续时间：1d10=${rounds} 轮`
  }
  const { index, symptom, hours } = rollSummaryInsanity(rng)
  return `🌀 ${displayName} 的总结疯狂（不定性症状 1d10=${index}）：\n${symptom}\n持续时间：1d10=${hours} 小时`
}

async function handleCharGen(env: HandlerEnv, argText: string, mode: 'coc' | 'dnd'): Promise<OutgoingMessage> {
  const trimmed = argText.trim()
  let count = 1
  if (trimmed) {
    if (!/^\d+$/.test(trimmed)) return `❌ 格式：.${mode} [次数]（1~5），例如：.${mode} 3`
    count = Number(trimmed)
    if (count < 1 || count > 5) {
      return mode === 'coc' ? '❌ 单次最多生成 1~5 组 COC7 调查员属性。' : '❌ 单次最多生成 1~5 组 DND 人物属性。'
    }
  }
  const { displayName } = await resolveActorContext(env)
  const rng = env.rng ?? cryptoRandomInt
  if (count === 1) {
    return mode === 'coc'
      ? buildCocCharGenCard(displayName, generateCocInvestigator(rng))
      : buildDndCharGenCard(displayName, generateDndStats(rng))
  }
  const lines = [
    mode === 'coc' ? `🕵️ ${displayName} 的 COC7 调查员生成：` : `⚔️ ${displayName} 的 DND 属性生成（6×4d6kh3）：`,
  ]
  for (let i = 0; i < count; i++) {
    if (mode === 'coc') {
      lines.push(formatCocInvestigator(generateCocInvestigator(rng), i + 1))
    } else {
      const set = generateDndStats(rng)
      lines.push(`#${i + 1} [${set.stats.join(', ')}] 共计：${set.total}`)
    }
  }
  return lines.join('\n')
}

async function handleSheet(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const { scopeId, displayName, activeCard } = await resolveActorContext(env)

  if (!trimmed || /^(show|list)$/i.test(trimmed)) {
    const sheet = (await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)) ?? {}
    return formatSheetAttributes(activeCard, sheet)
  }

  const showMatch = /^show\s+(.+)$/i.exec(trimmed)
  if (showMatch) {
    const sheet = (await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)) ?? {}
    const query = showMatch[1]!.trim()
    const hit = lookupSheetAttr(sheet, query)
    return hit
      ? `📋 ${displayName}（${activeCard}）的「${hit.key}」= ${hit.value}`
      : `📋 角色卡「${activeCard}」中未找到属性「${query}」。`
  }

  const delMatch = /^(?:del|rm)\s+(.+)$/i.exec(trimmed)
  if (delMatch) {
    const sheet = (await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)) ?? {}
    const next = { ...sheet }
    const removed: string[] = []
    for (const t of delMatch[1]!.trim().split(/[\s,，]+/).filter(Boolean)) {
      const hit = lookupSheetAttr(next, t)
      if (hit) {
        delete next[hit.key]
        removed.push(hit.key)
      }
    }
    if (removed.length === 0) return `📋 角色卡「${activeCard}」中未找到可删除的属性。`
    await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, next)
    return `🗑️ 已从角色卡「${activeCard}」删除：${removed.join('、')}`
  }

  if (/^(?:clr|clear)$/i.test(trimmed)) {
    const existing = await getSheet(env.ctx.db, scopeId, env.session.userId, activeCard)
    if (existing === null) return `🧹 角色卡「${activeCard}」本就为空。`
    await upsertSheet(env.ctx.db, scopeId, env.session.userId, activeCard, {})
    return `🧹 已清空角色卡「${activeCard}」的全部属性。`
  }

  // 先纯解析操作，再走共享用例（先检 20 卡与 200 属性配额，再掷骰与写入）
  const mutations = parseStOperations(trimmed, buildDiceLimits(env.ctx.config))
  const res = await applySheetMutations({
    db: env.ctx.db,
    config: env.ctx.config,
    scopeId,
    userId: env.session.userId,
    cardName: activeCard,
    mutations,
    rng: env.rng ?? cryptoRandomInt,
  })
  const changes = res.applied.map((item) =>
    item.kind === 'set'
      ? `${item.key}=${item.value}`
      : `${item.key}：${item.before}${formatSignedDelta(item.expr, item.detail, item.delta)}→${item.after}`,
  )
  return `✅ ${displayName} 已更新角色卡「${activeCard}」：${changes.join('，')}`
}

async function handlePc(env: HandlerEnv, argText: string): Promise<OutgoingMessage> {
  const trimmed = argText.trim()
  const { scopeId, displayName, activeCard, nickname } = await resolveActorContext(env)

  if (!trimmed || /^list$/i.test(trimmed)) {
    const cards = await listUserCards(env.ctx.db, scopeId, env.session.userId, activeCard)
    if (cards.length >= 2) {
      return buildPcListCard(displayName, env.session.userId, activeCard, cards)
    }
    const lines = [`🗂️ ${displayName} 的角色卡列表（当前激活：${activeCard}）`]
    for (const c of cards) lines.push(`${c.cardName === activeCard ? '▶' : '  '} ${c.cardName}（${c.attrCount} 项属性）`)
    return lines.join('\n')
  }

  const subMatch = /^([a-zA-Z]+)(?:\s+(.+))?$/.exec(trimmed)
  if (!subMatch) return '❌ 角色卡管理用法：.pc new <卡名> | .pc tag <卡名> | .pc list | .pc del <卡名>'

  const action = subMatch[1]!.toLowerCase()
  const cardName = subMatch[2]?.trim() ?? ''
  const nameErr = validateCardName(cardName)

  if (action === 'new') {
    if (nameErr) return `❌ ${nameErr}`
    await createCharacterCard(env.ctx.db, scopeId, env.session.userId, cardName)
    return `✅ 已创建并切换到角色卡「${cardName}」。`
  }

  if (action === 'tag' || action === 'use' || action === 'switch') {
    if (nameErr) return `❌ ${nameErr}`
    const existing = await getSheet(env.ctx.db, scopeId, env.session.userId, cardName)
    if (!existing && cardName !== DEFAULT_CARD_NAME) {
      return `❌ 未找到角色卡「${cardName}」，请先使用 .pc new ${cardName} 创建。`
    }
    await upsertProfile(env.ctx.db, scopeId, env.session.userId, nickname, cardName)
    return `✅ ${displayName} 已切换当前角色卡为「${cardName}」。`
  }

  if (action === 'del' || action === 'rm') {
    if (nameErr) return `❌ ${nameErr}`
    const removed = await deleteSheet(env.ctx.db, scopeId, env.session.userId, cardName)
    if (!removed) return `❌ 未找到角色卡「${cardName}」。`
    if (activeCard === cardName) {
      const remaining = await listSheetCards(env.ctx.db, scopeId, env.session.userId)
      const fallback = remaining[0]?.cardName ?? DEFAULT_CARD_NAME
      await upsertProfile(env.ctx.db, scopeId, env.session.userId, nickname, fallback)
      return `🗑️ 已删除角色卡「${cardName}」，当前激活卡自动切回「${fallback}」。`
    }
    return `🗑️ 已删除角色卡「${cardName}」。`
  }

  return '❌ 未知子命令，用法：.pc new <卡名> | .pc tag <卡名> | .pc list | .pc del <卡名>'
}

async function handleNickname(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const { scopeId, displayName, activeCard } = await resolveActorContext(env)

  if (!trimmed) return `🏷️ 当前会话昵称：${displayName}（使用 .nn <新昵称> 修改，.nn clr 重置）`
  if (/^(?:clr|clear)$/i.test(trimmed)) {
    await upsertProfile(env.ctx.db, scopeId, env.session.userId, null, activeCard)
    return `🏷️ 已清除自定义昵称，恢复默认名称：${fallbackDisplayName(env.session)}`
  }
  const labelErr = validateDisplayLabel(trimmed, '昵称', 32)
  if (labelErr) return `❌ ${labelErr}`
  await upsertProfile(env.ctx.db, scopeId, env.session.userId, trimmed, activeCard)
  return `🏷️ 已将当前会话骰娘昵称设置为：${trimmed}`
}

async function handleRollInit(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const [{ scopeId, displayName }, group] = await Promise.all([
    resolveActorContext(env),
    getGroupSettings(env.ctx.db, getScopeId(env.session)),
  ])
  const limits = buildDiceLimits(env.ctx.config, 20)

  let exprInput = '1d20'
  let nameOverride: string | undefined
  if (trimmed) {
    if (/^[+＋\-－]/.test(trimmed)) exprInput = `1d20${trimmed}`
    else if (startsWithDiceExpression(trimmed)) exprInput = trimmed
    else nameOverride = trimmed
  }

  const evalResult = evaluateRollInput(exprInput, { ...limits, maxRounds: 1 }, env.rng ?? cryptoRandomInt)
  const round = evalResult.rounds[0]!
  const entryName = (nameOverride || evalResult.reason || displayName).trim()
  const nameErr = validateDisplayLabel(entryName, '先攻单位名称', 32)
  if (nameErr) return `❌ ${nameErr}`

  const isPlainConst = round.normalizedExpr === String(round.total) && round.detail === String(round.total)
  const rollDisplay = isPlainConst ? String(round.total) : formatSingleRollLine(round)
  const nextInit = sortAndUpsertInit(group.init, {
    name: entryName,
    value: round.total,
    ...(isPlainConst ? {} : { detail: rollDisplay }),
    userId: env.session.userId,
  })

  await patchGroupSettings(env.ctx.db, scopeId, { init: nextInit })
  return `⚔️ ${entryName} 投掷先攻：${rollDisplay}（已加入先攻列表）`
}

async function handleInit(env: HandlerEnv, argText: string): Promise<OutgoingMessage> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  const group = await getGroupSettings(env.ctx.db, scopeId)
  const panelOpts = {
    allowMemberClear: env.ctx.config.allow_member_clear_init,
    botAdmins: env.ctx.botAdmins,
  }

  if (!trimmed || /^list$/i.test(trimmed)) return buildInitPanelCard(group.init, panelOpts)

  if (/^(?:next|n)$/i.test(trimmed)) {
    if (group.init.entries.length === 0) return buildInitPanelCard(group.init, panelOpts)
    const nextInit = advanceInitTurn(group.init)
    await patchGroupSettings(env.ctx.db, scopeId, { init: nextInit })
    const active = nextInit.entries[nextInit.turnIndex]!
    return buildInitPanelCard(nextInit, {
      ...panelOpts,
      announcement: `第 ${nextInit.round} 轮 · 轮到「${active.name}」（先攻 ${active.value}）行动！`,
    })
  }

  const delMatch = /^(?:del|rm)\s+(.+)$/i.exec(trimmed)
  if (delMatch) {
    const targetName = delMatch[1]!.trim()
    const { state: nextInit, removed } = removeInitEntry(group.init, targetName)
    if (!removed) return `❌ 先攻列表中未找到「${targetName}」。`
    await patchGroupSettings(env.ctx.db, scopeId, { init: nextInit })
    return `🗑️ 已从先攻列表移除「${targetName}」。\n${formatInitList(nextInit)}`
  }

  if (/^(?:clr|clear)$/i.test(trimmed)) {
    if (!env.ctx.config.allow_member_clear_init && !meetsPermission(env.session, 'group_admin')) {
      return '❌ 权限不足：当前配置仅允许群管理员或 Bot 管理员清空先攻列表。'
    }
    await patchGroupSettings(env.ctx.db, scopeId, { init: emptyInitState() })
    return '🧹 已清空当前会话的先攻列表。'
  }

  return '❌ 先攻指令用法：.init [list|next|del <名称>|clr]'
}

async function handleSetCoc(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  if (!trimmed) {
    const group = await getGroupSettings(env.ctx.db, scopeId)
    const currentRule = group.cocRule ?? normalizeCocRule(env.ctx.config.default_coc_rule, 0)
    return [
      `📜 当前 COC7 房规：${COC_RULES[currentRule].name}`,
      ...Object.values(COC_RULES).map((r) => `  ${r.id}: ${r.summary}`),
      '使用 .setcoc <0-5> 切换当前会话房规。',
    ].join('\n')
  }
  if (!/^[0-5]$/.test(trimmed)) return '❌ 房规编号必须为 0~5 的整数，发送 .setcoc 查看全部规则说明。'
  const nextRule = Number(trimmed) as CocHouseRule
  await patchGroupSettings(env.ctx.db, scopeId, { cocRule: nextRule })
  return `✅ 已将当前会话 COC7 房规设置为：${COC_RULES[nextRule].name}（${COC_RULES[nextRule].summary}）`
}

async function handleDiceBind(env: HandlerEnv, argText: string): Promise<string> {
  const codeArg = argText.trim()
  if (env.session.scene === 'guild_dm') {
    return 'ℹ️ 频道私信本身已经是私密会话，无需绑定，直接使用 .rh 即可。'
  }
  if (env.session.scene === 'c2c') {
    if (codeArg) {
      return '🔗 请在私聊直接发送 /dice bind（不带参数）获取 6 位绑定码，然后到目标群聊中发送 /dice bind <绑定码> 完成绑定。'
    }
    const { code } = await createBindCode(env.ctx.db, env.session.userId, Date.now(), env.rng)
    return [
      `🔗 已生成暗骰私聊绑定码：${code}（5 分钟内有效）`,
      `请在目标群聊中发送：/dice bind ${code}`,
      '请勿将绑定码转发给他人；核销后立即失效。',
    ].join('\n')
  }
  if (!codeArg) {
    return '🔒 为防止绑定码在群内泄露，请先私聊机器人发送 /dice bind 获取 6 位绑定码，再回到本群发送 /dice bind <绑定码> 完成绑定。'
  }
  const c2cUserId = await consumeBindCode(env.ctx.db, codeArg, env.session.userId)
  if (!c2cUserId) return '❌ 绑定码无效或已过期，请私聊机器人重新发送 /dice bind 获取新的绑定码。'
  return '✅ 暗骰私聊通道绑定成功！现在可以在群聊中使用 .rh 进行暗骰，结果将通过私聊发送给你。'
}

async function handleDiceUnbind(env: HandlerEnv): Promise<string> {
  const { linksRemoved, codesRemoved } = await deleteDmLinks(env.ctx.db, env.session.userId)
  return linksRemoved === 0 && codesRemoved === 0
    ? 'ℹ️ 当前没有已绑定的暗骰私聊通道或未核销的绑定码。'
    : '✅ 已解除暗骰私聊绑定并清理未使用的绑定码。'
}

async function handleDiceDefaultSides(env: HandlerEnv, argText: string): Promise<string> {
  const trimmed = argText.trim()
  const scopeId = getScopeId(env.session)
  const maxSides = clampInt(env.ctx.config.max_dice_sides, 10000, 2, 100000)
  const globalDefault = clampInt(env.ctx.config.default_dice, 100, 2, maxSides)

  if (!trimmed) {
    const group = await getGroupSettings(env.ctx.db, scopeId)
    const effective = group.defaultDice != null ? clampInt(group.defaultDice, globalDefault, 2, maxSides) : globalDefault
    return `🎲 当前会话默认骰面：d${effective}（使用 /dice default <面数> 修改，/dice default clr 恢复全局默认）`
  }
  if (/^(?:clr|clear|reset)$/i.test(trimmed)) {
    await patchGroupSettings(env.ctx.db, scopeId, { defaultDice: null })
    return `✅ 已恢复默认骰面为全局配置：d${globalDefault}`
  }
  if (!/^\d+$/.test(trimmed)) return `❌ 默认面数必须为 2~${maxSides} 的整数。`
  const sides = Number(trimmed)
  if (sides < 2 || sides > maxSides) return `❌ 默认面数必须在 2~${maxSides} 之间。`
  await patchGroupSettings(env.ctx.db, scopeId, { defaultDice: sides })
  return `✅ 已将当前会话默认骰面设置为：d${sides}`
}

async function handleDiceRoot(env: HandlerEnv, argText: string): Promise<OutgoingMessage> {
  const trimmed = argText.trim()
  if (!trimmed || /^help$/i.test(trimmed)) return buildHelpCard()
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
      return buildHelpCard()
  }
}

/** 统一错误边界：DiceError 转为清晰提示；非预期异常记录日志后上抛，不向用户泄露底层错误 */
function withErrorGuard(action: string, fn: DiceHandler): DiceHandler {
  return async (env, argText, command) => {
    try {
      return await fn(env, argText, command)
    } catch (err) {
      if (err instanceof DiceError) return `❌ ${err.message}`
      env.ctx.logger.error(`${action}执行异常`, { error: err instanceof Error ? err.message : String(err) })
      throw err
    }
  }
}

const COMMAND_HANDLERS: Readonly<Record<string, DiceHandler>> = {
  r: withErrorGuard('掷骰', handleRoll),
  rd: withErrorGuard('掷骰', handleRoll),
  rh: withErrorGuard('暗骰', handleHiddenRoll),
  ra: withErrorGuard('COC7检定', handleCocCheck),
  rc: withErrorGuard('COC7检定', handleCocCheck),
  st: withErrorGuard('角色卡更新', handleSheet),
  sc: withErrorGuard('理智检定', handleSanCheck),
  ri: withErrorGuard('先攻投掷', handleRollInit),
  init: withErrorGuard('先攻管理', handleInit),
  pc: withErrorGuard('角色卡管理', handlePc),
  nn: withErrorGuard('昵称设置', handleNickname),
  coc: withErrorGuard('COC生成', (env, argText) => handleCharGen(env, argText, 'coc')),
  dnd: withErrorGuard('DND生成', (env, argText) => handleCharGen(env, argText, 'dnd')),
  en: withErrorGuard('技能成长', handleSkillGrowth),
  ti: withErrorGuard('临时疯狂', (env) => handleInsanity(env, 'ti')),
  li: withErrorGuard('总结疯狂', (env) => handleInsanity(env, 'li')),
  setcoc: withErrorGuard('房规设置', handleSetCoc),
  dice: withErrorGuard('骰娘管理', handleDiceRoot),
  'dice bind': withErrorGuard('暗骰绑定', handleDiceBind),
  'dice unbind': withErrorGuard('暗骰解绑', handleDiceUnbind),
}

/** 统一分发器：供 `/` 命令与 `.`/`。` 正则共同复用 */
export async function dispatchCommand(
  env: HandlerEnv,
  command: string,
  argText: string,
): Promise<void> {
  const fn = COMMAND_HANDLERS[command.toLowerCase()]
  if (!fn) return
  const reply = await fn(env, argText, command)
  await replyWithCardFallback(env.session, env.ctx, reply)
}

type DiceButtonCore = (input: ButtonInput<Config>) => Promise<OutgoingMessage | InteractionCode>

function withButtonGuard(action: string, fn: DiceButtonCore): ButtonHandler<Config> {
  return async (input) => {
    try {
      const result = await fn(input)
      if (typeof result === 'number') return result
      await replyWithCardFallback(input.session, input.ctx, result)
      return undefined
    } catch (err) {
      if (err instanceof DiceError) {
        await replyWithCardFallback(input.session, input.ctx, `❌ ${err.message}`)
        return undefined
      }
      input.ctx.logger.error(`${action}按钮执行异常`, {
        buttonId: input.buttonId,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }
}

const handlePcSwitchButton: ButtonHandler<Config> = withButtonGuard(
  '切换角色卡',
  async ({ session, ctx, buttonData }) => {
    const sep = buttonData.indexOf(':')
    if (sep <= 0) return 1
    const ownerId = buttonData.slice(0, sep)
    const cardName = buttonData.slice(sep + 1)
    if (!cardName) return 1
    if (ownerId && session.userId !== ownerId) return 4
    if (validateCardName(cardName)) return 1

    const { scopeId, displayName, nickname } = await resolveActorContext({ session, ctx })
    const existing = await getSheet(ctx.db, scopeId, session.userId, cardName)
    if (!existing && cardName !== DEFAULT_CARD_NAME) {
      return `❌ 角色卡「${cardName}」已不存在（可能已被删除），请发送 .pc list 查看最新列表。`
    }
    await upsertProfile(ctx.db, scopeId, session.userId, nickname, cardName)
    return `✅ ${displayName} 已切换当前角色卡为「${cardName}」。`
  },
)

const PC_SWITCH_HANDLERS: Record<string, ButtonHandler<Config>> = Object.fromEntries(
  PC_SWITCH_BUTTON_IDS.map((id) => [id, handlePcSwitchButton]),
)

export const BUTTON_HANDLERS: Record<string, ButtonHandler<Config>> = {
  dice_roll_d100: withButtonGuard('快捷掷骰', ({ session, ctx }) => handleRoll({ session, ctx }, '1d100', 'r')),

  dice_coc_apply: withButtonGuard('导入COC角色卡', async ({ session, ctx, buttonData }) => {
    const stats = decodeCocStats(buttonData)
    if (!stats) return 1
    const hp = Math.floor((stats.con + stats.siz) / 10)
    const mp = Math.floor(stats.pow / 5)
    const san = stats.pow
    const { scopeId, displayName, activeCard } = await resolveActorContext({ session, ctx })
    const mutations: SheetMutation[] = [
      { kind: 'set', key: '力量', value: stats.str },
      { kind: 'set', key: '体质', value: stats.con },
      { kind: 'set', key: '体型', value: stats.siz },
      { kind: 'set', key: '敏捷', value: stats.dex },
      { kind: 'set', key: '外貌', value: stats.app },
      { kind: 'set', key: '智力', value: stats.int },
      { kind: 'set', key: '意志', value: stats.pow },
      { kind: 'set', key: '教育', value: stats.edu },
      { kind: 'set', key: '幸运', value: stats.luk },
      { kind: 'set', key: '生命', value: hp },
      { kind: 'set', key: '魔法', value: mp },
      { kind: 'set', key: '理智', value: san },
    ]
    await applySheetMutations({
      db: ctx.db,
      config: ctx.config,
      scopeId,
      userId: session.userId,
      cardName: activeCard,
      mutations,
    })
    return [
      `✅ ${displayName} 已将 COC7 属性导入角色卡「${activeCard}」：`,
      `力量:${stats.str} 体质:${stats.con} 体型:${stats.siz} 敏捷:${stats.dex} 外貌:${stats.app} 智力:${stats.int} 意志:${stats.pow} 教育:${stats.edu} 幸运:${stats.luk}`,
      `生命:${hp} 魔法:${mp} 理智:${san}`,
    ].join('\n')
  }),

  dice_coc_again: withButtonGuard('COC重新车卡', ({ session, ctx }) => handleCharGen({ session, ctx }, '1', 'coc')),
  dice_dnd_again: withButtonGuard('DND重新车卡', ({ session, ctx }) => handleCharGen({ session, ctx }, '1', 'dnd')),
  dice_init_next: withButtonGuard('先攻下一行动', ({ session, ctx }) => handleInit({ session, ctx }, 'next')),
  dice_init_show: withButtonGuard('先攻刷新列表', ({ session, ctx }) => handleInit({ session, ctx }, 'list')),

  dice_init_clr: withButtonGuard('清空先攻', async ({ session, ctx }) => {
    if (!ctx.config.allow_member_clear_init && !meetsPermission(session, 'group_admin')) {
      return 4
    }
    await patchGroupSettings(ctx.db, getScopeId(session), { init: emptyInitState() })
    return '🧹 已清空当前会话的先攻列表。'
  }),

  dice_ra_int: withButtonGuard('灵感检定', async ({ session, ctx }) => {
    const { actorName, execution } = await runScopedCocCheck({
      db: ctx.db,
      config: ctx.config,
      scopeId: getScopeId(session),
      userId: session.userId,
      fallbackName: fallbackDisplayName(session),
      skillName: '智力',
    })
    return formatCocCheckReply(actorName, execution)
  }),

  dice_ti: withButtonGuard('抽取临时疯狂', ({ session, ctx }) => handleInsanity({ session, ctx }, 'ti')),

  ...PC_SWITCH_HANDLERS,
}
