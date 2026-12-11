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
  rollSummaryInsanity,
  rollTempInsanity,
} from './coc.js'
import {
  DiceError,
  evaluateRollInput,
  rollBonusPenalty,
  type DiceLimits,
  type RandomIntFn,
} from './dice.js'
import { parseAndEvalStOperations } from './store.js'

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

  it('支持四则运算、一元正负、括号优先级与整除截断', () => {
    const r1 = evaluateRollInput('(2d6+4)*2 暴击', DEFAULT_LIMITS, seqRng([3, 5]))
    expect(r1.total).toBe(24)
    expect(r1.reason).toBe('暴击')

    const r2 = evaluateRollInput('-1d6 + 10 / 3', DEFAULT_LIMITS, seqRng([4]))
    expect(r2.total).toBe(-4 + 3)

    const r3 = evaluateRollInput('3d6+2 伤害', DEFAULT_LIMITS, seqRng([2, 4, 6]))
    expect(r3.total).toBe(14)
    expect(r3.reason).toBe('伤害')
  })

  it('支持 kh / k / kl / dh / dl 留弃骰修饰符', () => {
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
  })

  it('支持 COC7 奖励骰与惩罚骰，正确处理 00 = 100 边界', () => {
    // 主十位 0 + 个位 0 => 100，奖励十位 3 => 30，取小为 30
    const b00 = rollBonusPenalty('b', 1, seqRng([0, 0, 3]))
    expect(b00.baseValue).toBe(100)
    expect(b00.candidates).toEqual([100, 30])
    expect(b00.result).toBe(30)

    // 主十位 0 + 个位 0 => 100，惩罚十位 3 => 30，取大为 100
    const p00 = rollBonusPenalty('p', 1, seqRng([0, 0, 3]))
    expect(p00.candidates).toEqual([100, 30])
    expect(p00.result).toBe(100)

    // 主十位 4 + 个位 0 => 40，惩罚十位 [0, 8] => [100, 80]，取大为 100
    const p2 = rollBonusPenalty('p', 2, seqRng([4, 0, 0, 8]))
    expect(p2.candidates).toEqual([40, 100, 80])
    expect(p2.result).toBe(100)

    // 在表达式中直接调用 b2
    const exprRes = evaluateRollInput('b2 侦查', DEFAULT_LIMITS, seqRng([7, 5, 2, 0]))
    expect(exprRes.total).toBe(5)
    expect(exprRes.reason).toBe('侦查')
  })

  it('支持多轮前缀 N# 与大骰池紧凑摘要', () => {
    const multi = evaluateRollInput('3#1d100', DEFAULT_LIMITS, seqRng([12, 45, 99]))
    expect(multi.totals).toEqual([12, 45, 99])
    expect(multi.rounds).toHaveLength(3)

    const bigPool = evaluateRollInput('25d6', DEFAULT_LIMITS, seqRng(Array(25).fill(3)))
    expect(bigPool.total).toBe(75)
    expect(bigPool.rounds[0]!.detail).toContain('共25枚')
  })

  it('严格拦截越界、语法错误、除零与深层嵌套炸弹', () => {
    expect(() => evaluateRollInput('101d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('60d6+50d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d10001', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('21#1d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('0#1d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('0d6', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d0', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('b4', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('4d6dl4', DEFAULT_LIMITS)).toThrow(DiceError)
    expect(() => evaluateRollInput('1d6 / 0', DEFAULT_LIMITS, seqRng([4]))).toThrow(/除数不能为 0/)
    expect(() => evaluateRollInput('(1d6+2', DEFAULT_LIMITS)).toThrow(/括号未闭合/)
    expect(() => evaluateRollInput('1d6+2)', DEFAULT_LIMITS)).toThrow(/多余的右括号/)

    const deep = '('.repeat(20) + '1d6' + ')'.repeat(20)
    expect(() => evaluateRollInput(deep, DEFAULT_LIMITS)).toThrow(/嵌套深度/)

    const tooLong = '1+'.repeat(65) + '1'
    expect(() => evaluateRollInput(tooLong, DEFAULT_LIMITS)).toThrow(/长度超过上限|过于复杂/)
  })
})

describe('COC7 规则、理智、成长与人物生成', () => {
  it('6 种 COC7 房规精确判定大成功、极难、困难、普通、失败、大失败', () => {
    // 规则 0：目标 <50 时 96-100 大失败，>=50 时仅 100 大失败
    expect(judgeCoc7(1, 40, 0).level).toBe('大成功')
    expect(judgeCoc7(8, 40, 0).level).toBe('极难成功')
    expect(judgeCoc7(20, 40, 0).level).toBe('困难成功')
    expect(judgeCoc7(40, 40, 0).level).toBe('普通成功')
    expect(judgeCoc7(41, 40, 0).level).toBe('失败')
    expect(judgeCoc7(96, 40, 0).level).toBe('大失败')
    expect(judgeCoc7(96, 60, 0).level).toBe('失败')
    expect(judgeCoc7(100, 60, 0).level).toBe('大失败')

    // 规则 1：1 大成功 / 96-100 大失败
    expect(judgeCoc7(2, 60, 1).level).toBe('极难成功')
    expect(judgeCoc7(96, 60, 1).level).toBe('大失败')

    // 规则 2：1-5 且 <= 目标值大成功
    expect(judgeCoc7(5, 50, 2).level).toBe('大成功')
    expect(judgeCoc7(5, 3, 2).level).toBe('失败')

    // 规则 3：1-5 直接大成功
    expect(judgeCoc7(5, 3, 3).level).toBe('大成功')

    // 规则 4：1-5 且 <= 目标值/10 大成功
    expect(judgeCoc7(4, 40, 4).level).toBe('大成功')
    expect(judgeCoc7(5, 40, 4).level).toBe('极难成功')

    // 规则 5：1-2 大成功
    expect(judgeCoc7(2, 50, 5).level).toBe('大成功')
    expect(judgeCoc7(3, 50, 5).level).toBe('极难成功')
  })

  it('属性别名规范化与 .ra 查询解析正确', () => {
    expect(normalizeAttrName('STR')).toBe('力量')
    expect(normalizeAttrName('灵感')).toBe('智力')
    expect(normalizeAttrName('hp')).toBe('生命')
    expect(normalizeAttrName('SAN')).toBe('理智')
    expect(normalizeAttrName('信用评级')).toBe('信用')
    expect(normalizeAttrName('cm')).toBe('克苏鲁神话')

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

  it('.sc 理智检定正确扣减、钳制并标记临时/不定性疯狂', () => {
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

    // 固定每个 d6 掷 4：3d6*5=60, (2d6+6)*5=70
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

  it('.st 属性解析支持紧贴中文、冒号/等号、增减与骰子表达式', () => {
    const ops1 = parseAndEvalStOperations('力量60敏捷50体质55', DEFAULT_LIMITS)
    expect(ops1).toEqual([
      { kind: 'set', rawName: '力量', key: '力量', value: 60 },
      { kind: 'set', rawName: '敏捷', key: '敏捷', value: 50 },
      { kind: 'set', rawName: '体质', key: '体质', value: 55 },
    ])

    const ops2 = parseAndEvalStOperations('STR:60 san=65 hp-3 理智+1d3', DEFAULT_LIMITS, seqRng([2]))
    expect(ops2[0]).toMatchObject({ kind: 'set', key: '力量', value: 60 })
    expect(ops2[1]).toMatchObject({ kind: 'set', key: '理智', value: 65 })
    expect(ops2[2]).toMatchObject({ kind: 'delta', key: '生命', delta: -3 })
    expect(ops2[3]).toMatchObject({ kind: 'delta', key: '理智', delta: 2 })
  })
})
