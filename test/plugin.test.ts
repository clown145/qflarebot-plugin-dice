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
import { createBindCode, MAX_CARDS_PER_USER } from '../src/store.js'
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

/** 模拟 QFlareBot dispatcher：命中 block: true 的正则后会拦截下游事件（如 Agent） */
async function dispatchRegexWithDownstream(
  ctx: MockContext<Config>,
  content: string,
  sessionOptions: MockSessionOptions = {},
) {
  const session = createMockSession({ content, ...sessionOptions })
  const normalized = normalizePlugin(plugin)
  let blocked = false
  for (const rule of normalized.regex) {
    const re = new RegExp(rule.pattern, rule.flags)
    const match = content.match(re)
    if (match) {
      await deliverReply(session, await rule.handler({ session, ctx, match }))
      if (rule.block) {
        blocked = true
        break
      }
    }
  }
  return { session, reachedDownstream: !blocked }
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
  it('extractManifest + validateManifest 零错误且不含已移除的 enable_dot_prefix', () => {
    const manifest = extractManifest(plugin, pkg)
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.name).toBe('dice')
    expect(manifest.apiVersion).toBe(5)
    expect(manifest.permissions).toEqual(['db', 'proactive'])
    expect(manifest.hasMiddleware).toBe(false)
    expect(manifest.services).toEqual(['dice'])
    expect(manifest.tools?.map((t) => t.name)).toEqual(['roll', 'check', 'sheet'])
    const props = (manifest.configSchema as { properties?: Record<string, unknown> })?.properties ?? {}
    expect('enable_dot_prefix' in props).toBe(false)
    expect('enable_dot_prefix' in (manifest.defaultConfig as Record<string, unknown>)).toBe(false)
  })
})

describe('角色卡、多卡切换、昵称与 COC7 完整流程（真实 SQLite D1）', () => {
  it('支持 .st 录入/复合负号增减/查询/删除/清空、.pc 多卡切换与 .nn 昵称', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-1', userId: 'u-1', userName: '原名' }

    const nn1 = await runCommand(plugin, 'nn', '调查员阿莱克斯', { ctx: h.ctx, session: sessionOpt })
    expect(nn1.replies[0]).toContain('调查员阿莱克斯')

    const st1 = await runCommand(plugin, 'st', '力量60敏捷50体质55 侦查70 hp12 san65', { ctx: h.ctx, session: sessionOpt })
    expect(st1.replies[0]).toContain('调查员阿莱克斯')
    expect(st1.replies[0]).toContain('力量=60')
    expect(st1.replies[0]).toContain('生命=12')
    expect(st1.replies[0]).toContain('理智=65')

    // 增量修改（整数 + 骰子表达式）
    const stDelta = await runCommand(plugin, 'st', 'hp-3 san+1d3', { ctx: h.ctx, session: sessionOpt })
    expect(stDelta.replies[0]).toContain('生命：12-3→9')
    expect(stDelta.replies[0]).toContain('理智：65+1d3')

    // 复合有符号表达式：hp-2-3 (9-5=4)、hp+1-5 (4-4=0)、hp-3+1 (0-2=-2)
    const stComp1 = await runCommand(plugin, 'st', 'hp-2-3', { ctx: h.ctx, session: sessionOpt })
    expect(stComp1.replies[0]).toContain('生命：9-2-3(=-5)→4')
    const stComp2 = await runCommand(plugin, 'st', 'hp+1-5', { ctx: h.ctx, session: sessionOpt })
    expect(stComp2.replies[0]).toContain('生命：4+1-5(=-4)→0')
    const stComp3 = await runCommand(plugin, 'st', 'hp-3+1', { ctx: h.ctx, session: sessionOpt })
    expect(stComp3.replies[0]).toContain('生命：0-3+1(=-2)→-2')

    const showOne = await runCommand(plugin, 'st', 'show STR', { ctx: h.ctx, session: sessionOpt })
    expect(showOne.replies[0]).toContain('力量')
    expect(showOne.replies[0]).toContain('60')

    // 多角色卡 .pc new / list / tag / del（删除当前激活卡自动回退）
    const pcNew = await runCommand(plugin, 'pc', 'new 备用侦探', { ctx: h.ctx, session: sessionOpt })
    expect(pcNew.replies[0]).toContain('备用侦探')

    await runCommand(plugin, 'st', '侦查85 力量40', { ctx: h.ctx, session: sessionOpt })
    const pcList = await runCommand(plugin, 'pc', 'list', { ctx: h.ctx, session: sessionOpt })
    expect(pcList.replies[0]).toContain('▶ 备用侦探')
    expect(pcList.replies[0]).toContain('默认')

    await runCommand(plugin, 'pc', 'tag 默认', { ctx: h.ctx, session: sessionOpt })
    const showSpot = await runCommand(plugin, 'st', 'show 侦查', { ctx: h.ctx, session: sessionOpt })
    expect(showSpot.replies[0]).toContain('70')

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

  it('.st 在未落库的「默认」卡上同样受单用户 20 张角色卡上限约束，无法绕过建出第 21 张卡', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-quota', userId: 'u-quota', userName: '卡主' }

    for (let i = 1; i <= MAX_CARDS_PER_USER; i++) {
      const created = await runCommand(plugin, 'pc', `new 角色${i}`, { ctx: h.ctx, session: sessionOpt })
      expect(created.replies[0]).toContain(`角色${i}`)
    }

    // 切回从未落库过的「默认」卡后尝试 .st 写入，必须被 20 卡配额拦截
    await runCommand(plugin, 'pc', 'tag 默认', { ctx: h.ctx, session: sessionOpt })
    const blockedSt = await runCommand(plugin, 'st', '力量60', { ctx: h.ctx, session: sessionOpt })
    expect(blockedSt.replies[0]).toContain(`最多创建 ${MAX_CARDS_PER_USER} 张角色卡`)

    // .st clr 也不会借机写入第 21 张空卡
    const clrUnsaved = await runCommand(plugin, 'st', 'clr', { ctx: h.ctx, session: sessionOpt })
    expect(clrUnsaved.replies[0]).toContain('本就为空')
  })

  it('支持 /rd 100 一致性、/dice 帮助、/dice default 与异常上抛（不暴露底层 SQLite 错误）', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const grp: MockSessionOptions = { scene: 'group', targetId: 'g-misc', userId: 'u-misc', userName: '小李' }

    const rdBare = await runCommand(plugin, 'rd', '100', { ctx: h.ctx, session: grp })
    expect(rdBare.replies[0]).toContain('1d100 =')

    const rdArith = await runCommand(plugin, 'rd', '20+3', { ctx: h.ctx, session: grp })
    expect(rdArith.replies[0]).toContain('1d20+3 =')

    const rdMultiSpaced = await runCommand(plugin, 'rd', '3 # 1d6', { ctx: h.ctx, session: grp })
    expect(rdMultiSpaced.replies[0]).toContain('3 轮掷骰（1d6）')

    const enEvil = await runCommand(plugin, 'en', 'a' + ' '.repeat(5000) + '!', { ctx: h.ctx, session: grp })
    expect(enEvil.replies[0]).toContain('过长')

    const help = await runCommand(plugin, 'dice', '', { ctx: h.ctx, session: grp })
    expect(help.replies[0]).toContain('TRPG 跑团骰娘')

    const setDef = await runCommand(plugin, 'dice', 'default 20', { ctx: h.ctx, session: grp })
    expect(setDef.replies[0]).toContain('d20')
    const rollDef = await runCommand(plugin, 'r', 'd', { ctx: h.ctx, session: grp })
    expect(rollDef.replies[0]).toContain('1d20 =')

    const resetDef = await runCommand(plugin, 'dice', 'default clr', { ctx: h.ctx, session: grp })
    expect(resetDef.replies[0]).toContain('d100')

    // 模拟非预期底层 D1 故障：应向上抛出异常而非将原始 SQLite 错误文案回复给用户
    const brokenCtx = createMockContext(plugin, {
      db: {
        table: (n) => `p_dice_${n}`,
        async exec() {},
        async run() {
          throw new Error('SQLITE_BUSY: database is locked')
        },
        async all() {
          throw new Error('SQLITE_BUSY: database is locked')
        },
        async first() {
          throw new Error('SQLITE_BUSY: database is locked')
        },
      },
    })
    await expect(runCommand(plugin, 'r', '1d100', { ctx: brokenCtx, session: grp })).rejects.toThrow(/SQLITE_BUSY/)
  })

  it('支持 .ra / .rc（含 b60、spot hidden）、.sc 双分支校验、.en 成长、.setcoc、.coc/.dnd/.ti/.li', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-coc', userId: 'u-2', userName: '小张' }

    await runCommand(plugin, 'st', '力量60 侦查75 san60', { ctx: h.ctx, session: sessionOpt })

    const ra1 = await runCommand(plugin, 'ra', '侦查', { ctx: h.ctx, session: sessionOpt })
    expect(ra1.replies[0]).toMatch(/侦查.*\/ 75 → 【(大成功|极难成功|困难成功|普通成功|失败|大失败)】/)

    const raEnAlias = await runCommand(plugin, 'ra', 'spot hidden', { ctx: h.ctx, session: sessionOpt })
    expect(raEnAlias.replies[0]).toContain('/ 75')

    const raB60 = await runCommand(plugin, 'ra', 'b60', { ctx: h.ctx, session: sessionOpt })
    expect(raB60.replies[0]).toContain('B[')
    expect(raB60.replies[0]).toContain('/ 60')

    const rc1 = await runCommand(plugin, 'rc', 'b 力量+10', { ctx: h.ctx, session: sessionOpt })
    expect(rc1.replies[0]).toContain('60+10=70')
    expect(rc1.replies[0]).toContain('B[')

    const setcoc = await runCommand(plugin, 'setcoc', '2', { ctx: h.ctx, session: sessionOpt })
    expect(setcoc.replies[0]).toContain('规则 2')

    // .sc 非法失败分支立即报错
    const scBad = await runCommand(plugin, 'sc', '1/invalid', { ctx: h.ctx, session: sessionOpt })
    expect(scBad.replies[0]).toContain('❌')

    // .sc 扣减并同步到角色卡
    const sc1 = await runCommand(plugin, 'sc', '5/5', { ctx: h.ctx, session: sessionOpt })
    expect(sc1.replies[0]).toContain('60 → 55')
    expect(sc1.replies[0]).toContain('已同步至角色卡')
    expect(sc1.replies[0]).toContain('临时疯狂')

    const showSan = await runCommand(plugin, 'st', 'show san', { ctx: h.ctx, session: sessionOpt })
    expect(showSan.replies[0]).toContain('55')

    // .sc 显式指定 SAN 与 .en 显式指定技能值时不读取 {sheets} 表
    const sheetReadSqls: string[] = []
    const origFirst = h.ctx.db.first.bind(h.ctx.db)
    h.ctx.db.first = async <T>(sql: string, ...params: unknown[]) => {
      if (sql.includes('{sheets}')) sheetReadSqls.push(sql)
      return origFirst<T>(sql, ...params)
    }
    const scZero = await runCommand(plugin, 'sc', '5/5 3', { ctx: h.ctx, session: sessionOpt })
    const enExplicit = await runCommand(plugin, 'en', 'spot hidden 50', { ctx: h.ctx, session: sessionOpt })
    h.ctx.db.first = origFirst
    expect(sheetReadSqls).toHaveLength(0)
    expect(scZero.replies[0]).toContain('3 → 0')
    expect(scZero.replies[0]).toContain('不定性疯狂')
    expect(enExplicit.replies[0]).toContain('成长检定')
    const showSanAfter = await runCommand(plugin, 'st', 'show san', { ctx: h.ctx, session: sessionOpt })
    expect(showSanAfter.replies[0]).toContain('55')

    await runCommand(plugin, 'st', '游泳0', { ctx: h.ctx, session: sessionOpt })
    const en1 = await runCommand(plugin, 'en', '游泳', { ctx: h.ctx, session: sessionOpt })
    expect(en1.replies[0]).toContain('成长成功')
    expect(en1.replies[0]).toContain('已同步至角色卡')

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
  it('支持 .ri 无冗余常量展示、.init next 轮转、.init del 尾位回绕递增轮次与权限校验', async () => {
    const h = await setupHarness({ allow_member_clear_init: false })
    cleanups.push(h.close)
    const memberOpt: MockSessionOptions = { scene: 'group', targetId: 'g-init', userId: 'u-m', userName: '勇者', memberRole: 'member' }
    const adminOpt: MockSessionOptions = { scene: 'group', targetId: 'g-init', userId: 'u-a', userName: 'KP', memberRole: 'admin' }

    const riConst = await runCommand(plugin, 'ri', '18', { ctx: h.ctx, session: memberOpt })
    expect(riConst.replies[0]).toContain('投掷先攻：18（已加入先攻列表）')
    expect(riConst.replies[0]).not.toContain('18 = 18')

    await runCommand(plugin, 'ri', '15 守卫', { ctx: h.ctx, session: memberOpt })
    await runCommand(plugin, 'ri', '12 哥布林', { ctx: h.ctx, session: memberOpt })

    const list1 = await runCommand(plugin, 'init', '', { ctx: h.ctx, session: memberOpt })
    expect(list1.replies[0]).toContain('第 1 轮')
    expect(list1.replies[0]).toContain('▶ 1. 勇者：18')
    expect(list1.replies[0]).not.toContain('(18 = 18)')

    // 推进到最后一位（哥布林）后将其删除，应回绕到勇者并进入第 2 轮
    await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    const onGoblin = await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    expect(onGoblin.replies[0]).toContain('轮到「哥布林」')

    const delLastActive = await runCommand(plugin, 'init', 'del 哥布林', { ctx: h.ctx, session: memberOpt })
    expect(delLastActive.replies[0]).toContain('第 2 轮')
    expect(delLastActive.replies[0]).toContain('▶ 1. 勇者：18')

    // allow_member_clear_init = false 时普通成员不能清空，群管理员可清空
    const denied = await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: memberOpt })
    expect(denied.replies[0]).toContain('权限不足')

    const allowed = await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: adminOpt })
    expect(allowed.replies[0]).toContain('已清空')
  })
})

describe('暗骰 (.rh) 与反向安全绑定流程 (/dice bind)', () => {
  it('私聊签发绑定码、群聊原子核销防劫持/防重放、guild_dm 无需绑定、unbind 同步清待核销码', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const groupOwner: MockSessionOptions = { scene: 'group', targetId: 'g-secret', userId: 'grp-user-1', userName: '盗贼' }
    const groupAttacker: MockSessionOptions = { scene: 'group', targetId: 'g-secret', userId: 'grp-attacker', userName: '路人' }
    const c2cOwner: MockSessionOptions = { scene: 'c2c', targetId: 'c2c-user-1', userId: 'c2c-user-1', userName: '盗贼' }
    const c2cOther: MockSessionOptions = { scene: 'c2c', targetId: 'c2c-user-2', userId: 'c2c-user-2', userName: '他人' }
    const guildDm: MockSessionOptions = { scene: 'guild_dm', targetId: 'gdm-1', userId: 'gdm-user-1', userName: '频道玩家' }

    // 1. 单聊 / 频道私信 .rh 直接返回结果，且 guild_dm 调 /dice bind 不生成绑定码
    const c2cRh = await runCommand(plugin, 'rh', '1d100 潜行', { ctx: h.ctx, session: c2cOwner })
    expect(c2cRh.replies[0]).toContain('[暗骰]')
    const gdmBind = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: guildDm })
    expect(gdmBind.replies[0]).toContain('无需绑定')

    // 2. 群内直接发 /dice bind 不广播绑定码，仅引导先去私聊获取
    const grpNoCode = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: groupOwner })
    expect(grpNoCode.replies[0]).toContain('私聊机器人发送 /dice bind')
    expect(grpNoCode.replies[0]).not.toMatch(/绑定码：[A-Z0-9]{6}/)

    // 3. 群内未绑定时 .rh 拦截不泄露
    const unbound = await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupOwner })
    expect(unbound.replies[0]).toContain('/dice bind')
    expect(h.ctx.api.calls).toHaveLength(0)

    // 4. 私聊生成绑定码；再次申请会作废旧绑定码
    const bind1 = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })
    const oldCode = /绑定码：([A-Z0-9]{6})/.exec(String(bind1.replies[0]))![1]!

    const bind2 = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })
    const activeCode = /绑定码：([A-Z0-9]{6})/.exec(String(bind2.replies[0]))![1]!

    // 旧绑定码已失效
    const redeemOld = await runCommand(plugin, 'dice bind', oldCode, { ctx: h.ctx, session: groupOwner })
    expect(redeemOld.replies[0]).toContain('无效或已过期')

    // 碰撞测试：另一用户撞到同码时 INSERT OR IGNORE 不会覆盖已有待核销码
    let attempt = 0
    const collidingRng = () => (attempt++ < 6 ? 0 : 1)
    const firstFixed = await createBindCode(h.ctx.db, 'c2c-other-a', Date.now(), () => 0)
    const secondAvoided = await createBindCode(h.ctx.db, c2cOther.userId!, Date.now(), collidingRng)
    expect(secondAvoided.code).not.toBe(firstFixed.code)

    // 5. 群内核销有效绑定码成功；攻击者重放同码被原子 DELETE ... RETURNING 拦截
    const bindConfirm = await runCommand(plugin, 'dice bind', activeCode, { ctx: h.ctx, session: groupOwner })
    expect(bindConfirm.replies[0]).toContain('绑定成功')

    const replayAttack = await runCommand(plugin, 'dice bind', activeCode, { ctx: h.ctx, session: groupAttacker })
    expect(replayAttack.replies[0]).toContain('无效或已过期')

    // 6. 群内暗骰：私聊收到完整结果，群内仅提示原因
    const boundRh = await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupOwner })
    expect(boundRh.replies[0]).toContain('进行了一次暗骰（偷窃）')
    expect(boundRh.replies[0]).not.toContain('1d100 =')
    expect(h.ctx.api.calls).toHaveLength(1)
    expect(h.ctx.api.calls[0]!.path).toBe('send:c2c:c2c-user-1')

    // 7. 模拟私聊主动推送失败时不泄露点数
    const origSend = h.ctx.api.sendMessage
    h.ctx.api.sendMessage = async () => ({ ok: false, status: 403, error: 'forbidden', raw: null })
    const failRh = await runCommand(plugin, 'rh', '1d100 密谋', { ctx: h.ctx, session: groupOwner })
    h.ctx.api.sendMessage = origSend
    expect(failRh.replies[0]).toContain('私聊发送失败')
    expect(failRh.replies[0]).not.toContain('1d100 =')

    // 8. 私聊新开一个待核销码，随后 /dice unbind 同时清除 dm_links 和待核销 bind_codes
    const pendingBeforeUnbind = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })
    const pendingCode = /绑定码：([A-Z0-9]{6})/.exec(String(pendingBeforeUnbind.replies[0]))![1]!

    const unbind = await runCommand(plugin, 'dice unbind', '', { ctx: h.ctx, session: c2cOwner })
    expect(unbind.replies[0]).toContain('已解除')

    const redeemAfterUnbind = await runCommand(plugin, 'dice bind', pendingCode, { ctx: h.ctx, session: groupOwner })
    expect(redeemAfterUnbind.replies[0]).toContain('无效或已过期')

    const afterUnbind = await runCommand(plugin, 'rh', '1d100', { ctx: h.ctx, session: groupOwner })
    expect(afterUnbind.replies[0]).toContain('/dice bind')
  })
})

describe('精准分指令点号正则与下游事件不误拦截', () => {
  it('命中全部合法紧凑/全角点号写法，且放行全部易误伤日常聊天给下游插件', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-dot', userId: 'u-dot', userName: '小王' }

    const validCases: Array<[string, RegExp]> = [
      ['.r1d100', /1d100/],
      ['。r3d6+2 伤害', /3d6\+2.*伤害|伤害.*3d6\+2/],
      ['.r3#1d6', /3 轮/],
      ['.r3＃1d6', /3 轮/],
      ['.r(1d6+2)', /1d6\+2/],
      ['.r（1d6＋2）', /1d6\+2/],
      ['.rb', /B\[/],
      ['.rp2', /P2\[/],
      ['.r4dFkh3', /4dFkh3/],
      ['.rd100', /1d100/],
      ['.rd 100', /1d100/],
      ['.rd%', /1d100/],
      ['.rd％', /1d100/],
      ['.rdF', /1dF/],
      ['.rdFkh1', /1dFkh1/],
      ['.rhd100', /暗骰/],
      ['.st力量60侦查70', /力量=60.*侦查=70/],
      ['.ra侦查', /侦查.*\/ 70/],
      ['.sc1/1d6 60', /理智检定/],
      ['.sc1／1d6 60', /理智检定/],
      ['.ri+3', /1d20\+3/],
      ['.ri＋3', /1d20\+3/],
      ['.ri1d20+2 史莱姆', /史莱姆/],
    ]

    for (const [msg, expected] of validCases) {
      const { session, reachedDownstream } = await dispatchRegexWithDownstream(h.ctx, msg, sessionOpt)
      expect(reachedDownstream, `期望命中并拦截：${msg}`).toBe(false)
      expect(String(session.replies[0]), `回复校验：${msg}`).toMatch(expected)
    }

    // 所有普通聊天/技术术语必须完全不命中，且完整放行至下游（例如 Agent 插件）
    const nonMatchingChat = [
      '.nn-1',
      '.ti-84',
      '.li-ion',
      '.rc1',
      '.en-US',
      '.pc-1',
      '.coc-nvim',
      '.init-db',
      '.r1',
      '.rar',
      '.red',
      '...',
      '。然后',
      '.st-dev',
      '.sc-1',
      '.ri-test',
      '.rd-test',
      '.rdf-file',
      '.env',
      '.str',
      '.real',
      '.readme',
      '.list',
      '.time',
    ]
    for (const ignored of nonMatchingChat) {
      const { session, reachedDownstream } = await dispatchRegexWithDownstream(h.ctx, ignored, sessionOpt)
      expect(reachedDownstream, `不应拦截普通消息：${ignored}`).toBe(true)
      expect(session.replies, `不应回复普通消息：${ignored}`).toHaveLength(0)
    }
  })
})

describe('Services 与 core.tools (Agent 集成与配额/错误处理)', () => {
  it('dice.roll / dice.check / dice.sheet 完整可用，含复合负号、配额、安全整数与存储异常传播', async () => {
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

    const badRoll = await invokeDeclaredTool(h.ctx, 'roll', { expression: '999d6' })
    expect(badRoll.status).toBe('failed')
    expect(badRoll.error?.code).toBe('DICE_LIMIT')

    // 2. dice.sheet: set + 复合负号 adjust + 全局预算校验 + 安全整数校验
    const setRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      attributes: { 侦查: 75, hp: 12, san: 65 },
    })
    expect(setRes.status).toBe('success')

    const adjRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'adjust',
      attributes: { hp: '-2-3', san: '+1-5' },
    })
    expect(adjRes.status).toBe('success')
    const adjOut = adjRes.output as { attributes: Record<string, number> }
    expect(adjOut.attributes['生命']).toBe(7)
    expect(adjOut.attributes['理智']).toBe(61)

    // adjust 跨多属性总骰数超限拦截，且报错展示配置上限（最多 100 枚）
    const overBudget = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'adjust',
      attributes: { hp: '+60d6', san: '+50d6' },
    })
    expect(overBudget.status).toBe('failed')
    expect(overBudget.error?.code).toBe('DICE_LIMIT')
    expect(overBudget.error?.message).toContain('最多 100 枚')

    // 超大字符串整数拒绝
    const unsafeInt = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      attributes: { 幸运: '99999999999999999999999999' },
    })
    expect(unsafeInt.status).toBe('failed')
    expect(unsafeInt.error?.code).toBe('INVALID_INPUT')

    // 含控制字符的 cardName / key 拒绝
    const badCardName = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      cardName: '卡\n名',
      attributes: { 力量: 50 },
    })
    expect(badCardName.status).toBe('failed')

    const badAttrKey = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      attributes: { '力量\n注入': 50 },
    })
    expect(badAttrKey.status).toBe('failed')

    // 角色卡数量配额（最多 20 张卡，已有「默认」1 张，再建 19 张后第 21 张必须被拒）
    for (let i = 1; i < MAX_CARDS_PER_USER; i++) {
      const created = await invokeDeclaredTool(h.ctx, 'sheet', {
        action: 'set',
        cardName: `卡${i}`,
        attributes: { 力量: 50 },
      })
      expect(created.status).toBe('success')
    }
    const overQuotaCard = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'set',
      cardName: '第21张卡',
      attributes: { 力量: 50 },
    })
    expect(overQuotaCard.status).toBe('failed')
    expect(overQuotaCard.error?.code).toBe('DICE_LIMIT')

    const getRes = await invokeDeclaredTool(h.ctx, 'sheet', {
      action: 'get',
      keys: ['侦查', 'hp', '未录入技能'],
    })
    expect(getRes.status).toBe('success')
    expect(getRes.output).toMatchObject({
      attributes: { 侦查: 75, 生命: 7 },
      missingKeys: ['未录入技能'],
    })

    const listRes = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'list_cards' })
    expect(listRes.status).toBe('success')

    // 3. dice.check
    const checkRes = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1 })
    expect(checkRes.status).toBe('success')
    const checkOut = checkRes.output as { target: number; roll: number; level: string; canonicalSkill: string }
    expect(checkOut.target).toBe(75)
    expect(checkOut.canonicalSkill).toBe('侦查')

    const conflictCheck = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1, penalty: 1 })
    expect(conflictCheck.status).toBe('failed')

    // 4. 写工具遭遇非预期 D1 存储异常时向上抛出（让框架归类为 status: 'unknown'，而非伪装为 failed）
    const brokenCtx = createMockContext(plugin, {
      db: {
        table: (n) => `p_dice_${n}`,
        async exec() {},
        async run() {
          throw new Error('D1_ERROR: network timeout')
        },
        async all() {
          return []
        },
        async first() {
          return null
        },
      },
    })
    const brokenSvc = plugin.services!.dice!(brokenCtx) as DiceService
    await expect(
      brokenSvc.sheet(
        { userId: 'u-1', scene: 'group', targetId: 'g-1', memberRole: 'member', isBotAdmin: false },
        { action: 'set', attributes: { 力量: 50 } },
      ),
    ).rejects.toThrow(/D1_ERROR/)

    // 直接通过 services.dice 调用
    const svc = plugin.services!.dice!(h.ctx) as DiceService
    const direct = svc.roll({ expression: '2d6+3' })
    expect(direct.ok).toBe(true)
  })
})
