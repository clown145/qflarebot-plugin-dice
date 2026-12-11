import { describe, expect, it } from 'vitest'
import {
  executeCocCheck,
  executeSanCheck,
  executeSkillGrowth,
  generateCocInvestigator,
  generateDndStats,
  judgeCoc7,
  normalizeAttrName,
  parseCheckQuery,
  parseSanCheckArgs,
  parseSkillAndValue,
  rollSummaryInsanity,
  rollTempInsanity,
} from './coc.js'
import {
  cryptoRandomInt,
  DiceError,
  evaluateRollInput,
  rollBonusPenalty,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import { normalizeRdArgText } from './handlers.js'
import { MAX_INIT_ENTRIES, removeInitEntry, sortAndUpsertInit } from './init.js'
import { evaluateSheetMutations, parseStOperations, validateAttrKey } from './sheet.js'
import { emptyInitState } from './store.js'

const DEFAULT_LIMITS: DiceLimits = {
  defaultSides: 100,
  maxDiceCount: 100,
  maxDiceSides: 10000,
  maxRounds: 20,
}

function seqRng(values: number[]): RandomIntFn {
  let i = 0
  return (min: number, max: number) => {
    if (i >= values.length) throw new Error(`测试随机数序列耗尽（请求 [${min}, ${max}]）`)
    const val = values[i++]!
    if (val < min || val > max) throw new Error(`测试随机数 ${val} 超出范围 [${min}, ${max}]`)
    return val
  }
}

describe('安全骰子表达式引擎', () => {
  it('支持标准骰、默认骰、百分骰、命运骰与原因提取', () => {
    const r1 = evaluateRollInput('1d100 侦查', DEFAULT_LIMITS, seqRng([42]))
    expect(r1).toMatchObject({ total: 42, reason: '侦查', normalizedExpr: '1d100' })

    const r2 = evaluateRollInput('d', { ...DEFAULT_LIMITS, defaultSides: 20 }, seqRng([17]))
    expect(r2).toMatchObject({ total: 17, normalizedExpr: '1d20' })

    const r3 = evaluateRollInput('d% 百分检定', DEFAULT_LIMITS, seqRng([88]))
    expect(r3).toMatchObject({ total: 88, normalizedExpr: '1d100', reason: '百分检定' })

    const r4 = evaluateRollInput('4dF 命运', DEFAULT_LIMITS, seqRng([1, -1, 0, 1]))
    expect(r4.total).toBe(1)
    expect(r4.rounds[0]!.detail).toBe('[+, -, 0, +]')
    expect(r4.reason).toBe('命运')

    expect(evaluateRollInput('侦查线索', DEFAULT_LIMITS, seqRng([33]))).toMatchObject({ total: 33, reason: '侦查线索' })
    expect(evaluateRollInput('dragon', DEFAULT_LIMITS, seqRng([55]))).toMatchObject({ total: 55, reason: 'dragon' })
    expect(evaluateRollInput('boss', DEFAULT_LIMITS, seqRng([66]))).toMatchObject({ total: 66, reason: 'boss' })
  })

  it('支持四则运算、一元正负、括号优先级、整除截断与 -0 归一化', () => {
    expect(evaluateRollInput('(2d6+4)*2 暴击', DEFAULT_LIMITS, seqRng([3, 5]))).toMatchObject({ total: 24, reason: '暴击' })
    expect(evaluateRollInput('-1d6 + 10 / 3', DEFAULT_LIMITS, seqRng([4])).total).toBe(-1)
    expect(evaluateRollInput('3d6+2 伤害', DEFAULT_LIMITS, seqRng([2, 4, 6]))).toMatchObject({ total: 14, reason: '伤害' })

    for (const expr of ['-0', '-1/2', '0*-1', '0/-2']) {
      expect(Object.is(evaluateRollInput(expr, DEFAULT_LIMITS).total, 0)).toBe(true)
    }
  })

  it('支持 kh / k / kl / dh / dl 留弃骰修饰符（含命运骰 4dFkh3 / dFkh1 / 4dFdl1）', () => {
    const kh = evaluateRollInput('4d6kh3', DEFAULT_LIMITS, seqRng([2, 6, 4, 5]))
    expect(kh.total).toBe(15)
    expect(kh.rounds[0]!.detail).toContain('舍:2')

    expect(evaluateRollInput('2d20k1', DEFAULT_LIMITS, seqRng([5, 19])).total).toBe(19)
    expect(evaluateRollInput('2d20kl1', DEFAULT_LIMITS, seqRng([18, 4])).total).toBe(4)
    expect(evaluateRollInput('4d6dh1', DEFAULT_LIMITS, seqRng([1, 6, 3, 4])).total).toBe(8)
    expect(evaluateRollInput('4d6dl1', DEFAULT_LIMITS, seqRng([2, 6, 3, 4])).total).toBe(13)

    expect(evaluateRollInput('4dFkh3', DEFAULT_LIMITS, seqRng([-1, 1, 0, 1]))).toMatchObject({ normalizedExpr: '4dFkh3', total: 2 })
    expect(evaluateRollInput('dFkh1', DEFAULT_LIMITS, seqRng([1]))).toMatchObject({ normalizedExpr: '1dFkh1', total: 1 })
    expect(evaluateRollInput('4dFdl1', DEFAULT_LIMITS, seqRng([-1, -1, 0, 1])).total).toBe(0)
    expect(evaluateRollInput('dfoo', DEFAULT_LIMITS, seqRng([77]))).toMatchObject({ reason: 'dfoo', total: 77 })
  })

  it('支持 COC7 奖励骰与惩罚骰，正确处理 00 = 100 边界', () => {
    expect(rollBonusPenalty('b', 1, seqRng([0, 0, 3]))).toMatchObject({ baseValue: 100, candidates: [100, 30], result: 30 })
    expect(rollBonusPenalty('p', 1, seqRng([0, 0, 3]))).toMatchObject({ candidates: [100, 30], result: 100 })
    expect(rollBonusPenalty('p', 2, seqRng([4, 0, 0, 8]))).toMatchObject({ candidates: [40, 100, 80], result: 100 })
    expect(evaluateRollInput('b2 侦查', DEFAULT_LIMITS, seqRng([7, 5, 2, 0]))).toMatchObject({ total: 5, reason: '侦查' })
  })

  it('支持多轮前缀 N#、大骰池紧凑摘要，并强制跨多轮全局总骰数预算', () => {
    const multi = evaluateRollInput('3#1d100', DEFAULT_LIMITS, seqRng([12, 45, 99]))
    expect(multi.totals).toEqual([12, 45, 99])

    const bigPool = evaluateRollInput('25d6', DEFAULT_LIMITS, seqRng(Array(25).fill(3)))
    expect(bigPool.total).toBe(75)
    expect(bigPool.rounds[0]!.detail).toContain('共25枚')

    let rngCalled = 0
    const countingRng: RandomIntFn = (min) => ((rngCalled += 1), min)
    expect(() =>
      evaluateRollInput('50#500d10000', { ...DEFAULT_LIMITS, maxDiceCount: 500, maxRounds: 50 }, countingRng),
    ).toThrow(/多轮总骰子数量/)
    expect(() => evaluateRollInput('20#10d6', DEFAULT_LIMITS, countingRng)).toThrow(/多轮总骰子数量/)
    expect(rngCalled).toBe(0)
  })

  it('统一标准化 rd 参数（含 3#1d6、%、F、Fkh1、20+3、保留原因全角括号）', () => {
    expect(normalizeRdArgText('100')).toBe('1d100')
    expect(normalizeRdArgText('20+3')).toBe('1d20+3')
    expect(normalizeRdArgText('%')).toBe('1d%')
    expect(normalizeRdArgText('％')).toBe('1d％')
    expect(normalizeRdArgText('F')).toBe('1dF')
    expect(normalizeRdArgText('Fkh1')).toBe('1dFkh1')
    expect(normalizeRdArgText('3#1d6')).toBe('3#1d6')
    expect(normalizeRdArgText('3＃1d6')).toBe('3＃1d6')
    expect(normalizeRdArgText('3 # 1d6')).toBe('3 # 1d6')
    expect(normalizeRdArgText('100 伤害（暴击）')).toBe('1d100 伤害（暴击）')
  })

  it('严格拦截越界、语法错误、尾随非法字符/数字、除零、1d6dh1 提示、随机范围超限与深层嵌套炸弹', () => {
    for (const bad of [
      '101d6', '60d6+50d6', '1d10001', '21#1d6', '0#1d6', '0d6', '1d0', 'b4', '4d6dl4',
      '4d6kh3foo', '4d6kh12foo', '4dFkh3foo', '1d%5', '4dF5', '(1d6+2)3',
    ]) {
      expect(() => evaluateRollInput(bad, DEFAULT_LIMITS), `期望报错：${bad}`).toThrow(DiceError)
    }
    expect(() => evaluateRollInput('1d6dh1', DEFAULT_LIMITS)).toThrow(/舍弃数量必须小于骰子个数/)
    expect(() => evaluateRollInput('1d6 / 0', DEFAULT_LIMITS, seqRng([4]))).toThrow(/除数不能为 0/)
    expect(() => evaluateRollInput('(1d6+2', DEFAULT_LIMITS)).toThrow(/括号未闭合/)
    expect(() => evaluateRollInput('1d6+2)', DEFAULT_LIMITS)).toThrow(/多余的右括号/)
    expect(() => cryptoRandomInt(0, 0x1_0000_0000)).toThrow(/32 位安全上限/)
    expect(() => evaluateRollInput('('.repeat(20) + '1d6' + ')'.repeat(20), DEFAULT_LIMITS)).toThrow(/嵌套深度/)
    expect(() => evaluateRollInput('1+'.repeat(65) + '1', DEFAULT_LIMITS)).toThrow(/长度超过上限|过于复杂/)
  })
})

describe('COC7 规则、理智、成长、角色卡与先攻纯逻辑', () => {
  it('6 种 COC7 房规精确判定全部 6 档成功等级', () => {
    expect(judgeCoc7(1, 40, 0).level).toBe('大成功')
    expect(judgeCoc7(8, 40, 0).level).toBe('极难成功')
    expect(judgeCoc7(20, 40, 0).level).toBe('困难成功')
    expect(judgeCoc7(40, 40, 0).level).toBe('普通成功')
    expect(judgeCoc7(41, 40, 0).level).toBe('失败')
    expect(judgeCoc7(96, 40, 0).level).toBe('大失败')
    expect(judgeCoc7(96, 60, 0).level).toBe('失败')
    expect(judgeCoc7(100, 60, 0).level).toBe('大失败')

    expect(judgeCoc7(2, 60, 1).level).toBe('极难成功')
    expect(judgeCoc7(96, 60, 1).level).toBe('大失败')
    expect(judgeCoc7(5, 50, 2).level).toBe('大成功')
    expect(judgeCoc7(5, 3, 2).level).toBe('失败')
    expect(judgeCoc7(5, 3, 3).level).toBe('大成功')
    expect(judgeCoc7(4, 40, 4).level).toBe('大成功')
    expect(judgeCoc7(5, 40, 4).level).toBe('极难成功')
    expect(judgeCoc7(2, 50, 5).level).toBe('大成功')
    expect(judgeCoc7(3, 50, 5).level).toBe('极难成功')
  })

  it('属性别名规范化与 .ra 查询解析正确（含 b60 / 力量60+10 / spot hidden / 孤立 b / 恶意空白）', () => {
    expect(normalizeAttrName('STR')).toBe('力量')
    expect(normalizeAttrName('灵感')).toBe('智力')
    expect(normalizeAttrName('hp')).toBe('生命')
    expect(normalizeAttrName('SAN')).toBe('理智')
    expect(normalizeAttrName('信用评级')).toBe('信用')
    expect(normalizeAttrName('cm')).toBe('克苏鲁神话')
    expect(normalizeAttrName('spot hidden')).toBe('侦查')

    expect(parseCheckQuery('b60')).toEqual({ bonusPenalty: { mode: 'b', count: 1 }, modifier: 0, explicitTarget: 60 })
    expect(parseCheckQuery('b60 + 10')).toEqual({ bonusPenalty: { mode: 'b', count: 1 }, modifier: 10, explicitTarget: 60 })
    expect(parseCheckQuery('p50 - 10')).toEqual({ bonusPenalty: { mode: 'p', count: 1 }, modifier: -10, explicitTarget: 50 })
    expect(parseCheckQuery('p50')).toEqual({ bonusPenalty: { mode: 'p', count: 1 }, modifier: 0, explicitTarget: 50 })
    expect(parseCheckQuery('b2 60')).toEqual({ bonusPenalty: { mode: 'b', count: 2 }, modifier: 0, explicitTarget: 60 })
    expect(() => parseCheckQuery('b20 60')).toThrow(/必须在 1~3 之间/)
    expect(() => parseCheckQuery('b20 侦查')).toThrow(/必须在 1~3 之间/)
    expect(parseCheckQuery('p3 侦查')).toEqual({ bonusPenalty: { mode: 'p', count: 3 }, skillName: '侦查', modifier: 0 })
    expect(parseCheckQuery('b 侦查')).toEqual({ bonusPenalty: { mode: 'b', count: 1 }, skillName: '侦查', modifier: 0 })
    expect(parseCheckQuery('b 5')).toEqual({ bonusPenalty: { mode: 'b', count: 1 }, modifier: 0, explicitTarget: 5 })
    expect(parseCheckQuery('力量+10')).toEqual({ skillName: '力量', modifier: 10 })
    expect(parseCheckQuery('力量60+10')).toEqual({ skillName: '力量', modifier: 10, explicitTarget: 60 })
    expect(parseCheckQuery('侦查 60+10')).toEqual({ skillName: '侦查', modifier: 10, explicitTarget: 60 })
    expect(parseCheckQuery('侦查+10 60')).toEqual({ skillName: '侦查', modifier: 10, explicitTarget: 60 })
    expect(parseCheckQuery('spot hidden 60+10')).toEqual({ skillName: 'spot hidden', modifier: 10, explicitTarget: 60 })
    expect(parseCheckQuery('spot hidden')).toEqual({ skillName: 'spot hidden', modifier: 0 })
    expect(parseCheckQuery('70')).toEqual({ modifier: 0, explicitTarget: 70 })
    expect(parseCheckQuery('pow')).toEqual({ skillName: 'pow', modifier: 0 })

    expect(() => parseCheckQuery('9999')).toThrow(/0~1000/)
    expect(() => parseSanCheckArgs('1/1d6 9999')).toThrow(/0~1000/)
    for (const bare of ['b', 'b2', 'p', 'p3']) expect(() => parseCheckQuery(bare)).toThrow(/缺少技能名或目标值/)
    for (const badN of ['b5', 'b0']) expect(() => parseCheckQuery(badN)).toThrow(/必须在 1~3 之间/)

    // 真实解析函数直接面对长空白恶意输入（含 200 字符以内与超长输入）无回溯卡死
    expect(() => parseCheckQuery('a' + ' '.repeat(150) + '!')).toThrow(DiceError)
    expect(() => parseCheckQuery('a' + ' '.repeat(5000) + '!')).toThrow(/过长/)
    expect(parseSkillAndValue('a' + ' '.repeat(5000) + '!', '目标')).toBeNull()

    const chk = executeCocCheck({
      skillLabel: '侦查',
      canonicalSkill: '侦查',
      baseTarget: 60,
      modifier: 10,
      rule: 0,
      rng: seqRng([14]),
    })
    expect(chk.target).toBe(70)
    expect(chk.judgment.level).toBe('极难成功')
  })

  it('.sc 预先校验双分支语法，正确扣减、钳制负 SAN 并标记疯狂', () => {
    let rngCalled = 0
    expect(() =>
      executeSanCheck({
        currentSan: 80,
        successExpr: '1',
        failureExpr: 'invalid',
        limits: DEFAULT_LIMITS,
        rng: () => ((rngCalled += 1), 10),
      }),
    ).toThrow(DiceError)
    expect(rngCalled).toBe(0)

    const tempMad = executeSanCheck({
      currentSan: 50,
      successExpr: '1',
      failureExpr: '1d10',
      limits: DEFAULT_LIMITS,
      rng: seqRng([80, 6]),
    })
    expect(tempMad).toMatchObject({ success: false, loss: 6, newSan: 44, temporaryMadness: true, zeroSanMadness: false })

    const zeroSan = executeSanCheck({
      currentSan: 3,
      successExpr: '1',
      failureExpr: '1d6',
      limits: DEFAULT_LIMITS,
      rng: seqRng([50, 5]),
    })
    expect(zeroSan).toMatchObject({ newSan: 0, zeroSanMadness: true })

    const negSan = executeSanCheck({
      currentSan: -5,
      successExpr: '0',
      failureExpr: '1',
      limits: DEFAULT_LIMITS,
      rng: seqRng([1]),
    })
    expect(negSan).toMatchObject({ initialSan: 0, newSan: 0 })
  })

  it('.en 成长、.ti/.li 疯狂表与 .coc/.dnd 生成正确', () => {
    expect(executeSkillGrowth({ skillLabel: '侦查', currentVal: 50, rng: seqRng([65, 8]) })).toMatchObject({ succeeded: true, newVal: 58 })
    expect(executeSkillGrowth({ skillLabel: '侦查', currentVal: 99, rng: seqRng([96, 4]) })).toMatchObject({ succeeded: true, newVal: 103 })
    expect(executeSkillGrowth({ skillLabel: '侦查', currentVal: 50, rng: seqRng([30]) })).toMatchObject({ succeeded: false, newVal: 50 })

    expect(rollTempInsanity(seqRng([3, 7]))).toMatchObject({ index: 3, rounds: 7 })
    expect(rollSummaryInsanity(seqRng([1, 5]))).toMatchObject({ index: 1, hours: 5 })

    const inv = generateCocInvestigator(() => 4)
    expect(inv).toMatchObject({ str: 60, siz: 70, hp: 13, mp: 12, san: 60, db: '+1d4', build: 1, mov: 7 })
    expect(inv.totalWithoutLuck).toBe(60 * 5 + 70 * 3)
    expect(inv.totalWithLuck).toBe(inv.totalWithoutLuck + 60)

    const dnd = generateDndStats(
      seqRng([1, 6, 5, 4, 2, 2, 3, 6, 5, 5, 5, 5, 1, 1, 2, 3, 4, 4, 4, 2, 6, 6, 6, 1]),
    )
    expect(dnd).toEqual({ stats: [15, 11, 15, 6, 12, 18], total: 77 })
  })

  it('.st 属性解析与共享求值支持复合负号、紧贴中文、保留字拦截、历史别名键与全局预算文案', () => {
    expect(parseStOperations('力量60敏捷50体质55', DEFAULT_LIMITS)).toEqual([
      { kind: 'set', key: '力量', value: 60 },
      { kind: 'set', key: '敏捷', value: 50 },
      { kind: 'set', key: '体质', value: 55 },
    ])

    // 紧贴中文的复合负号增量不受尾随数字限制误伤
    const compactDelta = evaluateSheetMutations(
      { 生命: 12 },
      parseStOperations('hp-1d4-2敏捷50', DEFAULT_LIMITS),
      DEFAULT_LIMITS,
      seqRng([1]),
    )
    expect(compactDelta.attributes).toEqual({ 生命: 9, 敏捷: 50 })

    const compound = evaluateSheetMutations(
      {},
      parseStOperations('hp-2-3 san-1d4-2 mp-3+1 幸运+1-5', DEFAULT_LIMITS),
      DEFAULT_LIMITS,
      seqRng([1]),
    )
    expect(compound.applied[0]).toMatchObject({ kind: 'delta', key: '生命', delta: -5 })
    expect(compound.applied[1]).toMatchObject({ kind: 'delta', key: '理智', delta: -3 })
    expect(compound.applied[2]).toMatchObject({ kind: 'delta', key: '魔法', delta: -2 })
    expect(compound.applied[3]).toMatchObject({ kind: 'delta', key: '幸运', delta: -4 })

    // 历史英文键名在原地更新，不产生双键
    const legacy = evaluateSheetMutations(
      { san: 60 },
      parseStOperations('san-5', DEFAULT_LIMITS),
      DEFAULT_LIMITS,
    )
    expect(legacy.attributes).toEqual({ san: 55 })

    // 拒绝原型链保留字
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      expect(() => validateAttrKey(badKey)).toThrow(/保留字/)
    }

    expect(() =>
      evaluateSheetMutations({}, parseStOperations('a+60d6 b+50d6', DEFAULT_LIMITS), DEFAULT_LIMITS, () => 1),
    ).toThrow(/最多 100 枚/)
  })

  it('先攻移除当前最后一位时自动进入下一轮，并限制最多 50 个单位', () => {
    const state = {
      round: 1,
      turnIndex: 2,
      entries: [
        { name: '勇者', value: 18 },
        { name: '守卫', value: 15 },
        { name: '哥布林', value: 12 },
      ],
    }
    const { state: next, removed } = removeInitEntry(state, '哥布林')
    expect(removed).toBe(true)
    expect(next).toMatchObject({ round: 2, turnIndex: 0 })
    expect(next.entries.map((e) => e.name)).toEqual(['勇者', '守卫'])

    let full = emptyInitState()
    for (let i = 0; i < MAX_INIT_ENTRIES; i++) {
      full = sortAndUpsertInit(full, { name: `单位${i}`, value: i })
    }
    expect(() => sortAndUpsertInit(full, { name: '超限单位', value: 99 })).toThrow(/最多容纳 50/)
  })
})
