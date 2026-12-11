import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  deliverReply,
  extractManifest,
  normalizePlugin,
  validateManifest,
  validateToolValue,
  type PluginTool,
  type PluginToolResult,
  type ToolActor,
} from '@qqbot/sdk'
import { createMockContext, createMockSession, runCommand, type MockContext, type MockSessionOptions } from '@qqbot/sdk/testing'
import plugin, { type Config, type DiceService } from '../src/index.js'
import { DEFAULT_CONFIG } from '../src/types.js'
import { createSqliteDB } from './sqlite-db.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

interface Harness {
  ctx: MockContext<Config>
  close: () => void
}

async function setupHarness(configOverride?: Partial<Config>): Promise<Harness> {
  const { db, raw } = createSqliteDB()
  const ctx = createMockContext(plugin, {
    db,
    rewriteSql: true,
    config: { ...DEFAULT_CONFIG, ...configOverride },
  })
  await plugin.hooks?.onInstall?.(ctx)
  return { ctx, close: () => raw.close() }
}

async function runRegexMessage(
  ctx: MockContext<Config>,
  content: string,
  sessionOptions: MockSessionOptions = {},
) {
  const session = createMockSession({ content, ...sessionOptions })
  const normalized = normalizePlugin(plugin)
  for (const rule of normalized.regex) {
    const re = new RegExp(rule.pattern, rule.flags)
    const match = content.match(re)
    if (match) {
      await deliverReply(session, await rule.handler({ session, ctx, match }))
      if (rule.block) break
    }
  }
  return session
}

async function invokeDeclaredTool(
  ctx: MockContext<Config>,
  toolName: 'roll' | 'check' | 'sheet',
  input: unknown,
  actor: ToolActor = {
    userId: 'u-player-1',
    scene: 'group',
    targetId: 'g-table-1',
    memberRole: 'member',
    isBotAdmin: false,
  },
): Promise<PluginToolResult> {
  const tool = plugin.tools?.[toolName] as PluginTool<Config> | undefined
  if (!tool) throw new Error(`工具未声明：${toolName}`)
  const schemaErr = validateToolValue(tool.inputSchema, input)
  if (schemaErr) {
    return { status: 'failed', error: { code: 'SCHEMA_INVALID', message: schemaErr, retryable: false } }
  }
  if (!tool.service || !tool.method) {
    throw new Error(`期望 ${toolName} 绑定到 service`)
  }
  const svc = plugin.services?.[tool.service]?.(ctx) as Record<string, (...args: unknown[]) => unknown>
  const callInput = {
    ctx,
    input,
    actor,
    caller: { plugin: 'agent', botId: ctx.botId },
    callId: 'call-1',
    idempotencyKey: 'idem-1',
    signal: new AbortController().signal,
    deadline: Date.now() + 5000,
  }
  const args = tool.mapInput ? await tool.mapInput(callInput) : [input]
  const rawResult = await svc[tool.method]!(...args)
  return tool.mapOutput(rawResult)
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

describe('清单与契约校验', () => {
  it('extractManifest + validateManifest 零错误且满足 apiVersion 5 与工具声明', () => {
    const manifest = extractManifest(plugin, pkg)
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.name).toBe('dice')
    expect(manifest.apiVersion).toBe(5)
    expect(manifest.permissions).toEqual(['db', 'proactive'])
    expect(manifest.hasMiddleware).toBe(false)
    expect(manifest.services).toEqual(['dice'])
    expect(manifest.tools?.map((t) => t.name)).toEqual(['roll', 'check', 'sheet'])
  })
})

describe('角色卡、多卡切换、昵称与 COC7 完整流程（真实 SQLite D1）', () => {
  it('支持 .st 录入/增减/查询/删除/清空、.pc 多卡切换与 .nn 昵称', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-1', userId: 'u-1', userName: '原名' }

    // 设置昵称
    const nn1 = await runCommand(plugin, 'nn', '调查员阿莱克斯', { ctx: h.ctx, session: sessionOpt })
    expect(nn1.replies[0]).toContain('调查员阿莱克斯')

    // 紧贴中文 + 别名录入
    const st1 = await runCommand(plugin, 'st', '力量60敏捷50体质55 侦查70 hp12 san65', { ctx: h.ctx, session: sessionOpt })
    expect(st1.replies[0]).toContain('调查员阿莱克斯')
    expect(st1.replies[0]).toContain('力量=60')
    expect(st1.replies[0]).toContain('生命=12')
    expect(st1.replies[0]).toContain('理智=65')

    // 增量修改（整数 + 骰子表达式）
    const stDelta = await runCommand(plugin, 'st', 'hp-3 san+1d3', { ctx: h.ctx, session: sessionOpt })
    expect(stDelta.replies[0]).toContain('生命：12-3→9')
    expect(stDelta.replies[0]).toContain('理智：65+1d3')

    // 查询单项与全部
    const showOne = await runCommand(plugin, 'st', 'show STR', { ctx: h.ctx, session: sessionOpt })
    expect(showOne.replies[0]).toContain('力量')
    expect(showOne.replies[0]).toContain('60')

    // 多角色卡 .pc new / list / tag / del
    const pcNew = await runCommand(plugin, 'pc', 'new 备用侦探', { ctx: h.ctx, session: sessionOpt })
    expect(pcNew.replies[0]).toContain('备用侦探')

    await runCommand(plugin, 'st', '侦查85 力量40', { ctx: h.ctx, session: sessionOpt })
    const pcList = await runCommand(plugin, 'pc', 'list', { ctx: h.ctx, session: sessionOpt })
    expect(pcList.replies[0]).toContain('▶ 备用侦探')
    expect(pcList.replies[0]).toContain('默认')

    // 切回默认卡，确认属性独立
    await runCommand(plugin, 'pc', 'tag 默认', { ctx: h.ctx, session: sessionOpt })
    const showSpot = await runCommand(plugin, 'st', 'show 侦查', { ctx: h.ctx, session: sessionOpt })
    expect(showSpot.replies[0]).toContain('70')

    // 删除备用卡 + 删除属性 + 清空卡 + 清空昵称
    await runCommand(plugin, 'pc', 'tag 备用侦探', { ctx: h.ctx, session: sessionOpt })
    const pcDel = await runCommand(plugin, 'pc', 'del 备用侦探', { ctx: h.ctx, session: sessionOpt })
    expect(pcDel.replies[0]).toContain('已删除角色卡「备用侦探」')
    expect(pcDel.replies[0]).toContain('自动切回「默认」')

    const stDel = await runCommand(plugin, 'st', 'del 敏捷', { ctx: h.ctx, session: sessionOpt })
    expect(stDel.replies[0]).toContain('敏捷')

    const stClr = await runCommand(plugin, 'st', 'clr', { ctx: h.ctx, session: sessionOpt })
    expect(stClr.replies[0]).toContain('已清空角色卡「默认」')
    const stEmpty = await runCommand(plugin, 'st', 'show', { ctx: h.ctx, session: sessionOpt })
    expect(stEmpty.replies[0]).toContain('暂无属性')

    const nnClr = await runCommand(plugin, 'nn', 'clr', { ctx: h.ctx, session: sessionOpt })
    expect(nnClr.replies[0]).toContain('原名')
  })

  it('支持 /dice 帮助、/dice default 群默认骰面与 .rh 主动推送失败提示', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const grp: MockSessionOptions = { scene: 'group', targetId: 'g-misc', userId: 'u-misc', userName: '小李' }
    const dm: MockSessionOptions = { scene: 'c2c', targetId: 'c2c-misc', userId: 'c2c-misc', userName: '小李' }

    const help = await runCommand(plugin, 'dice', '', { ctx: h.ctx, session: grp })
    expect(help.replies[0]).toContain('TRPG 跑团骰娘')

    const setDef = await runCommand(plugin, 'dice', 'default 20', { ctx: h.ctx, session: grp })
    expect(setDef.replies[0]).toContain('d20')
    const rollDef = await runCommand(plugin, 'r', 'd', { ctx: h.ctx, session: grp })
    expect(rollDef.replies[0]).toContain('1d20 =')

    const resetDef = await runCommand(plugin, 'dice', 'default clr', { ctx: h.ctx, session: grp })
    expect(resetDef.replies[0]).toContain('d100')

    // 绑定后模拟主动私聊发送失败，不应泄露点数
    const req = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: grp })
    const code = /绑定码：([A-Z0-9]{6})/.exec(String(req.replies[0]))![1]!
    await runCommand(plugin, 'dice bind', code, { ctx: h.ctx, session: dm })

    const origSend = h.ctx.api.sendMessage
    h.ctx.api.sendMessage = async () => ({ ok: false, status: 403, error: 'forbidden', raw: null })
    const failRh = await runCommand(plugin, 'rh', '1d100 密谋', { ctx: h.ctx, session: grp })
    h.ctx.api.sendMessage = origSend
    expect(failRh.replies[0]).toContain('私聊发送失败')
    expect(failRh.replies[0]).not.toContain('1d100 =')
  })

  it('支持 .ra / .rc、.sc 自动扣 SAN、.en 成长、.setcoc、.coc/.dnd/.ti/.li', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-coc', userId: 'u-2', userName: '小张' }

    await runCommand(plugin, 'st', '力量60 侦查75 san60', { ctx: h.ctx, session: sessionOpt })

    const ra1 = await runCommand(plugin, 'ra', '侦查', { ctx: h.ctx, session: sessionOpt })
    expect(ra1.replies[0]).toMatch(/侦查.*\/ 75 → 【(大成功|极难成功|困难成功|普通成功|失败|大失败)】/)

    const rc1 = await runCommand(plugin, 'rc', 'b 力量+10', { ctx: h.ctx, session: sessionOpt })
    expect(rc1.replies[0]).toContain('60+10=70')
    expect(rc1.replies[0]).toContain('B[')

    // 设置房规
    const setcoc = await runCommand(plugin, 'setcoc', '2', { ctx: h.ctx, session: sessionOpt })
    expect(setcoc.replies[0]).toContain('规则 2')

    // .sc 扣减并同步到角色卡（用 5/5 稳定触发单次损失>=5 临时疯狂提示）
    const sc1 = await runCommand(plugin, 'sc', '5/5', { ctx: h.ctx, session: sessionOpt })
    expect(sc1.replies[0]).toContain('60 → 55')
    expect(sc1.replies[0]).toContain('已同步至角色卡')
    expect(sc1.replies[0]).toContain('临时疯狂')

    // 验证卡片 SAN 已持久化为 55
    const showSan = await runCommand(plugin, 'st', 'show san', { ctx: h.ctx, session: sessionOpt })
    expect(showSan.replies[0]).toContain('55')

    // .sc 显式指定 SAN 0 扣减，触发理智归零提示但不改动角色卡
    const scZero = await runCommand(plugin, 'sc', '5/5 3', { ctx: h.ctx, session: sessionOpt })
    expect(scZero.replies[0]).toContain('3 → 0')
    expect(scZero.replies[0]).toContain('不定性疯狂')
    const showSanAfter = await runCommand(plugin, 'st', 'show san', { ctx: h.ctx, session: sessionOpt })
    expect(showSanAfter.replies[0]).toContain('55')

    // .en 技能成长（目标设为 0 确保 1d100 > 0 必成长，并写回角色卡）
    await runCommand(plugin, 'st', '游泳0', { ctx: h.ctx, session: sessionOpt })
    const en1 = await runCommand(plugin, 'en', '游泳', { ctx: h.ctx, session: sessionOpt })
    expect(en1.replies[0]).toContain('成长成功')
    expect(en1.replies[0]).toContain('已同步至角色卡')

    // 生成器与疯狂表
    const coc = await runCommand(plugin, 'coc', '2', { ctx: h.ctx, session: sessionOpt })
    expect(coc.replies[0]).toContain('#1')
    expect(coc.replies[0]).toContain('#2')
    expect(coc.replies[0]).toContain('HP:')

    const dnd = await runCommand(plugin, 'dnd', '2', { ctx: h.ctx, session: sessionOpt })
    expect(dnd.replies[0]).toContain('#1')
    expect(dnd.replies[0]).toContain('#2')

    const ti = await runCommand(plugin, 'ti', '', { ctx: h.ctx, session: sessionOpt })
    expect(ti.replies[0]).toContain('临时疯狂')
    expect(ti.replies[0]).toContain('轮')

    const li = await runCommand(plugin, 'li', '', { ctx: h.ctx, session: sessionOpt })
    expect(li.replies[0]).toContain('总结疯狂')
    expect(li.replies[0]).toContain('小时')
  })
})

describe('先攻追踪与权限控制', () => {
  it('支持 .ri 加入、降序排序、.init next 轮转与 allow_member_clear_init 权限校验', async () => {
    const h = await setupHarness({ allow_member_clear_init: false })
    cleanups.push(h.close)
    const memberOpt: MockSessionOptions = { scene: 'group', targetId: 'g-init', userId: 'u-m', userName: '勇者', memberRole: 'member' }
    const adminOpt: MockSessionOptions = { scene: 'group', targetId: 'g-init', userId: 'u-a', userName: 'KP', memberRole: 'admin' }

    await runCommand(plugin, 'ri', '12 哥布林', { ctx: h.ctx, session: memberOpt })
    await runCommand(plugin, 'ri', '18', { ctx: h.ctx, session: memberOpt })
    await runCommand(plugin, 'ri', '15 守卫', { ctx: h.ctx, session: memberOpt })

    const list1 = await runCommand(plugin, 'init', '', { ctx: h.ctx, session: memberOpt })
    expect(list1.replies[0]).toContain('第 1 轮')
    expect(list1.replies[0]).toContain('▶ 1. 勇者：18')
    expect(list1.replies[0]).toContain('2. 守卫：15')
    expect(list1.replies[0]).toContain('3. 哥布林：12')

    // 推进 3 次进入第 2 轮
    const next1 = await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    expect(next1.replies[0]).toContain('轮到「守卫」')
    await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    const next3 = await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    expect(next3.replies[0]).toContain('第 2 轮')
    expect(next3.replies[0]).toContain('轮到「勇者」')

    // 移除条目
    const delRes = await runCommand(plugin, 'init', 'del 哥布林', { ctx: h.ctx, session: memberOpt })
    expect(delRes.replies[0]).not.toContain('3. 哥布林')

    // allow_member_clear_init = false 时普通成员不能清空，群管理员可清空
    const denied = await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: memberOpt })
    expect(denied.replies[0]).toContain('权限不足')

    const allowed = await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: adminOpt })
    expect(allowed.replies[0]).toContain('已清空')
  })
})

describe('暗骰 (.rh) 与私聊绑定流程 (/dice bind)', () => {
  it('未绑定时群内不泄露并引导绑定；绑定后私聊推送结果并记录 ctx.api.calls', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const groupSession: MockSessionOptions = { scene: 'group', targetId: 'g-secret', userId: 'grp-user-1', userName: '盗贼' }
    const c2cSession: MockSessionOptions = { scene: 'c2c', targetId: 'c2c-user-1', userId: 'c2c-user-1', userName: '盗贼' }

    // 1. 单聊 .rh 直接返回结果
    const c2cRh = await runCommand(plugin, 'rh', '1d100 潜行', { ctx: h.ctx, session: c2cSession })
    expect(c2cRh.replies[0]).toContain('[暗骰]')
    expect(c2cRh.replies[0]).toContain('潜行')

    // 2. 群内未绑定时拦截
    const unbound = await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupSession })
    expect(unbound.replies[0]).toContain('/dice bind')
    expect(h.ctx.api.calls).toHaveLength(0)

    // 3. 群内申请绑定码 -> 私聊核销绑定码
    const bindReq = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: groupSession })
    const codeMatch = /绑定码：([A-Z0-9]{6})/.exec(String(bindReq.replies[0]))
    expect(codeMatch).not.toBeNull()
    const code = codeMatch![1]!

    const bindConfirm = await runCommand(plugin, 'dice bind', code, { ctx: h.ctx, session: c2cSession })
    expect(bindConfirm.replies[0]).toContain('绑定成功')

    // 4. 群内暗骰：私聊收到完整结果，群内仅提示原因不泄露点数
    const boundRh = await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupSession })
    expect(boundRh.replies[0]).toContain('进行了一次暗骰（偷窃）')
    expect(boundRh.replies[0]).not.toContain('1d100 =')

    expect(h.ctx.api.calls).toHaveLength(1)
    expect(h.ctx.api.calls[0]!.path).toBe('send:c2c:c2c-user-1')
    expect(JSON.stringify(h.ctx.api.calls[0]!.body)).toContain('[暗骰结果]')
    expect(JSON.stringify(h.ctx.api.calls[0]!.body)).toContain('1d100')

    // 5. 解绑后恢复未绑定状态
    const unbind = await runCommand(plugin, 'dice unbind', '', { ctx: h.ctx, session: groupSession })
    expect(unbind.replies[0]).toContain('已解除')

    const afterUnbind = await runCommand(plugin, 'rh', '1d100', { ctx: h.ctx, session: groupSession })
    expect(afterUnbind.replies[0]).toContain('/dice bind')
  })
})

describe('点号 / 全角句号正则双触发', () => {
  it('支持 .r1d100、。r3d6+2 伤害、.ra侦查、.st力量60、.rd100 且不误伤普通英文词', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-dot', userId: 'u-dot', userName: '小王' }

    const s1 = await runRegexMessage(h.ctx, '.r1d100', sessionOpt)
    expect(s1.replies[0]).toContain('1d100')

    const s2 = await runRegexMessage(h.ctx, '。r3d6+2 伤害', sessionOpt)
    expect(s2.replies[0]).toContain('3d6+2')
    expect(s2.replies[0]).toContain('伤害')

    const s3 = await runRegexMessage(h.ctx, '.st力量60侦查70', sessionOpt)
    expect(s3.replies[0]).toContain('力量=60')
    expect(s3.replies[0]).toContain('侦查=70')

    const s4 = await runRegexMessage(h.ctx, '.ra侦查', sessionOpt)
    expect(s4.replies[0]).toContain('侦查')
    expect(s4.replies[0]).toContain('/ 70')

    const s5 = await runRegexMessage(h.ctx, '.rd100', sessionOpt)
    expect(s5.replies[0]).toContain('1d100')

    // 常见后缀词不应触发骰娘正则
    for (const ignored of ['.env', '.str', '.real', '.readme', '.list', '.time']) {
      const s = await runRegexMessage(h.ctx, ignored, sessionOpt)
      expect(s.replies).toHaveLength(0)
    }

    // 关闭 enable_dot_prefix 后不回复
    const disabled = await setupHarness({ enable_dot_prefix: false })
    cleanups.push(disabled.close)
    const sOff = await runRegexMessage(disabled.ctx, '.r1d100', sessionOpt)
    expect(sOff.replies).toHaveLength(0)
  })
})

describe('Services 与 core.tools (Agent 集成)', () => {
  it('dice.roll / dice.check / dice.sheet 工具完整可用且通过输入 Schema 校验', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)

    // 1. dice.roll
    const rollRes = await invokeDeclaredTool(h.ctx, 'roll', { expression: '4d6kh3', reason: '属性掷骰' })
    expect(rollRes.status).toBe('success')
    const rollOut = rollRes.output as { total: number; expression: string; reason: string }
    expect(rollOut.expression).toBe('4d6kh3')
    expect(rollOut.total).toBeGreaterThanOrEqual(3)
    expect(rollOut.total).toBeLessThanOrEqual(18)
    expect(rollOut.reason).toBe('属性掷骰')

    // 非法表达式返回 status: 'failed'
    const badRoll = await invokeDeclaredTool(h.ctx, 'roll', { expression: '999d6' })
    expect(badRoll.status).toBe('failed')
    expect(badRoll.error?.code).toBe('DICE_LIMIT')

    // 2. dice.sheet: set -> adjust -> get -> list_cards
    const setRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      attributes: { 侦查: 75, hp: 12, san: 65 },
    })
    expect(setRes.status).toBe('success')

    const adjRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'adjust',
      attributes: { hp: -3, san: '-1d3' },
    })
    expect(adjRes.status).toBe('success')
    const adjOut = adjRes.output as { attributes: Record<string, number> }
    expect(adjOut.attributes['生命']).toBe(9)
    expect(adjOut.attributes['理智']).toBeGreaterThanOrEqual(62)
    expect(adjOut.attributes['理智']).toBeLessThanOrEqual(64)

    const getRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'get',
      keys: ['侦查', 'hp', '未录入技能'],
    })
    expect(getRes.status).toBe('success')
    expect(getRes.output).toMatchObject({
      attributes: { 侦查: 75, 生命: 9 },
      missingKeys: ['未录入技能'],
    })

    const listRes = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'list_cards' })
    expect(listRes.status).toBe('success')

    // 3. dice.check 自动读取刚才写入的角色卡属性
    const checkRes = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1 })
    expect(checkRes.status).toBe('success')
    const checkOut = checkRes.output as { target: number; roll: number; level: string; canonicalSkill: string }
    expect(checkOut.target).toBe(75)
    expect(checkOut.canonicalSkill).toBe('侦查')
    expect(checkOut.roll).toBeGreaterThanOrEqual(1)
    expect(checkOut.roll).toBeLessThanOrEqual(100)

    // bonus + penalty 同时传入返回 failed
    const conflictCheck = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1, penalty: 1 })
    expect(conflictCheck.status).toBe('failed')

    // 直接通过 services.dice 也可编程调用
    const svc = plugin.services!.dice!(h.ctx) as DiceService
    const direct = svc.roll({ expression: '2d6+3' })
    expect(direct.ok).toBe(true)
  })
})
