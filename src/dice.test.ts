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
import {
  MAX_INIT_ENTRIES,
  parseAndEvalStOperations,
  removeInitEntry,
  sortAndUpsertInit,
  emptyInitState,
} from './store.js'

const DEFAULT_LIMITS: DiceLimits = {
  defaultSides: 100,
  maxDiceCount: 100,
  maxDiceSides: 10000,
  maxRounds: 20,
}

function seqRng(values: number[]): RandomIntFn {
  let i = 0
  return (min: number, max: number) => {
    if (i >= values.length) {
      throw new Error(`测试随机数序列耗尽（请求 [${min}, ${max}]）`)
    }
    const val = values[i++]!
    if (val < min || val > max) {
      throw new Error(`测试随机数 ${val} 超出范围 [${min}, ${max}]`)
    }
    return val
  }
}

describe('安全骰子表达式引擎', () => {
  it('支持标准骰、默认骰、百分骰、命运骰与原因提取', () => {
    const r1 = evaluateRollInput('1d100 侦查', DEFAULT_LIMITS, seqRng([42]))
    expect(r1.total).toBe(42)
    expect(r1.reason).toBe('侦查')
    expect(r1.normalizedExpr).toBe('1d100')

    const r2 = evaluateRollInput('d', { ...DEFAULT_LIMITS, defaultSides: 20 }, seqRng([17]))
    expect(r2.total).toBe(17)
    expect(r2.normalizedExpr).toBe('1d20')

    const r3 = evaluateRollInput('d% 百分检定', DEFAULT_LIMITS, seqRng([88]))
    expect(r3.total).toBe(88)
    expect(r3.normalizedExpr).toBe('1d100')
    expect(r3.reason).toBe('百分检定')

    const r4 = evaluateRollInput('4dF 命运', DEFAULT_LIMITS, seqRng([1, -1, 0, 1]))
    expect(r4.total).toBe(1)
    expect(r4.rounds[0]!.detail).toBe('[+, -, 0, +]')
    expect(r4.reason).toBe('命运')

    const r5 = evaluateRollInput('侦查线索', DEFAULT_LIMITS, seqRng([33]))
    expect(r5.total).toBe(33)
    expect(r5.reason).toBe('侦查线索')

    const r6 = evaluateRollInput('dragon', DEFAULT_LIMITS, seqRng([55]))
    expect(r6.total).toBe(55)
    expect(r6.reason).toBe('dragon')

    const r7 = evaluateRollInput('boss', DEFAULT_LIMITS, seqRng([66]))
    expect(r7.total).toBe(66)
    expect(r7.reason).toBe('boss')
  })

  it('支持四则运算、一元正负、括号优先级、整除截断与 -0 归一化', () => {
    const r1 = evaluateRollInput('(2d6+4)*2 暴击', DEFAULT_LIMITS, seqRng([3, 5]))
    expect(r1.total).toBe(24)
    expect(r1.reason).toBe('暴击')

    const r2 = evaluateRollInput('-1d6 + 10 / 3', DEFAULT_LIMITS, seqRng([4]))
    expect(r2.total).toBe(-4 + 3)

    const r3 = evaluateRollInput('3d6+2 伤害', DEFAULT_LIMITS, seqRng([2, 4, 6]))
    expect(r3.total).toBe(14)
    expect(r3.reason).toBe('伤害')

    // -0 归一化：-0、-1/2、0*-1、0/-2 均必须返回正 0
    for (const expr of ['-0', '-1/2', '0*-1', '0/-2']) {
      const res = evaluateRollInput(expr, DEFAULT_LIMITS)
      expect(Object.is(res.total, 0)).toBe(true)
    }
  })

  it('支持 kh / k / kl / dh / dl 留弃骰修饰符（含命运骰 4dFkh3 / dFkh1 / 4dFdl1）', () => {
    const kh = evaluateRollInput('4d6kh3', DEFAULT_LIMITS, seqRng([2, 6, 4, 5]))
    expect(kh.total).toBe(15)
    expect(kh.rounds[0]!.detail).toContain('舍:2')

    const kShort = evaluateRollInput('2d20k1', DEFAULT_LIMITS, seqRng([5, 19]))
    expect(kShort.total).toBe(19)

    const kl = evaluateRollInput('2d20kl1', DEFAULT_LIMITS, seqRng([18, 4]))
    expect(kl.total).toBe(4)

    const dh = evaluateRollInput('4d6dh1', DEFAULT_LIMITS, seqRng([1, 6, 3, 4]))
    expect(dh.total).toBe(8)

    const dl = evaluateRollInput('4d6dl1', DEFAULT_LIMITS, seqRng([2, 6, 3, 4]))
    expect(dl.total).toBe(13)

    const fKh = evaluateRollInput('4dFkh3', DEFAULT_LIMITS, seqRng([-1, 1, 0, 1]))
    expect(fKh.normalizedExpr).toBe('4dFkh3')
    expect(fKh.total).toBe(2)

    const fSingle = evaluateRollInput('dFkh1', DEFAULT_LIMITS, seqRng([1]))
    expect(fSingle.normalizedExpr).toBe('1dFkh1')
    expect(fSingle.total).toBe(1)

    const fDl = evaluateRollInput('4dFdl1', DEFAULT_LIMITS, seqRng([-1, -1, 0, 1]))
    expect(fDl.total).toBe(0)

    // dfoo 不应被误判为命运骰表达式，而是纯原因
    const dfoo = evaluateRollInput('dfoo', DEFAULT_LIMITS, seqRng([77]))
    expect(dfoo.reason).toBe('dfoo')
    expect(dfoo.total).toBe(77)
  })

  it('支持 COC7 奖励骰与惩罚骰，正确处理 00 = 100 边界', () => {
    const b00 = rollBonusPenalty('b', 1, seqRng([0, 0, 3]))
    expect(b00.baseValue).toBe(100)
    expect(b00.candidates).toEqual([100, 30])
    expect(b00.result).toBe(30)

    const p00 = rollBonusPenalty('p', 1, seqRng([0, 0, 3]))
    expect(p00.candidates).toEqual([100, 30])
    expect(p00.result).toBe(100)

    const p2 = rollBonusPenalty('p', 2, seqRng([4, 0, 0, 8]))
    expect(p2.candidates).toEqual([40, 100, 80])
    expect(p2.result).toBe(100)

    const exprRes = evaluateRollInput('b2 侦查', DEFAULT_LIMITS, seqRng([7, 5, 2, 0]))
    expect(exprRes.total).toBe(5)
    expect(exprRes.reason).toBe('侦查')
  })

  it('支持多轮前缀 N#、大骰池紧凑摘要，并强制跨多轮全局总骰数预算', () => {
    const multi = evaluateRollInput('3#1d100', DEFAULT_LIMITS, seqRng([12, 45, 99]))
    expect(multi.totals).toEqual([12, 45, 99])
    expect(multi.rounds).toHaveLength(3)

    const bigPool = evaluateRollInput('25d6', DEFAULT_LIMITS, seqRng(Array(25).fill(3)))
    expect(bigPool.total).toBe(75)
    expect(bigPool.rounds[0]!.detail).toContain('共25枚')

    // 跨多轮全局骰数超限在掷骰前直接拦截，不消耗任何一次 RNG
    let rngCalled = 0
    const countingRng: RandomIntFn = (min) => {
      rngCalled += 1
      return min
    }
    expect(() =>
      evaluateRollInput('50#500d10000', { ...DEFAULT_LIMITS, maxDiceCount: 500, maxRounds: 50 }, countingRng),
    ).toThrow(/多轮总骰子数量/)
    expect(() => evaluateRollInput('20#10d6', DEFAULT_LIMITS, countingRng)).toThrow(/多轮总骰子数量/)
    expect(rngCalled).toBe(0)
  })

  it('严格拦截越界、语法错误、除零、1d6dh1 提示、随机范围超限与深层嵌套炸弹', () => {
    expect(() => evaluateRollInput('101d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('60d6+50d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d10001', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('21#1d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('0#1d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('0d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d0', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('b4', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('4d6dl4', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d6dh1', DEFAULT_LIMITS)).toThrow(/舍弃数量必须小于骰子个数/)
    expect(() => evaluateRollInput('1d6 / 0', DEFAULT_LIMITS, seqRng([4]))).toThrow(/除数不能为 0/)
    expect(() => evaluateRollInput('(1d6+2', DEFAULT_LIMITS)).toThrow(/括号未闭合/)
    expect(() => evaluateRollInput('1d6+2)', DEFAULT_LIMITS)).toThrow(/多余的右括号/)
    expect(() => cryptoRandomInt(0, 0x1_0000_0000)).toThrow(/32 位安全上限/)

    const deep = '('.repeat(20) + '1d6' + ')'.repeat(20)
    expect(() => evaluateRollInput(deep, DEFAULT_LIMITS)).toThrow(/嵌套深度/)

    const tooLong = '1+'.repeat(65) + '1'
    expect(() => evaluateRollInput(tooLong, DEFAULT_LIMITS)).toThrow(/长度超过上限|过于复杂/)
  })
})

describe('COC7 规则、理智、成长、先攻与人物生成', () => {
  it('6 种 COC7 房规精确判定大成功、极难、困难、普通、失败、大失败', () => {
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

  it('属性别名规范化与 .ra 查询解析正确（含 b60 / p50 / 技能 60+10 / spot hidden / 上限校验）', () => {
    expect(normalizeAttrName('STR')).toBe('力量')
    expect(normalizeAttrName('灵感')).toBe('智力')
    expect(normalizeAttrName('hp')).toBe('生命')
    expect(normalizeAttrName('SAN')).toBe('理智')
    expect(normalizeAttrName('信用评级')).toBe('信用')
    expect(normalizeAttrName('cm')).toBe('克苏鲁神话')
    expect(normalizeAttrName('spot hidden')).toBe('侦查')

    expect(parseCheckQuery('b60')).toEqual({
      bonusPenalty: { mode: 'b', count: 1 },
      modifier: 0,
      explicitTarget: 60,
    })
    expect(parseCheckQuery('p50')).toEqual({
      bonusPenalty: { mode: 'p', count: 1 },
      modifier: 0,
      explicitTarget: 50,
    })
    expect(parseCheckQuery('b2 60')).toEqual({
      bonusPenalty: { mode: 'b', count: 2 },
      modifier: 0,
      explicitTarget: 60,
    })
    expect(parseCheckQuery('p3 侦查')).toEqual({
      bonusPenalty: { mode: 'p', count: 3 },
      skillName: '侦查',
      modifier: 0,
    })
    expect(parseCheckQuery('b 侦查')).toEqual({
      bonusPenalty: { mode: 'b', count: 1 },
      skillName: '侦查',
      modifier: 0,
    })
    expect(parseCheckQuery('b2 侦查 60')).toEqual({
      bonusPenalty: { mode: 'b', count: 2 },
      skillName: '侦查',
      modifier: 0,
      explicitTarget: 60,
    })
    expect(parseCheckQuery('力量+10')).toEqual({
      skillName: '力量',
      modifier: 10,
    })
    expect(parseCheckQuery('侦查 60+10')).toEqual({
      skillName: '侦查',
      modifier: 10,
      explicitTarget: 60,
    })
    expect(parseCheckQuery('spot hidden 60+10')).toEqual({
      skillName: 'spot hidden',
      modifier: 10,
      explicitTarget: 60,
    })
    expect(parseCheckQuery('spot hidden')).toEqual({
      skillName: 'spot hidden',
      modifier: 0,
    })
    expect(parseCheckQuery('p2 图书馆 50')).toEqual({
      bonusPenalty: { mode: 'p', count: 2 },
      skillName: '图书馆',
      modifier: 0,
      explicitTarget: 50,
    })
    expect(parseCheckQuery('70')).toEqual({
      modifier: 0,
      explicitTarget: 70,
    })
    expect(parseCheckQuery('pow')).toEqual({
      skillName: 'pow',
      modifier: 0,
    })
    expect(() => parseCheckQuery('9999')).toThrow(/0~1000/)
    expect(() => parseSanCheckArgs('1/1d6 9999')).toThrow(/0~1000/)

    // 单独的 b / b2 / p / p3 与单数字 b5 / b0 不应落入「技能名 b」误解析
    expect(() => parseCheckQuery('b')).toThrow(/缺少技能名或目标值/)
    expect(() => parseCheckQuery('b2')).toThrow(/缺少技能名或目标值/)
    expect(() => parseCheckQuery('p')).toThrow(/缺少技能名或目标值/)
    expect(() => parseCheckQuery('p3')).toThrow(/缺少技能名或目标值/)
    expect(() => parseCheckQuery('b5')).toThrow(/必须在 1~3 之间/)
    expect(() => parseCheckQuery('b0')).toThrow(/必须在 1~3 之间/)
    expect(parseCheckQuery('b 5')).toEqual({
      bonusPenalty: { mode: 'b', count: 1 },
      modifier: 0,
      explicitTarget: 5,
    })

    // 非重叠词组正则与长度上限防 ReDoS：线性时间内完成（< 5 ms）
    const evilShort = 'a' + ' '.repeat(150) + '!'
    const evilLong = 'a' + ' '.repeat(5000) + '!'
    const t0 = performance.now()
    expect(() => parseCheckQuery(evilShort)).toThrow(DiceError)
    expect(() => parseCheckQuery(evilLong)).toThrow(/过长/)
    const nonOverlapRe = /^([\u4e00-\u9fa5a-zA-Z_]+(?:\s+[\u4e00-\u9fa5a-zA-Z_]+)*)\s+(\d+)(?:\s*([+＋\-－])\s*(\d+))?$/
    expect(nonOverlapRe.test(evilLong)).toBe(false)
    expect(performance.now() - t0).toBeLessThan(5)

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
    // 即使 1d100 将成功，失败分支非法也必须在掷骰前报错
    let rngCalled = 0
    expect(() =>
      executeSanCheck({
        currentSan: 80,
        successExpr: '1',
        failureExpr: 'invalid',
        limits: DEFAULT_LIMITS,
        rng: () => {
          rngCalled += 1
          return 10
        },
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
    expect(tempMad.success).toBe(false)
    expect(tempMad.loss).toBe(6)
    expect(tempMad.newSan).toBe(44)
    expect(tempMad.temporaryMadness).toBe(true)
    expect(tempMad.zeroSanMadness).toBe(false)

    const zeroSan = executeSanCheck({
      currentSan: 3,
      successExpr: '1',
      failureExpr: '1d6',
      limits: DEFAULT_LIMITS,
      rng: seqRng([50, 5]),
    })
    expect(zeroSan.newSan).toBe(0)
    expect(zeroSan.zeroSanMadness).toBe(true)

    // 负数 currentSan 自动钳制到 0
    const negSan = executeSanCheck({
      currentSan: -5,
      successExpr: '0',
      failureExpr: '1',
      limits: DEFAULT_LIMITS,
      rng: seqRng([1]),
    })
    expect(negSan.initialSan).toBe(0)
    expect(negSan.newSan).toBe(0)
  })

  it('.en 成长、.ti/.li 疯狂表与 .coc/.dnd 生成正确', () => {
    const growOk = executeSkillGrowth({ skillLabel: '侦查', currentVal: 50, rng: seqRng([65, 8]) })
    expect(growOk.succeeded).toBe(true)
    expect(growOk.newVal).toBe(58)

    const grow96 = executeSkillGrowth({ skillLabel: '侦查', currentVal: 99, rng: seqRng([96, 4]) })
    expect(grow96.succeeded).toBe(true)
    expect(grow96.newVal).toBe(103)

    const growFail = executeSkillGrowth({ skillLabel: '侦查', currentVal: 50, rng: seqRng([30]) })
    expect(growFail.succeeded).toBe(false)
    expect(growFail.newVal).toBe(50)

    const ti = rollTempInsanity(seqRng([3, 7]))
    expect(ti.index).toBe(3)
    expect(ti.rounds).toBe(7)
    expect(ti.symptom).toContain('暴力倾向')

    const li = rollSummaryInsanity(seqRng([1, 5]))
    expect(li.index).toBe(1)
    expect(li.hours).toBe(5)
    expect(li.symptom).toContain('失忆')

    const inv = generateCocInvestigator(() => 4)
    expect(inv.str).toBe(60)
    expect(inv.siz).toBe(70)
    expect(inv.hp).toBe(Math.floor((60 + 70) / 10))
    expect(inv.mp).toBe(Math.floor(60 / 5))
    expect(inv.san).toBe(60)
    expect(inv.db).toBe('+1d4')
    expect(inv.build).toBe(1)
    expect(inv.mov).toBe(7)
    expect(inv.totalWithoutLuck).toBe(60 * 5 + 70 * 3)
    expect(inv.totalWithLuck).toBe(inv.totalWithoutLuck + 60)

    const dnd = generateDndStats(seqRng([
      1, 6, 5, 4,
      2, 2, 3, 6,
      5, 5, 5, 5,
      1, 1, 2, 3,
      4, 4, 4, 2,
      6, 6, 6, 1,
    ]))
    expect(dnd.stats).toEqual([15, 11, 15, 6, 12, 18])
    expect(dnd.total).toBe(77)
  })

  it('.st 属性解析支持复合负号表达式、紧贴中文、冒号/等号与跨属性全局骰子预算', () => {
    const ops1 = parseAndEvalStOperations('力量60敏捷50体质55', DEFAULT_LIMITS)
    expect(ops1).toEqual([
      { kind: 'set', rawName: '力量', key: '力量', value: 60 },
      { kind: 'set', rawName: '敏捷', key: '敏捷', value: 50 },
      { kind: 'set', rawName: '体质', key: '体质', value: 55 },
    ])

    // 复合有符号表达式：-2-3=-5, -1d4-2 (1d4=1) => -3, -3+1=-2, +1-5=-4
    const opsCompound = parseAndEvalStOperations(
      'hp-2-3 san-1d4-2 mp-3+1 幸运+1-5',
      DEFAULT_LIMITS,
      seqRng([1]),
    )
    expect(opsCompound[0]).toMatchObject({ kind: 'delta', key: '生命', delta: -5 })
    expect(opsCompound[1]).toMatchObject({ kind: 'delta', key: '理智', delta: -3 })
    expect(opsCompound[2]).toMatchObject({ kind: 'delta', key: '魔法', delta: -2 })
    expect(opsCompound[3]).toMatchObject({ kind: 'delta', key: '幸运', delta: -4 })

    // 跨多属性共享全局骰数预算，报错应展示配置上限（最多 100 枚）而非剩余值
    expect(() => parseAndEvalStOperations('a+60d6 b+50d6', DEFAULT_LIMITS, () => 1)).toThrow(/最多 100 枚/)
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
    expect(next.round).toBe(2)
    expect(next.turnIndex).toBe(0)
    expect(next.entries.map((e) => e.name)).toEqual(['勇者', '守卫'])

    let full = emptyInitState()
    for (let i = 0; i < MAX_INIT_ENTRIES; i++) {
      full = sortAndUpsertInit(full, { name: `单位${i}`, value: i })
    }
    expect(() => sortAndUpsertInit(full, { name: '超限单位', value: 99 })).toThrow(/最多容纳 50/)
  })
})
