import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
import {
  createMockContext,
  createMockSession,
  runCommand,
  type MockContext,
  type MockSessionOptions,
} from '@qqbot/sdk/testing'
import plugin, { type Config, type DiceService } from '../src/index.js'
import { applySheetMutations, parseStOperations } from '../src/sheet.js'
import { createBindCode, getGroupSettings, getSheet, MAX_ATTRS_PER_CARD, MAX_CARDS_PER_USER, upsertSheet } from '../src/store.js'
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

function createBrokenDbCtx(errorMessage: string, options: { failReads?: boolean } = {}): MockContext<Config> {
  const fail = async () => {
    throw new Error(errorMessage)
  }
  return createMockContext(plugin, {
    db: {
      table: (n) => `p_dice_${n}`,
      async exec() {},
      run: fail,
      all: options.failReads ? fail : async () => [],
      first: options.failReads ? fail : async () => null,
    },
  })
}

async function dispatchRegexWithDownstream(
  ctx: MockContext<Config>,
  content: string,
  sessionOptions: MockSessionOptions = {},
) {
  const session = createMockSession({ content, ...sessionOptions })
  const normalized = normalizePlugin(plugin)
  let blocked = false
  for (const rule of normalized.regex) {
    const match = content.match(new RegExp(rule.pattern, rule.flags))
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
  if (schemaErr) return { status: 'failed', error: { code: 'SCHEMA_INVALID', message: schemaErr, retryable: false } }
  if (!tool.service || !tool.method) throw new Error(`期望 ${toolName} 绑定到 service`)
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
  return tool.mapOutput(await svc[tool.method]!(...args))
}

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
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

describe('角色卡、多卡切换与昵称（真实 SQLite D1）', () => {
  it('支持 .st 录入、复合有符号增减、查询、删除、清空与 .nn 昵称', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-1', userId: 'u-1', userName: '原名' }

    const nn1 = await runCommand(plugin, 'nn', '调查员阿莱克斯', { ctx: h.ctx, session: sessionOpt })
    expect(nn1.replies[0]).toContain('调查员阿莱克斯')

    const st1 = await runCommand(plugin, 'st', '力量60敏捷50体质55 侦查70 hp12 san65', { ctx: h.ctx, session: sessionOpt })
    expect(st1.replies[0]).toContain('力量=60')
    expect(st1.replies[0]).toContain('生命=12')
    expect(st1.replies[0]).toContain('理智=65')

    const stDelta = await runCommand(plugin, 'st', 'hp-3 san+1d3', { ctx: h.ctx, session: sessionOpt })
    expect(stDelta.replies[0]).toContain('生命：12-3→9')
    expect(stDelta.replies[0]).toContain('理智：65+1d3')

    expect((await runCommand(plugin, 'st', 'hp-2-3', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('生命：9-2-3(=-5)→4')
    expect((await runCommand(plugin, 'st', 'hp+1-5', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('生命：4+1-5(=-4)→0')
    expect((await runCommand(plugin, 'st', 'hp-3+1', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('生命：0-3+1(=-2)→-2')

    const showOne = await runCommand(plugin, 'st', 'show STR', { ctx: h.ctx, session: sessionOpt })
    expect(showOne.replies[0]).toContain('力量')
    expect(showOne.replies[0]).toContain('60')

    expect((await runCommand(plugin, 'st', 'del 敏捷', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('敏捷')
    expect((await runCommand(plugin, 'st', 'clr', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('已清空角色卡「默认」')
    expect((await runCommand(plugin, 'st', 'show', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('暂无属性')
    expect((await runCommand(plugin, 'nn', 'clr', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('原名')
  })

  it('支持 .pc 多卡切换与删除回退，并阻止 .st 在未落库「默认」卡上绕过 20 卡或 200 属性配额', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-pc', userId: 'u-pc', userName: '卡主' }

    await runCommand(plugin, 'st', '侦查70', { ctx: h.ctx, session: sessionOpt })
    await runCommand(plugin, 'pc', 'new 备用侦探', { ctx: h.ctx, session: sessionOpt })
    await runCommand(plugin, 'st', '侦查85', { ctx: h.ctx, session: sessionOpt })

    const pcList = await runCommand(plugin, 'pc', 'list', { ctx: h.ctx, session: sessionOpt })
    expect(pcList.replies[0]).toContain('▶ 备用侦探')
    expect(pcList.replies[0]).toContain('默认')

    const pcDel = await runCommand(plugin, 'pc', 'del 备用侦探', { ctx: h.ctx, session: sessionOpt })
    expect(pcDel.replies[0]).toContain('自动切回「默认」')
    expect((await runCommand(plugin, 'st', 'show 侦查', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('70')

    // 另一用户：先建满 20 张命名卡再切回未落库的「默认」卡，.st 与 .st clr 均不能写第 21 张卡
    const qOpt: MockSessionOptions = { scene: 'group', targetId: 'g-quota', userId: 'u-quota', userName: '满卡' }
    for (let i = 1; i <= MAX_CARDS_PER_USER; i++) {
      await runCommand(plugin, 'pc', `new 角色${i}`, { ctx: h.ctx, session: qOpt })
    }
    await runCommand(plugin, 'pc', 'tag 默认', { ctx: h.ctx, session: qOpt })
    expect((await runCommand(plugin, 'st', '力量60', { ctx: h.ctx, session: qOpt })).replies[0]).toContain(`最多创建 ${MAX_CARDS_PER_USER} 张角色卡`)
    expect((await runCommand(plugin, 'st', 'clr', { ctx: h.ctx, session: qOpt })).replies[0]).toContain('本就为空')

    // 历史英文键名（如 { san: 60 }）在 .st san-5 与 dice.sheet(adjust) 下原地更新，不产生双键且 200 属性满卡不误报超限
    const legacy200: Record<string, number> = { san: 60 }
    for (let i = 1; i < MAX_ATTRS_PER_CARD; i++) legacy200[`旧属性${i}`] = i
    await upsertSheet(h.ctx.db, 'group:g-legacy', 'u-legacy', '默认', legacy200)
    const legacySession: MockSessionOptions = { scene: 'group', targetId: 'g-legacy', userId: 'u-legacy', userName: '老卡' }
    const stLegacy = await runCommand(plugin, 'st', 'san-5', { ctx: h.ctx, session: legacySession })
    expect(stLegacy.replies[0]).toContain('san：60-5→55')
    const afterStLegacy = await getSheet(h.ctx.db, 'group:g-legacy', 'u-legacy', '默认')
    expect(afterStLegacy?.['san']).toBe(55)
    expect(Object.hasOwn(afterStLegacy ?? {}, '理智')).toBe(false)

    const toolLegacy = await invokeDeclaredTool(
      h.ctx,
      'sheet',
      { action: 'adjust', attributes: { san: -5 } },
      { userId: 'u-legacy', scene: 'group', targetId: 'g-legacy', memberRole: 'member', isBotAdmin: false },
    )
    expect(toolLegacy.status).toBe('success')
    const afterToolLegacy = await getSheet(h.ctx.db, 'group:g-legacy', 'u-legacy', '默认')
    expect(afterToolLegacy?.['san']).toBe(50)
    expect(Object.hasOwn(afterToolLegacy ?? {}, '理智')).toBe(false)

    // 原型链保留字在 .st 与 D1 反序列化层面均被阻断
    expect((await runCommand(plugin, 'st', '__proto__ 1', { ctx: h.ctx, session: legacySession })).replies[0]).toContain('保留字')
    expect((await runCommand(plugin, 'st', 'constructor 1', { ctx: h.ctx, session: legacySession })).replies[0]).toContain('保留字')
    await h.ctx.db.run(
      'INSERT INTO {sheets} (scope_id, user_id, card_name, attrs_json, updated_at) VALUES (?, ?, ?, ?, ?)',
      'group:g-proto',
      'u-proto',
      '默认',
      '{"__proto__":99,"constructor":88,"prototype":77,"力量":60}',
      Date.now(),
    )
    const sanitized = await getSheet(h.ctx.db, 'group:g-proto', 'u-proto', '默认')
    expect(sanitized).toEqual({ 力量: 60 })
    expect(Object.hasOwn(sanitized ?? {}, '__proto__')).toBe(false)
    expect(Object.hasOwn(sanitized ?? {}, 'constructor')).toBe(false)

    // 预检 200 属性上限：超限时在掷骰前直接拒绝，不触发 RNG
    const fullAttrs: Record<string, number> = {}
    for (let i = 0; i < MAX_ATTRS_PER_CARD; i++) fullAttrs[`属性${i}`] = i
    await upsertSheet(h.ctx.db, 'group:g-attr-limit', 'u-attr', '默认', fullAttrs)
    let rngCalled = 0
    await expect(
      applySheetMutations({
        db: h.ctx.db,
        config: DEFAULT_CONFIG,
        scopeId: 'group:g-attr-limit',
        userId: 'u-attr',
        cardName: '默认',
        mutations: parseStOperations('超限属性+10d6', { defaultSides: 100, maxDiceCount: 100, maxDiceSides: 10000, maxRounds: 20 }),
        rng: () => ((rngCalled += 1), 1),
      }),
    ).rejects.toThrow(/最多保存 200 项属性/)
    expect(rngCalled).toBe(0)
  })
})

describe('COC7 检定、理智、成长、生成器与会话局部更新', () => {
  it('支持 .ra/.rc（含 b60、力量60+10、spot hidden）、.setcoc、.coc/.dnd/.ti/.li', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-coc', userId: 'u-2', userName: '小张' }

    await runCommand(plugin, 'st', '力量60 侦查75 san60', { ctx: h.ctx, session: sessionOpt })

    expect((await runCommand(plugin, 'ra', '侦查', { ctx: h.ctx, session: sessionOpt })).replies[0]).toMatch(
      /侦查.*\/ 75 → 【(大成功|极难成功|困难成功|普通成功|失败|大失败)】/,
    )
    expect((await runCommand(plugin, 'ra', 'spot hidden', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('/ 75')
    expect((await runCommand(plugin, 'ra', 'b60', { ctx: h.ctx, session: sessionOpt })).replies[0]).toMatch(/B\[.*\/ 60/)
    expect((await runCommand(plugin, 'ra', '力量60+10', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('60+10=70')
    expect((await runCommand(plugin, 'rc', 'b 力量+10', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('60+10=70')
    expect((await runCommand(plugin, 'setcoc', '2', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('规则 2')

    const coc = await runCommand(plugin, 'coc', '2', { ctx: h.ctx, session: sessionOpt })
    expect(coc.replies[0]).toContain('#1')
    expect(coc.replies[0]).toContain('#2')
    expect(coc.replies[0]).toContain('HP:')

    const dnd = await runCommand(plugin, 'dnd', '2', { ctx: h.ctx, session: sessionOpt })
    expect(dnd.replies[0]).toContain('#1')
    expect(dnd.replies[0]).toContain('#2')

    expect((await runCommand(plugin, 'ti', '', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('轮')
    expect((await runCommand(plugin, 'li', '', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('小时')
  })

  it('.sc 双分支校验、更新旧 san 键不留双键，且显式 SAN/.en 不读 {sheets}', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const sessionOpt: MockSessionOptions = { scene: 'group', targetId: 'g-sc', userId: 'u-sc', userName: '老赵' }

    // 模拟历史角色卡直接存英文键 `san`，.sc 写回时应原地更新 `san` 而非生成双键 `{ san, 理智 }`
    await upsertSheet(h.ctx.db, 'group:g-sc', 'u-sc', '默认', { san: 60 })
    expect((await runCommand(plugin, 'sc', '1/invalid', { ctx: h.ctx, session: sessionOpt })).replies[0]).toContain('❌')

    const sc1 = await runCommand(plugin, 'sc', '5/5', { ctx: h.ctx, session: sessionOpt })
    expect(sc1.replies[0]).toContain('60 → 55')
    expect(sc1.replies[0]).toContain('临时疯狂')
    const afterSheet = await getSheet(h.ctx.db, 'group:g-sc', 'u-sc', '默认')
    expect(afterSheet).toEqual({ san: 55 })

    // 显式指定 SAN / 技能值时不应触发 {sheets} 查询
    const firstSpy = vi.spyOn(h.ctx.db, 'first')
    try {
      const scZero = await runCommand(plugin, 'sc', '5/5 3', { ctx: h.ctx, session: sessionOpt })
      const enExplicit = await runCommand(plugin, 'en', 'spot hidden 50', { ctx: h.ctx, session: sessionOpt })
      const sheetReads = firstSpy.mock.calls.filter(([sql]) => String(sql).includes('{sheets}'))
      expect(sheetReads).toHaveLength(0)
      expect(scZero.replies[0]).toContain('不定性疯狂')
      expect(enExplicit.replies[0]).toContain('成长检定')
    } finally {
      firstSpy.mockRestore()
    }

    await runCommand(plugin, 'st', '游泳0', { ctx: h.ctx, session: sessionOpt })
    const enGrow = await runCommand(plugin, 'en', '游泳', { ctx: h.ctx, session: sessionOpt })
    expect(enGrow.replies[0]).toContain('成长成功')
    expect(enGrow.replies[0]).toContain('已同步至角色卡')
  })

  it('/rd 统一参数、/dice default 与局部 patchGroupSettings 互不覆盖、D1 异常正常上抛', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const grp: MockSessionOptions = { scene: 'group', targetId: 'g-misc', userId: 'u-misc', userName: '小李' }

    expect((await runCommand(plugin, 'rd', '100', { ctx: h.ctx, session: grp })).replies[0]).toContain('1d100 =')
    expect((await runCommand(plugin, 'rd', '20+3', { ctx: h.ctx, session: grp })).replies[0]).toContain('1d20+3 =')
    expect((await runCommand(plugin, 'rd', '%', { ctx: h.ctx, session: grp })).replies[0]).toContain('1d100 =')
    expect((await runCommand(plugin, 'rd', 'F', { ctx: h.ctx, session: grp })).replies[0]).toContain('1dF =')
    expect((await runCommand(plugin, 'rd', '3 # 1d6', { ctx: h.ctx, session: grp })).replies[0]).toContain('3 轮掷骰（1d6）')
    expect((await runCommand(plugin, 'en', 'a' + ' '.repeat(5000) + '!', { ctx: h.ctx, session: grp })).replies[0]).toContain('过长')
    expect((await runCommand(plugin, 'dice', '', { ctx: h.ctx, session: grp })).replies[0]).toContain('TRPG 跑团骰娘')

    // 分别写入 coc_rule、default_dice、init_json，确认局部列更新互不覆盖
    await runCommand(plugin, 'setcoc', '3', { ctx: h.ctx, session: grp })
    await runCommand(plugin, 'dice', 'default 20', { ctx: h.ctx, session: grp })
    await runCommand(plugin, 'ri', '15 守卫', { ctx: h.ctx, session: grp })
    const saved = await getGroupSettings(h.ctx.db, 'group:g-misc')
    expect(saved.cocRule).toBe(3)
    expect(saved.defaultDice).toBe(20)
    expect(saved.init.entries.map((e) => e.name)).toEqual(['守卫'])

    expect((await runCommand(plugin, 'r', 'd', { ctx: h.ctx, session: grp })).replies[0]).toContain('1d20 =')
    await runCommand(plugin, 'dice', 'default clr', { ctx: h.ctx, session: grp })
    expect((await getGroupSettings(h.ctx.db, 'group:g-misc')).cocRule).toBe(3)

    // 非预期底层 D1 故障由统一错误守卫记录并上抛，不向用户暴露原始 SQLite 文案
    const brokenCtx = createBrokenDbCtx('SQLITE_BUSY: database is locked', { failReads: true })
    await expect(runCommand(plugin, 'r', '1d100', { ctx: brokenCtx, session: grp })).rejects.toThrow(/SQLITE_BUSY/)
  })
})

describe('先攻追踪与权限控制', () => {
  it('支持 .ri 无冗余常量、.init next 轮转、.init del 尾位回绕递增轮次与管理员清空权限', async () => {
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
    expect(list1.replies[0]).toContain('▶ 1. 勇者：18')
    expect(list1.replies[0]).not.toContain('(18 = 18)')

    await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })
    expect((await runCommand(plugin, 'init', 'next', { ctx: h.ctx, session: memberOpt })).replies[0]).toContain('轮到「哥布林」')

    const delLastActive = await runCommand(plugin, 'init', 'del 哥布林', { ctx: h.ctx, session: memberOpt })
    expect(delLastActive.replies[0]).toContain('第 2 轮')
    expect(delLastActive.replies[0]).toContain('▶ 1. 勇者：18')

    expect((await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: memberOpt })).replies[0]).toContain('权限不足')
    expect((await runCommand(plugin, 'init', 'clr', { ctx: h.ctx, session: adminOpt })).replies[0]).toContain('已清空')
  })
})

describe('暗骰 (.rh) 与反向安全绑定流程 (/dice bind)', () => {
  it('私聊签发绑定码、群聊原子核销防劫持/防重放、guild_dm 无需绑定、unbind 同步清理', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)
    const groupOwner: MockSessionOptions = { scene: 'group', targetId: 'g-secret', userId: 'grp-user-1', userName: '盗贼' }
    const groupAttacker: MockSessionOptions = { scene: 'group', targetId: 'g-secret', userId: 'grp-attacker', userName: '路人' }
    const c2cOwner: MockSessionOptions = { scene: 'c2c', targetId: 'c2c-user-1', userId: 'c2c-user-1', userName: '盗贼' }
    const guildDm: MockSessionOptions = { scene: 'guild_dm', targetId: 'gdm-1', userId: 'gdm-user-1', userName: '频道玩家' }

    expect((await runCommand(plugin, 'rh', '1d100 潜行', { ctx: h.ctx, session: c2cOwner })).replies[0]).toContain('[暗骰]')
    expect((await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: guildDm })).replies[0]).toContain('无需绑定')

    const grpNoCode = await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: groupOwner })
    expect(grpNoCode.replies[0]).toContain('私聊机器人发送 /dice bind')
    expect(grpNoCode.replies[0]).not.toMatch(/绑定码：[A-Z0-9]{6}/)

    expect((await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupOwner })).replies[0]).toContain('/dice bind')
    expect(h.ctx.api.calls).toHaveLength(0)

    const oldCode = /绑定码：([A-Z0-9]{6})/.exec(
      String((await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })).replies[0]),
    )![1]!
    const activeCode = /绑定码：([A-Z0-9]{6})/.exec(
      String((await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })).replies[0]),
    )![1]!

    // 旧码作废；碰撞重试不覆盖他人有效码
    expect((await runCommand(plugin, 'dice bind', oldCode, { ctx: h.ctx, session: groupOwner })).replies[0]).toContain('无效或已过期')
    let attempt = 0
    const firstFixed = await createBindCode(h.ctx.db, 'c2c-other-a', Date.now(), () => 0)
    const secondAvoided = await createBindCode(h.ctx.db, 'c2c-other-b', Date.now(), () => (attempt++ < 6 ? 0 : 1))
    expect(secondAvoided.code).not.toBe(firstFixed.code)

    // 原子核销 + 防重放劫持
    expect((await runCommand(plugin, 'dice bind', activeCode, { ctx: h.ctx, session: groupOwner })).replies[0]).toContain('绑定成功')
    expect((await runCommand(plugin, 'dice bind', activeCode, { ctx: h.ctx, session: groupAttacker })).replies[0]).toContain('无效或已过期')

    // 绑定后暗骰走私聊推送，群内不泄露点数
    const boundRh = await runCommand(plugin, 'rh', '1d100 偷窃', { ctx: h.ctx, session: groupOwner })
    expect(boundRh.replies[0]).toContain('进行了一次暗骰（偷窃）')
    expect(boundRh.replies[0]).not.toContain('1d100 =')
    expect(h.ctx.api.calls).toHaveLength(1)
    expect(h.ctx.api.calls[0]!.path).toBe('send:c2c:c2c-user-1')

    // 主动私聊推送失败时不泄露点数
    const sendSpy = vi.spyOn(h.ctx.api, 'sendMessage').mockResolvedValueOnce({ ok: false, status: 403, error: 'forbidden', raw: null })
    try {
      const failRh = await runCommand(plugin, 'rh', '1d100 密谋', { ctx: h.ctx, session: groupOwner })
      expect(failRh.replies[0]).toContain('私聊发送失败')
      expect(failRh.replies[0]).not.toContain('1d100 =')
    } finally {
      sendSpy.mockRestore()
    }

    // unbind 同时清理 dm_links 与待核销 bind_codes
    const pendingCode = /绑定码：([A-Z0-9]{6})/.exec(
      String((await runCommand(plugin, 'dice bind', '', { ctx: h.ctx, session: c2cOwner })).replies[0]),
    )![1]!
    expect((await runCommand(plugin, 'dice unbind', '', { ctx: h.ctx, session: c2cOwner })).replies[0]).toContain('已解除')
    expect((await runCommand(plugin, 'dice bind', pendingCode, { ctx: h.ctx, session: groupOwner })).replies[0]).toContain('无效或已过期')
    expect((await runCommand(plugin, 'rh', '1d100', { ctx: h.ctx, session: groupOwner })).replies[0]).toContain('/dice bind')
  })
})

describe('精准分指令点号正则与下游事件不误拦截', () => {
  it('命中全部合法紧凑/全角点号写法（含 .rd3#1d6），且放行易误伤日常聊天给下游插件', async () => {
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
      ['.rd3#1d6', /3 轮掷骰（1d6）/],
      ['.rd3＃1d6', /3 轮掷骰（1d6）/],
      ['.rd3 # 1d6', /3 轮掷骰（1d6）/],
      ['.rd3 ＃ 1d6', /3 轮掷骰（1d6）/],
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

    const nonMatchingChat = [
      '.nn-1', '.ti-84', '.li-ion', '.rc1', '.en-US', '.pc-1', '.coc-nvim', '.init-db',
      '.r1', '.rar', '.red', '...', '。然后', '.st-dev', '.sc-1', '.ri-test',
      '.rd-test', '.rdf-file', '.rdf-doc', '.rdf-data', '.rdf(foo)', '.env', '.str', '.real', '.readme', '.list', '.time',
    ]
    for (const ignored of nonMatchingChat) {
      const { session, reachedDownstream } = await dispatchRegexWithDownstream(h.ctx, ignored, sessionOpt)
      expect(reachedDownstream, `不应拦截普通消息：${ignored}`).toBe(true)
      expect(session.replies, `不应回复普通消息：${ignored}`).toHaveLength(0)
    }
  })
})

describe('Services 与 core.tools (Agent 集成与配额/错误处理)', () => {
  it('dice.roll 与 dice.check 工具通过输入校验并返回结构化结果', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)

    const rollRes = await invokeDeclaredTool(h.ctx, 'roll', { expression: '4d6kh3', reason: '属性掷骰' })
    expect(rollRes.status).toBe('success')
    expect(rollRes.output).toMatchObject({ expression: '4d6kh3', reason: '属性掷骰' })

    const badRoll = await invokeDeclaredTool(h.ctx, 'roll', { expression: '999d6' })
    expect(badRoll).toMatchObject({ status: 'failed', error: { code: 'DICE_LIMIT' } })

    await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', attributes: { 侦查: 75 } })
    const checkRes = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1 })
    expect(checkRes.status).toBe('success')
    expect(checkRes.output).toMatchObject({ target: 75, canonicalSkill: '侦查' })

    const conflictCheck = await invokeDeclaredTool(h.ctx, 'check', { skill: '侦查', bonus: 1, penalty: 1 })
    expect(conflictCheck.status).toBe('failed')

    const svc = plugin.services!.dice!(h.ctx) as DiceService
    expect(svc.roll({ expression: '2d6+3' }).ok).toBe(true)
  })

  it('dice.sheet 强制执行复合负号、全局骰数预算、安全整数、20 卡配额与写异常上抛', async () => {
    const h = await setupHarness()
    cleanups.push(h.close)

    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', attributes: { 侦查: 75, hp: 12, san: 65 } })).status).toBe('success')

    const adjRes = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'adjust', attributes: { hp: '-2-3', san: '+1-5' } })
    expect(adjRes.status).toBe('success')
    expect((adjRes.output as { attributes: Record<string, number> }).attributes).toMatchObject({ 生命: 7, 理智: 61 })

    const overBudget = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'adjust', attributes: { hp: '+60d6', san: '+50d6' } })
    expect(overBudget.status).toBe('failed')
    expect(overBudget.error?.code).toBe('DICE_LIMIT')
    expect(overBudget.error?.message).toContain('最多 100 枚')

    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', attributes: { 幸运: '99999999999999999999999999' } })).status).toBe('failed')
    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', cardName: '卡\n名', attributes: { 力量: 50 } })).status).toBe('failed')
    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', attributes: { '力量\n注入': 50 } })).status).toBe('failed')
    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', attributes: { constructor: 50 } })).status).toBe('failed')
    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'adjust', attributes: { prototype: -1 } })).status).toBe('failed')

    for (let i = 1; i < MAX_CARDS_PER_USER; i++) {
      expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', cardName: `卡${i}`, attributes: { 力量: 50 } })).status).toBe('success')
    }
    const overQuotaCard = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'set', cardName: '第21张卡', attributes: { 力量: 50 } })
    expect(overQuotaCard).toMatchObject({ status: 'failed', error: { code: 'DICE_LIMIT' } })

    const getRes = await invokeDeclaredTool(h.ctx, 'sheet', { action: 'get', keys: ['侦查', 'hp', '未录入技能'] })
    expect(getRes.output).toMatchObject({ attributes: { 侦查: 75, 生命: 7 }, missingKeys: ['未录入技能'] })
    expect((await invokeDeclaredTool(h.ctx, 'sheet', { action: 'list_cards' })).status).toBe('success')

    // 写工具遭遇非预期 D1 异常直接向上传播，供框架归类为 status: 'unknown'
    const brokenSvc = plugin.services!.dice!(createBrokenDbCtx('D1_ERROR: network timeout')) as DiceService
    await expect(
      brokenSvc.sheet(
        { userId: 'u-1', scene: 'group', targetId: 'g-1', memberRole: 'member', isBotAdmin: false },
        { action: 'set', attributes: { 力量: 50 } },
      ),
    ).rejects.toThrow(/D1_ERROR/)
  })
})
