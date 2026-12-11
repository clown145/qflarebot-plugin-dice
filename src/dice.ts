export type RandomIntFn = (min: number, max: number) => number

export class DiceError extends Error {
  readonly code: 'SYNTAX' | 'LIMIT' | 'MATH'

  constructor(code: 'SYNTAX' | 'LIMIT' | 'MATH', message: string) {
    super(message)
    this.name = 'DiceError'
    this.code = code
  }
}

export interface DiceLimits {
  defaultSides: number
  maxDiceCount: number
  maxDiceSides: number
  maxRounds: number
  /** 批量调用（如 .st / dice.sheet）中剩余可用的全局骰子预算；缺省等于 maxDiceCount */
  remainingDiceBudget?: number
  maxExprLength?: number
  maxAstDepth?: number
  maxAstNodes?: number
}

export type KeepDropMode = 'kh' | 'kl' | 'dh' | 'dl'

export interface KeepDropModifier {
  mode: KeepDropMode
  count: number
}

type AstNode =
  | { kind: 'number'; value: number }
  | { kind: 'dice'; count: number; sides: number; modifier?: KeepDropModifier }
  | { kind: 'fudge'; count: number; modifier?: KeepDropModifier }
  | { kind: 'bonus_penalty'; mode: 'b' | 'p'; count: number }
  | { kind: 'unary'; op: '+' | '-'; operand: AstNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: AstNode; right: AstNode }

export interface SingleRollResult {
  total: number
  detail: string
  normalizedExpr: string
  diceRolled: number
}

export interface RollEvaluation {
  expression: string
  normalizedExpr: string
  reason: string
  rounds: SingleRollResult[]
  totals: number[]
  total: number
}

export interface BonusPenaltyRoll {
  mode: 'b' | 'p'
  count: number
  baseTens: number
  units: number
  baseValue: number
  extraTens: number[]
  candidates: number[]
  result: number
  detail: string
}

const DEFAULT_MAX_EXPR_LENGTH = 120
const DEFAULT_MAX_AST_DEPTH = 16
const DEFAULT_MAX_AST_NODES = 64
const DETAIL_INLINE_LIMIT = 15
const MAX_UINT32_RANGE = 0x1_0000_0000

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n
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

/** COC7 百分骰十位+个位组合：00 计为 100 */
export function combineTensAndUnits(tens: number, units: number): number {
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
  const tag = mode === 'b' ? 'B' : 'P'
  const label = mode === 'b' ? '奖' : '罚'
  const extraStr = extraTens
    .map((t) => {
      const c = combineTensAndUnits(t, units)
      return t === 0 && units === 0 ? '00(100)' : String(c)
    })
    .join(',')
  const baseStr = baseTens === 0 && units === 0 ? '00(100)' : String(baseValue)
  const detail = `${tag}${count > 1 ? count : ''}[主${baseStr}, ${label}${extraStr} => ${result}]`
  return {
    mode,
    count,
    baseTens,
    units,
    baseValue,
    extraTens,
    candidates,
    result,
    detail,
  }
}

function normalizeOpChar(ch: string): string {
  switch (ch) {
    case '＋':
      return '+'
    case '－':
      return '-'
    case '＊':
    case '×':
      return '*'
    case '／':
    case '÷':
      return '/'
    case '（':
      return '('
    case '）':
      return ')'
    case '＃':
      return '#'
    case '％':
      return '%'
    default:
      return ch
  }
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch)
}

/** 判断 dF / df 之后的字符是否合法（非字母，或合法留弃修饰符 kh/kl/dh/dl/k） */
function isValidFudgeTail(src: string, idxAfterF: number): boolean {
  const ch = src[idxAfterF]
  if (!isAsciiLetter(ch)) return true
  return /^(?:kh|kl|dh|dl|k)(?![a-zA-Z])/i.test(src.slice(idxAfterF))
}

/** 判断文本开头是否应作为骰子/算术表达式解析，而非纯掷骰原因 */
export function startsWithDiceExpression(text: string): boolean {
  const trimmed = text.trimStart()
  if (!trimmed) return false
  const ch = normalizeOpChar(trimmed[0]!)
  if (isDigit(ch) || ch === '(' || ch === '+' || ch === '-') return true

  const lower = ch.toLowerCase()
  if (lower === 'd') {
    const next = trimmed[1] ? normalizeOpChar(trimmed[1]) : undefined
    if (next === undefined || isWhitespace(next) || isDigit(next) || next === '%' || '+-*/)#'.includes(next)) {
      return true
    }
    if (next.toLowerCase() === 'f') {
      return isValidFudgeTail(trimmed, 2)
    }
    return !isAsciiLetter(next)
  }

  if (lower === 'b' || lower === 'p') {
    let i = 1
    while (i < trimmed.length && isDigit(trimmed[i])) i += 1
    return !isAsciiLetter(trimmed[i])
  }

  return false
}

class ExpressionParser {
  private readonly src: string
  private readonly limits: Required<DiceLimits>
  private pos = 0
  private nodeCount = 0
  private diceBudgetUsed = 0

  constructor(src: string, limits: DiceLimits) {
    this.src = src
    this.limits = {
      defaultSides: limits.defaultSides,
      maxDiceCount: limits.maxDiceCount,
      maxDiceSides: limits.maxDiceSides,
      maxRounds: limits.maxRounds,
      remainingDiceBudget: limits.remainingDiceBudget ?? limits.maxDiceCount,
      maxExprLength: limits.maxExprLength ?? DEFAULT_MAX_EXPR_LENGTH,
      maxAstDepth: limits.maxAstDepth ?? DEFAULT_MAX_AST_DEPTH,
      maxAstNodes: limits.maxAstNodes ?? DEFAULT_MAX_AST_NODES,
    }
  }

  private peek(offset = 0): string | undefined {
    const ch = this.src[this.pos + offset]
    return ch === undefined ? undefined : normalizeOpChar(ch)
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && isWhitespace(this.src[this.pos])) {
      this.pos += 1
    }
  }

  private allocNode(depth: number): void {
    if (depth > this.limits.maxAstDepth) {
      throw new DiceError('LIMIT', `表达式嵌套深度超过上限（最多 ${this.limits.maxAstDepth} 层）`)
    }
    this.nodeCount += 1
    if (this.nodeCount > this.limits.maxAstNodes) {
      throw new DiceError('LIMIT', `表达式过于复杂（节点数超过上限 ${this.limits.maxAstNodes}）`)
    }
  }

  private consumeDiceBudget(count: number): void {
    if (count < 1) {
      throw new DiceError('LIMIT', '骰子数量必须至少为 1')
    }
    const available = this.limits.remainingDiceBudget
    if (available <= 0 || count > available || this.diceBudgetUsed + count > available) {
      throw new DiceError('LIMIT', `单次指令总骰子数量超过上限（最多 ${this.limits.maxDiceCount} 枚）`)
    }
    this.diceBudgetUsed += count
  }

  parsePrefix(options: { allowTrailingAscii?: boolean } = {}): { ast: AstNode; endPos: number; diceCount: number } {
    this.skipSpaces()
    const ast = this.parseAddSub(1)
    const endPos = this.pos

    const exprText = this.src.slice(0, endPos).trim()
    if (exprText.length > this.limits.maxExprLength) {
      throw new DiceError('LIMIT', `表达式长度超过上限（最多 ${this.limits.maxExprLength} 字符）`)
    }

    // 检查表达式紧随字符是否为明显语法错误（例如多余右括号、小数点、非法紧贴字母修饰符）
    const immediate = this.peek()
    if (immediate === '.') {
      throw new DiceError('SYNTAX', '表达式不支持小数运算')
    }
    if (!options.allowTrailingAscii && immediate !== undefined && isAsciiLetter(immediate)) {
      throw new DiceError('SYNTAX', `表达式存在无法识别的后缀「${this.src.slice(this.pos, this.pos + 8).split(/\s/)[0]}」`)
    }

    const saved = this.pos
    this.skipSpaces()
    if (this.peek() === ')') {
      throw new DiceError('SYNTAX', '表达式存在多余的右括号')
    }
    this.pos = saved

    return { ast, endPos, diceCount: this.diceBudgetUsed }
  }

  parseFull(): { ast: AstNode; diceCount: number } {
    const { ast, endPos, diceCount } = this.parsePrefix()
    const trailing = this.src.slice(endPos).trim()
    if (trailing) {
      throw new DiceError('SYNTAX', `表达式包含多余内容：${trailing}`)
    }
    return { ast, diceCount }
  }

  private parseAddSub(depth: number): AstNode {
    let left = this.parseMulDiv(depth)
    for (;;) {
      const saved = this.pos
      this.skipSpaces()
      const ch = this.peek()
      if (ch === '+' || ch === '-') {
        this.pos += 1
        this.allocNode(depth)
        const right = this.parseMulDiv(depth + 1)
        left = { kind: 'binary', op: ch, left, right }
      } else {
        this.pos = saved
        break
      }
    }
    return left
  }

  private parseMulDiv(depth: number): AstNode {
    let left = this.parseUnary(depth)
    for (;;) {
      const saved = this.pos
      this.skipSpaces()
      const ch = this.peek()
      if (ch === '*' || ch === '/') {
        this.pos += 1
        this.allocNode(depth)
        const right = this.parseUnary(depth + 1)
        left = { kind: 'binary', op: ch, left, right }
      } else {
        this.pos = saved
        break
      }
    }
    return left
  }

  private parseUnary(depth: number): AstNode {
    this.skipSpaces()
    const ch = this.peek()
    if (ch === '+' || ch === '-') {
      this.pos += 1
      this.allocNode(depth)
      const operand = this.parseUnary(depth + 1)
      return { kind: 'unary', op: ch, operand }
    }
    return this.parsePrimary(depth)
  }

  private parsePrimary(depth: number): AstNode {
    this.skipSpaces()
    const ch = this.peek()
    if (ch === undefined) {
      throw new DiceError('SYNTAX', '表达式不完整，缺少操作数')
    }

    if (ch === '(') {
      this.pos += 1
      this.allocNode(depth)
      const inner = this.parseAddSub(depth + 1)
      this.skipSpaces()
      if (this.peek() !== ')') {
        throw new DiceError('SYNTAX', '括号未闭合')
      }
      this.pos += 1
      return inner
    }

    const lower = ch.toLowerCase()
    if (lower === 'b' || lower === 'p') {
      return this.parseBonusPenalty(depth)
    }

    if (lower === 'd') {
      return this.parseDiceAfterCount(1, depth)
    }

    if (isDigit(ch)) {
      const start = this.pos
      const num = this.readInteger()
      const next = this.peek()
      if (next !== undefined && next.toLowerCase() === 'd') {
        const afterD = this.peek(1)
        // 允许 3d6 / 3d% / 3dF / 3dFkh2 / 3d / 3d+1 / 3d 原因，但不把 3days 当骰子
        const isValidAfterD =
          afterD === undefined ||
          isDigit(afterD) ||
          afterD === '%' ||
          isWhitespace(afterD) ||
          '+-*/)#'.includes(afterD) ||
          (afterD.toLowerCase() === 'f' && isValidFudgeTail(this.src, this.pos + 2)) ||
          !isAsciiLetter(afterD)
        if (isValidAfterD) {
          return this.parseDiceAfterCount(num, depth)
        }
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
    while (this.pos < this.src.length && isDigit(this.src[this.pos])) {
      this.pos += 1
    }
    const raw = this.src.slice(start, this.pos)
    const num = Number(raw)
    if (!Number.isSafeInteger(num)) {
      throw new DiceError('LIMIT', `数字 ${raw} 超出安全整数范围`)
    }
    return num
  }

  private parseBonusPenalty(depth: number): AstNode {
    const mode = this.peek()!.toLowerCase() as 'b' | 'p'
    this.pos += 1
    let count = 1
    if (isDigit(this.peek())) {
      count = this.readInteger()
    }
    if (isAsciiLetter(this.peek())) {
      throw new DiceError('SYNTAX', '无法识别的奖励/惩罚骰表达式')
    }
    if (count < 1 || count > 3) {
      throw new DiceError('LIMIT', '奖励/惩罚骰数量必须在 1~3 之间')
    }
    this.consumeDiceBudget(count + 1)
    this.allocNode(depth)
    return { kind: 'bonus_penalty', mode, count }
  }

  private parseDiceAfterCount(count: number, depth: number): AstNode {
    // 跳过 'd' / 'D'
    this.pos += 1
    this.consumeDiceBudget(count)
    this.allocNode(depth)

    const next = this.peek()
    if (next !== undefined && next.toLowerCase() === 'f' && isValidFudgeTail(this.src, this.pos + 1)) {
      this.pos += 1
      const modifier = this.parseKeepDrop(count)
      return modifier ? { kind: 'fudge', count, modifier } : { kind: 'fudge', count }
    }

    let sides: number
    if (next === '%') {
      this.pos += 1
      sides = 100
    } else if (isDigit(next)) {
      sides = this.readInteger()
    } else {
      sides = this.limits.defaultSides
    }

    if (sides < 1 || sides > this.limits.maxDiceSides) {
      throw new DiceError('LIMIT', `骰子面数必须在 1~${this.limits.maxDiceSides} 之间`)
    }

    const modifier = this.parseKeepDrop(count)
    return modifier ? { kind: 'dice', count, sides, modifier } : { kind: 'dice', count, sides }
  }

  private parseKeepDrop(diceCount: number): KeepDropModifier | undefined {
    const c0 = this.peek()?.toLowerCase()
    if (c0 !== 'k' && c0 !== 'd') return undefined

    const c1 = this.peek(1)?.toLowerCase()
    let mode: KeepDropMode | undefined
    let advance = 0

    if (c0 === 'k' && (c1 === 'h' || c1 === 'l')) {
      mode = (c0 + c1) as KeepDropMode
      advance = 2
    } else if (c0 === 'd' && (c1 === 'h' || c1 === 'l')) {
      mode = (c0 + c1) as KeepDropMode
      advance = 2
    } else if (c0 === 'k' && (c1 === undefined || isDigit(c1) || !isAsciiLetter(c1))) {
      mode = 'kh'
      advance = 1
    } else {
      return undefined
    }

    // 检查后面如果是字母（如 khx），不应误吞
    if (isAsciiLetter(this.peek(advance))) {
      return undefined
    }

    this.pos += advance
    let modCount = 1
    if (isDigit(this.peek())) {
      modCount = this.readInteger()
    }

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
    case 'fudge': {
      const mod = node.modifier ? `${node.modifier.mode}${node.modifier.count}` : ''
      return `${node.count}dF${mod}`
    }
    case 'bonus_penalty':
      return `${node.mode}${node.count > 1 ? node.count : ''}`
    case 'unary': {
      const inner = formatAst(node.operand, 3)
      return `${node.op}${inner}`
    }
    case 'binary': {
      const prec = node.op === '+' || node.op === '-' ? 1 : 2
      const left = formatAst(node.left, prec)
      const right = formatAst(node.right, prec + 1)
      const expr = `${left}${node.op}${right}`
      return prec < parentPrec ? `(${expr})` : expr
    }
  }
}

function applyKeepDrop(
  rolls: number[],
  modifier: KeepDropModifier | undefined,
): { kept: number[]; dropped: number[] } {
  if (!modifier) return { kept: rolls, dropped: [] }

  const indexed = rolls.map((value, index) => ({ value, index }))
  const sorted = [...indexed].sort((a, b) => a.value - b.value || a.index - b.index)

  const keepIndices = new Set<number>()
  if (modifier.mode === 'kh') {
    for (const item of sorted.slice(sorted.length - modifier.count)) keepIndices.add(item.index)
  } else if (modifier.mode === 'kl') {
    for (const item of sorted.slice(0, modifier.count)) keepIndices.add(item.index)
  } else if (modifier.mode === 'dh') {
    for (const item of sorted.slice(0, sorted.length - modifier.count)) keepIndices.add(item.index)
  } else {
    for (const item of sorted.slice(modifier.count)) keepIndices.add(item.index)
  }

  const kept: number[] = []
  const dropped: number[] = []
  for (const item of indexed) {
    if (keepIndices.has(item.index)) kept.push(item.value)
    else dropped.push(item.value)
  }
  return { kept, dropped }
}

function formatFudgeVal(v: number): string {
  return v > 0 ? '+' : v < 0 ? '-' : '0'
}

interface EvalStep {
  value: number
  detail: string
  diceRolled: number
  isAtomic: boolean
}

function evaluateAst(node: AstNode, rng: RandomIntFn, parentPrec = 0): EvalStep {
  switch (node.kind) {
    case 'number':
      return { value: normalizeZero(node.value), detail: String(node.value), diceRolled: 0, isAtomic: true }

    case 'dice': {
      const rolls: number[] = []
      for (let i = 0; i < node.count; i++) {
        rolls.push(rng(1, node.sides))
      }
      const { kept, dropped } = applyKeepDrop(rolls, node.modifier)
      const total = normalizeZero(kept.reduce((acc, v) => acc + v, 0))

      let detail: string
      if (node.count === 1 && !node.modifier) {
        detail = String(total)
      } else if (rolls.length <= DETAIL_INLINE_LIMIT) {
        detail =
          dropped.length > 0
            ? `[${kept.join(', ')} | 舍:${dropped.join(', ')}]`
            : `[${kept.join('+')}]`
      } else if (dropped.length > 0) {
        const preview = kept.slice(0, 8).join(', ')
        const suffix = kept.length > 8 ? `…共${kept.length}枚` : ''
        detail = `[取${kept.length}枚: ${preview}${suffix} | 舍${dropped.length}枚 => ${total}]`
      } else {
        const min = Math.min(...rolls)
        const max = Math.max(...rolls)
        detail = `[共${rolls.length}枚, 范围${min}~${max} => ${total}]`
      }
      return { value: total, detail, diceRolled: node.count, isAtomic: true }
    }

    case 'fudge': {
      const rolls: number[] = []
      for (let i = 0; i < node.count; i++) {
        rolls.push(rng(-1, 1))
      }
      const { kept, dropped } = applyKeepDrop(rolls, node.modifier)
      const total = normalizeZero(kept.reduce((acc, v) => acc + v, 0))
      let detail: string
      if (rolls.length <= DETAIL_INLINE_LIMIT) {
        const keptStr = kept.map(formatFudgeVal).join(', ')
        detail =
          dropped.length > 0
            ? `[${keptStr} | 舍:${dropped.map(formatFudgeVal).join(', ')}]`
            : `[${keptStr}]`
      } else {
        detail = `[共${rolls.length}枚命运骰 => ${total}]`
      }
      return { value: total, detail, diceRolled: node.count, isAtomic: true }
    }

    case 'bonus_penalty': {
      const rolled = rollBonusPenalty(node.mode, node.count, rng)
      return {
        value: rolled.result,
        detail: rolled.detail,
        diceRolled: node.count + 1,
        isAtomic: true,
      }
    }

    case 'unary': {
      const inner = evaluateAst(node.operand, rng, 3)
      const value = normalizeZero(node.op === '-' ? -inner.value : inner.value)
      return {
        value,
        detail: `${node.op}${inner.detail}`,
        diceRolled: inner.diceRolled,
        isAtomic: false,
      }
    }

    case 'binary': {
      const prec = node.op === '+' || node.op === '-' ? 1 : 2
      const left = evaluateAst(node.left, rng, prec)
      const right = evaluateAst(node.right, rng, prec + 1)
      let value: number
      switch (node.op) {
        case '+':
          value = left.value + right.value
          break
        case '-':
          value = left.value - right.value
          break
        case '*':
          value = left.value * right.value
          break
        case '/':
          if (right.value === 0) throw new DiceError('MATH', '除数不能为 0')
          value = Math.trunc(left.value / right.value)
          break
      }
      value = normalizeZero(value)
      if (!Number.isSafeInteger(value)) {
        throw new DiceError('LIMIT', '计算结果超出安全整数范围')
      }
      const rawDetail = `${left.detail}${node.op}${right.detail}`
      const detail = prec < parentPrec ? `(${rawDetail})` : rawDetail
      return {
        value,
        detail,
        diceRolled: left.diceRolled + right.diceRolled,
        isAtomic: false,
      }
    }
  }
}

/** 仅校验纯表达式语法与预算（不掷骰），返回表达式内包含的骰子数 */
export function validateExpressionSyntax(expr: string, limits: DiceLimits): number {
  const trimmed = expr.trim()
  if (!trimmed) {
    throw new DiceError('SYNTAX', '骰子表达式不能为空')
  }
  const parser = new ExpressionParser(trimmed, limits)
  return parser.parseFull().diceCount
}

/** 仅解析并求值纯骰子/算术表达式（不允许尾随原因），适用于 .sc / dice.sheet 增减等内部表达式 */
export function evaluateStrictExpression(
  expr: string,
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): SingleRollResult {
  const trimmed = expr.trim()
  if (!trimmed) {
    throw new DiceError('SYNTAX', '骰子表达式不能为空')
  }
  const parser = new ExpressionParser(trimmed, limits)
  const { ast } = parser.parseFull()
  const normalizedExpr = formatAst(ast)
  const step = evaluateAst(ast, rng)
  return {
    total: normalizeZero(step.value),
    detail: step.detail,
    normalizedExpr,
    diceRolled: step.diceRolled,
  }
}

/** 从文本开头提取并求值一段骰子/算术表达式（允许后续紧跟其他属性名，供 .st 增减使用） */
export function evaluatePrefixExpression(
  text: string,
  limits: DiceLimits,
  rng: RandomIntFn = cryptoRandomInt,
): { result: SingleRollResult; endPos: number; rawExpr: string } {
  const parser = new ExpressionParser(text, limits)
  const { ast, endPos } = parser.parsePrefix({ allowTrailingAscii: true })
  const normalizedExpr = formatAst(ast)
  const step = evaluateAst(ast, rng)
  return {
    result: {
      total: normalizeZero(step.value),
      detail: step.detail,
      normalizedExpr,
      diceRolled: step.diceRolled,
    },
    endPos,
    rawExpr: text.slice(0, endPos).trim(),
  }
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
  let rawExpr: string
  let reason: string
  let dicePerRound: number

  if (!rest) {
    ast = { kind: 'dice', count: 1, sides: limits.defaultSides }
    rawExpr = `1d${limits.defaultSides}`
    reason = ''
    dicePerRound = 1
  } else if (!startsWithDiceExpression(rest)) {
    ast = { kind: 'dice', count: 1, sides: limits.defaultSides }
    rawExpr = `1d${limits.defaultSides}`
    reason = rest
    dicePerRound = 1
  } else {
    const parser = new ExpressionParser(rest, limits)
    const parsed = parser.parsePrefix()
    ast = parsed.ast
    rawExpr = rest.slice(0, parsed.endPos).trim()
    reason = rest.slice(parsed.endPos).trim()
    dicePerRound = parsed.diceCount
  }

  // 全局总骰数预算保护：跨多轮累加也不得超过单次最大骰子数，防止 N#MdS 放大攻击
  const totalDiceRequired = dicePerRound * roundCount
  if (totalDiceRequired > limits.maxDiceCount) {
    throw new DiceError(
      'LIMIT',
      `多轮总骰子数量（${totalDiceRequired} 枚）超过单次上限（最多 ${limits.maxDiceCount} 枚）`,
    )
  }

  const normalizedExpr = formatAst(ast)
  const rounds: SingleRollResult[] = []
  for (let i = 0; i < roundCount; i++) {
    const step = evaluateAst(ast, rng)
    rounds.push({
      total: normalizeZero(step.value),
      detail: step.detail,
      normalizedExpr,
      diceRolled: step.diceRolled,
    })
  }

  const totals = rounds.map((r) => r.total)
  let total = rounds.length === 1 ? rounds[0]!.total : 0
  if (rounds.length > 1) {
    for (const val of totals) {
      total += val
      if (!Number.isSafeInteger(total)) {
        throw new DiceError('LIMIT', '多轮结果总和超出安全整数范围')
      }
    }
    total = normalizeZero(total)
  }

  return {
    expression: rawExpr,
    normalizedExpr,
    reason,
    rounds,
    totals,
    total,
  }
}

export function formatSingleRollLine(round: SingleRollResult): string {
  const sameAsTotal = round.detail === String(round.total)
  if (sameAsTotal) {
    return `${round.normalizedExpr} = ${round.total}`
  }
  return `${round.normalizedExpr} = ${round.detail} = ${round.total}`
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
    const line = formatSingleRollLine(evalResult.rounds[0]!)
    return `${prefix} ${actorName}${reasonPart} 掷骰：${line}`
  }

  const header = `${prefix} ${actorName}${reasonPart} 进行 ${evalResult.rounds.length} 轮掷骰（${evalResult.normalizedExpr}）：`
  const lines = evalResult.rounds.map((r, i) => `  #${i + 1}: ${formatSingleRollLine(r)}`)
  return `${header}\n${lines.join('\n')}`
}
