import { clampInt, DiceError, FULLWIDTH_OPS, type Config } from './types.js'

export { DiceError }

export type RandomIntFn = (min: number, max: number) => number

export interface DiceLimits {
  defaultSides: number
  maxDiceCount: number
  maxDiceSides: number
  maxRounds: number
  /** 批量调用（如 .st / dice.sheet）中剩余可用的全局骰子预算；缺省等于 maxDiceCount */
  remainingDiceBudget?: number
}

type KeepDropMode = 'kh' | 'kl' | 'dh' | 'dl'

interface KeepDropModifier {
  mode: KeepDropMode
  count: number
}

type AstNode =
  | { kind: 'number'; value: number }
  | { kind: 'dice'; count: number; sides: number | 'F'; modifier?: KeepDropModifier }
  | { kind: 'bonus_penalty'; mode: 'b' | 'p'; count: number }
  | { kind: 'unary'; op: '+' | '-'; operand: AstNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: AstNode; right: AstNode }

interface SingleRollResult {
  total: number
  detail: string
  normalizedExpr: string
  diceRolled: number
}

interface RollEvaluation {
  normalizedExpr: string
  reason: string
  rounds: SingleRollResult[]
  totals: number[]
  total: number
}

interface BonusPenaltyRoll {
  baseValue: number
  candidates: number[]
  result: number
  detail: string
}

const MAX_EXPR_LENGTH = 120
const MAX_AST_DEPTH = 16
const MAX_AST_NODES = 64
const DETAIL_INLINE_LIMIT = 15
const MAX_UINT32_RANGE = 0x1_0000_0000

const normalizeZero = (n: number): number => (n === 0 ? 0 : n)
const mapOpChar = (ch: string): string => FULLWIDTH_OPS[ch] ?? ch
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9'
const isAsciiLetter = (ch: string | undefined): boolean =>
  ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))
const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch)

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

/** 使用 Web Crypto 拒绝采样生成 [min, max] 均匀随机整数，无取模偏差 */
export function cryptoRandomInt(min: number, max: number): number {
  const low = Math.trunc(min)
  const high = Math.trunc(max)
  if (high <= low) return normalizeZero(low)
  const range = high - low + 1
  if (!Number.isSafeInteger(range) || range > MAX_UINT32_RANGE) {
    throw new DiceError('LIMIT', '随机范围超过 32 位安全上限')
  }
  const limit = MAX_UINT32_RANGE - (MAX_UINT32_RANGE % range)
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    const val = buf[0]!
    if (val < limit) return normalizeZero(low + (val % range))
  }
}

function combineTensAndUnits(tens: number, units: number): number {
  return tens === 0 && units === 0 ? 100 : tens * 10 + units
}

/** 投掷 COC7 奖励骰（b1~b3）或惩罚骰（p1~p3） */
export function rollBonusPenalty(
  mode: 'b' | 'p',
  count: number,
  rng: RandomIntFn = cryptoRandomInt,
): BonusPenaltyRoll {
  if (!Number.isInteger(count) || count < 1 || count > 3) {
    throw new DiceError('LIMIT', '奖励/惩罚骰数量必须在 1~3 之间')
  }
  const baseTens = rng(0, 9)
  const units = rng(0, 9)
  const baseValue = combineTensAndUnits(baseTens, units)
  const extraTens: number[] = []
  const candidates: number[] = [baseValue]
  for (let i = 0; i < count; i++) {
    const t = rng(0, 9)
    extraTens.push(t)
    candidates.push(combineTensAndUnits(t, units))
  }
  const result = mode === 'b' ? Math.min(...candidates) : Math.max(...candidates)
  const fmtPair = (t: number) => (t === 0 && units === 0 ? '00(100)' : String(combineTensAndUnits(t, units)))
  const tag = mode === 'b' ? 'B' : 'P'
  const label = mode === 'b' ? '奖' : '罚'
  const detail = `${tag}${count > 1 ? count : ''}[主${fmtPair(baseTens)}, ${label}${extraTens.map(fmtPair).join(',')} => ${result}]`
  return { baseValue, candidates, result, detail }
}

/** 判断 dF / df 之后的字符是否合法（非字母，或合法留弃修饰符 kh/kl/dh/dl/k） */
function isValidFudgeTail(src: string, idxAfterF: number): boolean {
  return !isAsciiLetter(src[idxAfterF]) || /^(?:kh|kl|dh|dl|k)\d*(?![a-zA-Z0-9])/i.test(src.slice(idxAfterF))
}

/** 判断 d 之后的字符是否可构成合法骰子项（非字母，或合法命运骰 F） */
function isValidAfterD(src: string, idxAfterD: number): boolean {
  const raw = src[idxAfterD]
  const ch = raw === undefined ? undefined : mapOpChar(raw)
  return !isAsciiLetter(ch) || (ch!.toLowerCase() === 'f' && isValidFudgeTail(src, idxAfterD + 1))
}

/** 判断文本开头是否应作为骰子/算术表达式解析，而非纯掷骰原因 */
export function startsWithDiceExpression(text: string): boolean {
  const trimmed = text.trimStart()
  if (!trimmed) return false
  const ch = mapOpChar(trimmed[0]!)
  if (isDigit(ch) || ch === '(' || ch === '+' || ch === '-') return true

  const lower = ch.toLowerCase()
  if (lower === 'd') return isValidAfterD(trimmed, 1)
  if (lower === 'b' || lower === 'p') {
    let i = 1
    while (i < trimmed.length && isDigit(trimmed[i])) i += 1
    return !isAsciiLetter(trimmed[i])
  }
  return false
}

class ExpressionParser {
  private readonly src: string
  private readonly limits: DiceLimits
  private readonly budgetCap: number
  private pos = 0
  private nodeCount = 0
  private diceBudgetUsed = 0

  constructor(src: string, limits: DiceLimits) {
    this.src = src
    this.limits = limits
    this.budgetCap = limits.remainingDiceBudget ?? limits.maxDiceCount
  }

  private peek(offset = 0): string | undefined {
    const ch = this.src[this.pos + offset]
    return ch === undefined ? undefined : mapOpChar(ch)
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && isWhitespace(this.src[this.pos])) this.pos += 1
  }

  private allocNode(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new DiceError('LIMIT', `表达式嵌套深度超过上限（最多 ${MAX_AST_DEPTH} 层）`)
    }
    this.nodeCount += 1
    if (this.nodeCount > MAX_AST_NODES) {
      throw new DiceError('LIMIT', `表达式过于复杂（节点数超过上限 ${MAX_AST_NODES}）`)
    }
  }

  private consumeDiceBudget(count: number): void {
    if (count < 1) throw new DiceError('LIMIT', '骰子数量必须至少为 1')
    if (this.diceBudgetUsed + count > this.budgetCap) {
      throw new DiceError('LIMIT', `单次指令总骰子数量超过上限（最多 ${this.limits.maxDiceCount} 枚）`)
    }
    this.diceBudgetUsed += count
  }

  parsePrefix(allowTrailingAscii = false): { ast: AstNode; endPos: number; diceCount: number } {
    this.skipSpaces()
    const ast = this.parseAddSub(1)
    const endPos = this.pos

    if (this.src.slice(0, endPos).trim().length > MAX_EXPR_LENGTH) {
      throw new DiceError('LIMIT', `表达式长度超过上限（最多 ${MAX_EXPR_LENGTH} 字符）`)
    }

    const immediate = this.peek()
    if (immediate === '.') throw new DiceError('SYNTAX', '表达式不支持小数运算')
    if (isDigit(immediate) || (!allowTrailingAscii && isAsciiLetter(immediate))) {
      throw new DiceError('SYNTAX', `表达式存在无法识别的后缀「${this.src.slice(this.pos, this.pos + 8).split(/\s/)[0]}」`)
    }

    const saved = this.pos
    this.skipSpaces()
    if (this.peek() === ')') throw new DiceError('SYNTAX', '表达式存在多余的右括号')
    this.pos = saved

    return { ast, endPos, diceCount: this.diceBudgetUsed }
  }

  parseFull(): { ast: AstNode; diceCount: number } {
    const { ast, endPos, diceCount } = this.parsePrefix(false)
    const trailing = this.src.slice(endPos).trim()
    if (trailing) throw new DiceError('SYNTAX', `表达式包含多余内容：${trailing}`)
    return { ast, diceCount }
  }

  private parseBinary(depth: number, ops: string, parseNext: (d: number) => AstNode): AstNode {
    let left = parseNext(depth)
    for (;;) {
      const saved = this.pos
      this.skipSpaces()
      const ch = this.peek()
      if (ch && ops.includes(ch)) {
        this.pos += 1
        this.allocNode(depth)
        left = { kind: 'binary', op: ch as '+' | '-' | '*' | '/', left, right: parseNext(depth + 1) }
      } else {
        this.pos = saved
        break
      }
    }
    return left
  }

  private parseAddSub(depth: number): AstNode {
    return this.parseBinary(depth, '+-', (d) => this.parseMulDiv(d))
  }

  private parseMulDiv(depth: number): AstNode {
    return this.parseBinary(depth, '*/', (d) => this.parseUnary(d))
  }

  private parseUnary(depth: number): AstNode {
    this.skipSpaces()
    const ch = this.peek()
    if (ch === '+' || ch === '-') {
      this.pos += 1
      this.allocNode(depth)
      return { kind: 'unary', op: ch, operand: this.parseUnary(depth + 1) }
    }
    return this.parsePrimary(depth)
  }

  private parsePrimary(depth: number): AstNode {
    this.skipSpaces()
    const ch = this.peek()
    if (ch === undefined) throw new DiceError('SYNTAX', '表达式不完整，缺少操作数')

    if (ch === '(') {
      this.pos += 1
      this.allocNode(depth)
      const inner = this.parseAddSub(depth + 1)
      this.skipSpaces()
      if (this.peek() !== ')') throw new DiceError('SYNTAX', '括号未闭合')
      this.pos += 1
      return inner
    }

    const lower = ch.toLowerCase()
    if (lower === 'b' || lower === 'p') return this.parseBonusPenalty(depth)
    if (lower === 'd') return this.parseDiceAfterCount(1, depth)

    if (isDigit(ch)) {
      const start = this.pos
      const num = this.readInteger()
      if (this.peek()?.toLowerCase() === 'd' && isValidAfterD(this.src, this.pos + 1)) {
        return this.parseDiceAfterCount(num, depth)
      }
      if (num > 1_000_000_000) {
        throw new DiceError('LIMIT', `数值 ${this.src.slice(start, this.pos)} 超出安全范围`)
      }
      this.allocNode(depth)
      return { kind: 'number', value: num }
    }

    throw new DiceError('SYNTAX', `无法解析的表达式片段：${this.src.slice(this.pos, this.pos + 12)}`)
  }

  private readInteger(): number {
    const start = this.pos
    while (this.pos < this.src.length && isDigit(this.src[this.pos])) this.pos += 1
    const raw = this.src.slice(start, this.pos)
    const num = Number(raw)
    if (!Number.isSafeInteger(num)) throw new DiceError('LIMIT', `数字 ${raw} 超出安全整数范围`)
    return num
  }

  private parseBonusPenalty(depth: number): AstNode {
    const mode = this.peek()!.toLowerCase() as 'b' | 'p'
    this.pos += 1
    const count = isDigit(this.peek()) ? this.readInteger() : 1
    if (isAsciiLetter(this.peek())) throw new DiceError('SYNTAX', '无法识别的奖励/惩罚骰表达式')
    if (count < 1 || count > 3) throw new DiceError('LIMIT', '奖励/惩罚骰数量必须在 1~3 之间')
    this.consumeDiceBudget(count + 1)
    this.allocNode(depth)
    return { kind: 'bonus_penalty', mode, count }
  }

  private parseDiceAfterCount(count: number, depth: number): AstNode {
    this.pos += 1 // 跳过 'd' / 'D'
    this.consumeDiceBudget(count)
    this.allocNode(depth)

    const next = this.peek()
    let sides: number | 'F'
    if (next?.toLowerCase() === 'f' && isValidFudgeTail(this.src, this.pos + 1)) {
      this.pos += 1
      sides = 'F'
    } else if (next === '%') {
      this.pos += 1
      sides = 100
    } else if (isDigit(next)) {
      sides = this.readInteger()
    } else {
      sides = this.limits.defaultSides
    }

    if (sides !== 'F' && (sides < 1 || sides > this.limits.maxDiceSides)) {
      throw new DiceError('LIMIT', `骰子面数必须在 1~${this.limits.maxDiceSides} 之间`)
    }

    const modifier = this.parseKeepDrop(count)
    return modifier ? { kind: 'dice', count, sides, modifier } : { kind: 'dice', count, sides }
  }

  private parseKeepDrop(diceCount: number): KeepDropModifier | undefined {
    const m = /^(kh|kl|dh|dl|k)(\d*)(?![a-zA-Z0-9])/i.exec(this.src.slice(this.pos))
    if (!m) return undefined
    this.pos += m[0].length
    const rawMode = m[1]!.toLowerCase()
    const mode: KeepDropMode = rawMode === 'k' ? 'kh' : (rawMode as KeepDropMode)
    const modCount = m[2] ? Number(m[2]) : 1
    if (!Number.isSafeInteger(modCount)) throw new DiceError('LIMIT', '留弃骰数量超出安全整数范围')

    if (mode === 'kh' || mode === 'kl') {
      if (modCount < 1 || modCount > diceCount) {
        throw new DiceError('LIMIT', `保留骰子数量（${modCount}）必须在 1~${diceCount} 之间`)
      }
    } else if (diceCount <= 1) {
      throw new DiceError('LIMIT', '舍弃数量必须小于骰子个数（单枚骰子无法舍弃）')
    } else if (modCount < 1 || modCount >= diceCount) {
      throw new DiceError('LIMIT', `舍弃骰子数量（${modCount}）必须在 1~${diceCount - 1} 之间`)
    }
    return { mode, count: modCount }
  }
}

function formatAst(node: AstNode, parentPrec = 0): string {
  switch (node.kind) {
    case 'number':
      return String(node.value)
    case 'dice': {
      const mod = node.modifier ? `${node.modifier.mode}${node.modifier.count}` : ''
      return `${node.count}d${node.sides}${mod}`
    }
    case 'bonus_penalty':
      return `${node.mode}${node.count > 1 ? node.count : ''}`
    case 'unary':
      return `${node.op}${formatAst(node.operand, 3)}`
    case 'binary': {
      const prec = node.op === '+' || node.op === '-' ? 1 : 2
      const expr = `${formatAst(node.left, prec)}${node.op}${formatAst(node.right, prec + 1)}`
      return prec < parentPrec ? `(${expr})` : expr
    }
  }
}

function applyKeepDrop(rolls: number[], modifier: KeepDropModifier | undefined): { kept: number[]; dropped: number[] } {
  if (!modifier) return { kept: rolls, dropped: [] }
  const indexed = rolls.map((value, index) => ({ value, index }))
  const sorted = [...indexed].sort((a, b) => a.value - b.value || a.index - b.index)
  const slice =
    modifier.mode === 'kh'
      ? sorted.slice(sorted.length - modifier.count)
      : modifier.mode === 'kl'
        ? sorted.slice(0, modifier.count)
        : modifier.mode === 'dh'
          ? sorted.slice(0, sorted.length - modifier.count)
          : sorted.slice(modifier.count)
  const keepSet = new Set(slice.map((item) => item.index))
  const kept: number[] = []
  const dropped: number[] = []
  for (const item of indexed) (keepSet.has(item.index) ? kept : dropped).push(item.value)
  return { kept, dropped }
}

const formatFudgeVal = (v: number): string => (v > 0 ? '+' : v < 0 ? '-' : '0')

interface EvalStep {
  value: number
  detail: string
  diceRolled: number
}

function evaluateAst(node: AstNode, rng: RandomIntFn, parentPrec = 0): EvalStep {
  switch (node.kind) {
    case 'number':
      return { value: normalizeZero(node.value), detail: String(node.value), diceRolled: 0 }

    case 'dice': {
      const isFudge = node.sides === 'F'
      const rolls = Array.from({ length: node.count }, () => (isFudge ? rng(-1, 1) : rng(1, node.sides as number)))
      const { kept, dropped } = applyKeepDrop(rolls, node.modifier)
      const total = normalizeZero(kept.reduce((acc, v) => acc + v, 0))
      const fmt = isFudge ? formatFudgeVal : String

      let detail: string
      if (!isFudge && node.count === 1 && !node.modifier) {
        detail = String(total)
      } else if (rolls.length <= DETAIL_INLINE_LIMIT) {
        const sep = isFudge || dropped.length > 0 ? ', ' : '+'
        detail =
          dropped.length > 0
            ? `[${kept.map(fmt).join(', ')} | 舍:${dropped.map(fmt).join(', ')}]`
            : `[${kept.map(fmt).join(sep)}]`
      } else if (isFudge) {
        detail = `[共${rolls.length}枚命运骰 => ${total}]`
      } else if (dropped.length > 0) {
        const preview = kept.slice(0, 8).join(', ')
        const suffix = kept.length > 8 ? `…共${kept.length}枚` : ''
        detail = `[取${kept.length}枚: ${preview}${suffix} | 舍${dropped.length}枚 => ${total}]`
      } else {
        detail = `[共${rolls.length}枚, 范围${Math.min(...rolls)}~${Math.max(...rolls)} => ${total}]`
      }
      return { value: total, detail, diceRolled: node.count }
    }

    case 'bonus_penalty': {
      const rolled = rollBonusPenalty(node.mode, node.count, rng)
      return { value: rolled.result, detail: rolled.detail, diceRolled: node.count + 1 }
    }

    case 'unary': {
      const inner = evaluateAst(node.operand, rng, 3)
      const value = normalizeZero(node.op === '-' ? -inner.value : inner.value)
      return { value, detail: `${node.op}${inner.detail}`, diceRolled: inner.diceRolled }
    }

    case 'binary': {
      const prec = node.op === '+' || node.op === '-' ? 1 : 2
      const left = evaluateAst(node.left, rng, prec)
      const right = evaluateAst(node.right, rng, prec + 1)
      let value: number
      if (node.op === '+') value = left.value + right.value
      else if (node.op === '-') value = left.value - right.value
      else if (node.op === '*') value = left.value * right.value
      else {
        if (right.value === 0) throw new DiceError('MATH', '除数不能为 0')
        value = Math.trunc(left.value / right.value)
      }
      value = normalizeZero(value)
      if (!Number.isSafeInteger(value)) throw new DiceError('LIMIT', '计算结果超出安全整数范围')
      const rawDetail = `${left.detail}${node.op}${right.detail}`
      return {
        value,
        detail: prec < parentPrec ? `(${rawDetail})` : rawDetail,
        diceRolled: left.diceRolled + right.diceRolled,
      }
    }
  }
}

function evalAstToResult(ast: AstNode, rng: RandomIntFn, normalizedExpr = formatAst(ast)): SingleRollResult {
  const step = evaluateAst(ast, rng)
  return { total: normalizeZero(step.value), detail: step.detail, normalizedExpr, diceRolled: step.diceRolled }
}

/** 仅校验纯表达式语法与预算（不掷骰），返回表达式内包含的骰子数 */
export function validateExpressionSyntax(expr: string, limits: DiceLimits): number {
  const trimmed = expr.trim()
  if (!trimmed) throw new DiceError('SYNTAX', '骰子表达式不能为空')
  return new ExpressionParser(trimmed, limits).parseFull().diceCount
}

/** 仅解析并求值纯骰子/算术表达式（不允许尾随原因），适用于 .sc / dice.sheet 增减等内部表达式 */
export function evaluateStrictExpression(
  expr: string,
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): SingleRollResult {
  const trimmed = expr.trim()
  if (!trimmed) throw new DiceError('SYNTAX', '骰子表达式不能为空')
  return evalAstToResult(new ExpressionParser(trimmed, limits).parseFull().ast, rng)
}

/** 从文本开头提取一段骰子/算术表达式边界（纯解析不掷骰，供 .st 先检配额再统一求值） */
export function scanPrefixExpression(text: string, limits: DiceLimits): { rawExpr: string; endPos: number } {
  const { endPos } = new ExpressionParser(text, limits).parsePrefix(true)
  return { rawExpr: text.slice(0, endPos).trim(), endPos }
}

/** 解析并求值完整的掷骰输入（支持多轮前缀 N#、标准/命运/奖惩/留弃骰、四则与括号、尾随原因） */
export function evaluateRollInput(
  rawInput: string,
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): RollEvaluation {
  let rest = rawInput.trim()
  let roundCount = 1

  const roundMatch = /^(\d+)\s*[#＃]\s*/.exec(rest)
  if (roundMatch) {
    roundCount = Number(roundMatch[1])
    if (!Number.isSafeInteger(roundCount) || roundCount < 1 || roundCount > limits.maxRounds) {
      throw new DiceError('LIMIT', `多轮掷骰次数必须在 1~${limits.maxRounds} 之间`)
    }
    rest = rest.slice(roundMatch[0].length)
  }

  let ast: AstNode
  let reason: string
  let dicePerRound: number

  if (!rest || !startsWithDiceExpression(rest)) {
    ast = { kind: 'dice', count: 1, sides: limits.defaultSides }
    reason = rest
    dicePerRound = 1
  } else {
    const parsed = new ExpressionParser(rest, limits).parsePrefix(false)
    ast = parsed.ast
    reason = rest.slice(parsed.endPos).trim()
    dicePerRound = parsed.diceCount
  }

  const totalDiceRequired = dicePerRound * roundCount
  if (totalDiceRequired > limits.maxDiceCount) {
    throw new DiceError(
      'LIMIT',
      `多轮总骰子数量（${totalDiceRequired} 枚）超过单次上限（最多 ${limits.maxDiceCount} 枚）`,
    )
  }

  const normalizedExpr = formatAst(ast)
  const rounds = Array.from({ length: roundCount }, () => evalAstToResult(ast, rng, normalizedExpr))
  const totals = rounds.map((r) => r.total)
  let total = rounds[0]!.total
  if (rounds.length > 1) {
    total = 0
    for (const val of totals) {
      total += val
      if (!Number.isSafeInteger(total)) throw new DiceError('LIMIT', '多轮结果总和超出安全整数范围')
    }
    total = normalizeZero(total)
  }

  return { normalizedExpr, reason, rounds, totals, total }
}

export function formatSingleRollLine(round: SingleRollResult): string {
  return round.detail === String(round.total)
    ? `${round.normalizedExpr} = ${round.total}`
    : `${round.normalizedExpr} = ${round.detail} = ${round.total}`
}

export function formatRollReply(
  actorName: string,
  evalResult: RollEvaluation,
  options: { prefix?: string; reasonOverride?: string } = {},
): string {
  const prefix = options.prefix ?? '🎲'
  const reason = options.reasonOverride ?? evalResult.reason
  const reasonPart = reason ? ` 由于「${reason}」` : ''
  if (evalResult.rounds.length === 1) {
    return `${prefix} ${actorName}${reasonPart} 掷骰：${formatSingleRollLine(evalResult.rounds[0]!)}`
  }
  const header = `${prefix} ${actorName}${reasonPart} 进行 ${evalResult.rounds.length} 轮掷骰（${evalResult.normalizedExpr}）：`
  return `${header}\n${evalResult.rounds.map((r, i) => `  #${i + 1}: ${formatSingleRollLine(r)}`).join('\n')}`
}
