import { button, keyboard, type Button, type OutgoingMessage } from '@qqbot/sdk'
import { formatCocInvestigator, formatSanCheckReply, type CocInvestigator, type SanCheckResult } from './coc.js'
import { formatInitList } from './init.js'
import type { SheetCardSummary } from './store.js'
import type { InitState } from './types.js'

export const PC_SWITCH_BUTTON_IDS = [
  'dice_pc_0',
  'dice_pc_1',
  'dice_pc_2',
  'dice_pc_3',
  'dice_pc_4',
  'dice_pc_5',
] as const

interface CocCoreStats {
  str: number
  con: number
  siz: number
  dex: number
  app: number
  int: number
  pow: number
  edu: number
  luk: number
}

const STAT_TOKEN_RE = /^(?:[1-9]\d?|100)$/

/** 按 UTF-16 长度安全截断 QQ 按钮文案（≤10），不切分代理对 */
export function clipButtonLabel(text: string, maxUnits = 10): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxUnits) return clean
  let out = ''
  const limit = Math.max(1, maxUnits - 1)
  for (const ch of clean) {
    if (out.length + ch.length > limit) break
    out += ch
  }
  return `${out}…`
}

/** QQ 客户端点击按钮后会切换为 visited_label；漏传会退成空串导致按钮文字变空白，统一显式填充 */
function cbButton(label: string, data: string, opts: Parameters<typeof button.callback>[2] = {}): Button {
  const text = clipButtonLabel(label)
  return button.callback(text, data, { ...opts, visitedLabel: clipButtonLabel(opts.visitedLabel ?? text) })
}

function cmdButton(label: string, data: string, opts: Parameters<typeof button.command>[2] = {}): Button {
  const text = clipButtonLabel(label)
  return button.command(text, data, { ...opts, visitedLabel: clipButtonLabel(opts.visitedLabel ?? text) })
}

function escapeMarkdown(text: string): string {
  return text
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/([\\`*_~[\]()#<>|])/g, '\\$1')
}

function pairRows(buttons: Button[]): Button[][] {
  const rows: Button[][] = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  return rows
}

/** 将 COC7 九项核心属性编码为紧凑的 buttonData（约 26 字节，无状态且永不过期） */
function encodeCocStats(c: CocCoreStats): string {
  return [c.str, c.con, c.siz, c.dex, c.app, c.int, c.pow, c.edu, c.luk].join(',')
}

/** 严格解析并校验九项 COC7 核心属性（精确 9 项，每项为 1~100 的规范整数） */
export function decodeCocStats(raw: string): CocCoreStats | null {
  const parts = raw.split(',')
  if (parts.length !== 9) return null
  const values: number[] = []
  for (const part of parts) {
    if (!STAT_TOKEN_RE.test(part)) return null
    values.push(Number(part))
  }
  const [str, con, siz, dex, app, int, pow, edu, luk] = values as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  return { str, con, siz, dex, app, int, pow, edu, luk }
}

/** `/dice` 帮助卡（Markdown + 纯文本回退 + 2 行快捷按钮） */
export function buildHelpCard(): OutgoingMessage {
  const md = [
    '### 🎲 TRPG 跑团骰娘 指令速查',
    '支持 `/` 与 `.` / `。` 前缀（如 `.r1d100`、`.ra侦查`、`.st力量60`）',
    '',
    '**核心掷骰与检定**',
    '- `.r [表达式] [原因]` — 掷骰（支持 `kh/kl/dh/dl`、`b/p`、`dF`、`N#` 多轮）',
    '- `.rh [表达式] [原因]` — 暗骰（先私聊 `/dice bind`，再到群内 `/dice bind <码>`）',
    '- `.ra [b|p] <技能|数值> [目标值]` — COC7 检定（如 `.ra 侦查`、`.ra b60`、`.ra 力量+10`）',
    '- `.sc <成功>/<失败> [SAN]` ｜ `.en <技能>` ｜ `.ti` / `.li` — 理智、成长与疯狂',
    '',
    '**车卡、角色卡与先攻**',
    '- `.coc [1-5]` ｜ `.dnd [1-5]` — 生成 COC7 / DND 人物属性',
    '- `.st 力量60 侦查70` ｜ `.st hp-3` ｜ `.st show` — 角色卡录入与调整',
    '- `.pc new/tag/list/del` ｜ `.nn <昵称>` — 多角色卡管理与会话昵称',
    '- `.ri [表达式] [名称]` ｜ `.init [next|del|clr]` — 先攻投掷与轮转',
    '- `.setcoc [0-5]` ｜ `/dice default [面数]` ｜ `/dice bind` / `unbind` — 会话规则',
  ].join('\n')

  const text = [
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

  return {
    markdown: { content: md },
    text,
    keyboard: keyboard([
      [
        cbButton('掷 1d100', '1d100', { id: 'dice_roll_d100', style: 1 }),
        cbButton('COC车卡', '1', { id: 'dice_coc_again', style: 1 }),
        cbButton('先攻列表', 'show', { id: 'dice_init_show', style: 1 }),
      ],
      [
        cmdButton('技能检定', '.ra ', { style: 0 }),
        cmdButton('录角色卡', '.st ', { style: 0 }),
        cmdButton('查看角色卡', '.st show', { style: 0, enter: true }),
      ],
    ]),
  }
}

/** `.coc` 单卡生成卡片（支持一键导入当前激活卡与再来一次） */
export function buildCocCharGenCard(displayName: string, c: CocInvestigator): OutgoingMessage {
  const md = [
    `### 🕵️ ${escapeMarkdown(displayName)} 的 COC7 调查员`,
    '',
    '**基础属性**',
    `力量 \`${c.str}\` · 体质 \`${c.con}\` · 体型 \`${c.siz}\` · 敏捷 \`${c.dex}\` · 外貌 \`${c.app}\``,
    `智力 \`${c.int}\` · 意志 \`${c.pow}\` · 教育 \`${c.edu}\` · 幸运 \`${c.luk}\``,
    '',
    '**衍生属性**',
    `生命 \`${c.hp}\` · 魔法 \`${c.mp}\` · 理智 \`${c.san}\` · DB \`${c.db}\` · 体格 \`${c.build}\` · MOV \`${c.mov}\``,
    `共计：**${c.totalWithoutLuck}** / **${c.totalWithLuck}**（含运）`,
  ].join('\n')

  const text = [`🕵️ ${displayName} 的 COC7 调查员生成：`, formatCocInvestigator(c)].join('\n')

  return {
    markdown: { content: md },
    text,
    keyboard: keyboard([
      [
        cbButton('导入当前卡', encodeCocStats(c), { id: 'dice_coc_apply', style: 1 }),
        cbButton('再来一次', '1', { id: 'dice_coc_again', style: 1 }),
      ],
    ]),
  }
}

/** `.dnd` 单组生成卡片 */
export function buildDndCharGenCard(displayName: string, set: { stats: number[]; total: number }): OutgoingMessage {
  const md = [
    `### ⚔️ ${escapeMarkdown(displayName)} 的 DND 属性（6×4d6kh3）`,
    '',
    `属性组：\`[${set.stats.join(', ')}]\``,
    `共计：**${set.total}**`,
  ].join('\n')

  const text = [
    `⚔️ ${displayName} 的 DND 属性生成（6×4d6kh3）：`,
    `[${set.stats.join(', ')}] 共计：${set.total}`,
  ].join('\n')

  return {
    markdown: { content: md },
    text,
    keyboard: keyboard([[cbButton('再来一次', '1', { id: 'dice_dnd_again', style: 1 })]]),
  }
}

/** `.init` / `.init next` 战斗先攻面板卡片 */
export function buildInitPanelCard(
  state: InitState,
  options: { announcement?: string; allowMemberClear: boolean; botAdmins: readonly string[] },
): OutgoingMessage {
  if (state.entries.length === 0) {
    const md = [
      '### ⚔️ 先攻列表',
      '',
      '当前先攻列表为空，点击下方按钮或发送 `.ri [表达式] [名称]` 加入先攻。',
    ].join('\n')
    return {
      markdown: { content: md },
      text: formatInitList(state),
      keyboard: keyboard([[cmdButton('加入先攻', '.ri ', { style: 0 })]]),
    }
  }

  const mdLines: string[] = options.announcement
    ? [`### 🔔 ${escapeMarkdown(options.announcement)}`, '']
    : [`### ⚔️ 先攻列表（第 ${state.round} 轮）`, '']

  state.entries.forEach((entry, idx) => {
    const isTurn = idx === state.turnIndex
    const detailPart = entry.detail && entry.detail !== String(entry.value) ? `（${escapeMarkdown(entry.detail)}）` : ''
    mdLines.push(
      isTurn
        ? `- ▶ **#${idx + 1} ${escapeMarkdown(entry.name)}**：\`${entry.value}\`${detailPart}`
        : `- #${idx + 1} ${escapeMarkdown(entry.name)}：\`${entry.value}\`${detailPart}`,
    )
  })

  const row1: Button[] = [
    cbButton('下一行动', 'next', { id: 'dice_init_next', style: 1 }),
    cbButton('刷新列表', 'show', { id: 'dice_init_show', style: 1 }),
  ]

  const row2: Button[] = [cmdButton('加入先攻', '.ri ', { style: 0 })]

  const clearModal = {
    content: '确定清空当前会话的先攻列表吗？',
    confirm_text: '清空',
    cancel_text: '取消',
  }
  if (options.allowMemberClear) {
    row2.push(cbButton('清空先攻', 'clr', { id: 'dice_init_clr', style: 3, modal: clearModal }))
  } else if (options.botAdmins.length > 0) {
    row2.push(
      cbButton('清空先攻', 'clr', {
        id: 'dice_init_clr',
        style: 3,
        permission: { type: 0, specify_user_ids: [...options.botAdmins] },
        modal: clearModal,
      }),
    )
  }

  const text = options.announcement ? `🔔 ${options.announcement}\n${formatInitList(state)}` : formatInitList(state)

  return {
    markdown: { content: mdLines.join('\n') },
    text,
    keyboard: keyboard([row1, row2]),
  }
}

/** `.sc` 触发临时疯狂卡片（仅单次损失 ≥ 5 且理智未归零时使用） */
export function buildSanMadnessCard(displayName: string, res: SanCheckResult, syncedToCard: boolean): OutgoingMessage {
  const outcome = res.success ? '成功' : '失败'
  const lossText =
    res.lossDetail === String(res.loss)
      ? `${res.lossExpr} = ${res.loss}`
      : `${res.lossExpr} = ${res.lossDetail} = ${res.loss}`

  const md = [
    `### 🧠 ${escapeMarkdown(displayName)} 理智检定 · 临时疯狂判定`,
    '',
    `检定：\`1d100=${res.roll}\` / \`${res.initialSan}\` → **【${outcome}】**`,
    `理智损失：\`${lossText}\`，当前理智：**${res.initialSan} → ${res.newSan}**${syncedToCard ? '（已同步至角色卡）' : ''}`,
    '',
    '⚠️ 单次理智损失 ≥ 5，请进行灵感（智力）检定；检定成功则陷入临时疯狂并抽取即时症状。',
  ].join('\n')

  return {
    markdown: { content: md },
    text: formatSanCheckReply(displayName, res, syncedToCard),
    keyboard: keyboard([
      [
        cbButton('过灵感检定', 'int', { id: 'dice_ra_int', style: 1 }),
        cbButton('抽临时疯狂', 'ti', { id: 'dice_ti', style: 1 }),
      ],
    ]),
  }
}

/** `.pc list` 多角色卡快捷切换卡片（仅 ≥ 2 张卡时使用） */
export function buildPcListCard(
  displayName: string,
  userId: string,
  activeCard: string,
  cards: readonly SheetCardSummary[],
): OutgoingMessage {
  const mdLines = [
    `### 🗂️ ${escapeMarkdown(displayName)} 的角色卡列表`,
    `当前激活：**${escapeMarkdown(activeCard)}**（共 ${cards.length} 张）`,
    '',
  ]
  const plainLines = [`🗂️ ${displayName} 的角色卡列表（当前激活：${activeCard}）`]

  for (const c of cards) {
    const isActive = c.cardName === activeCard
    mdLines.push(
      isActive
        ? `- ▶ **${escapeMarkdown(c.cardName)}**（${c.attrCount} 项属性）`
        : `- ${escapeMarkdown(c.cardName)}（${c.attrCount} 项属性）`,
    )
    plainLines.push(`${isActive ? '▶' : '  '} ${c.cardName}（${c.attrCount} 项属性）`)
  }

  mdLines.push(
    '',
    cards.length > PC_SWITCH_BUTTON_IDS.length
      ? `点击下方按钮可切换前 ${PC_SWITCH_BUTTON_IDS.length} 张卡，更多角色卡请发送 \`.pc tag <卡名>\`。`
      : '点击下方按钮快速切换当前激活的角色卡。',
  )

  const switchButtons = cards.slice(0, PC_SWITCH_BUTTON_IDS.length).map((c, idx) => {
    const isActive = c.cardName === activeCard
    const label = clipButtonLabel(isActive ? `▶ ${c.cardName}` : c.cardName, 10)
    return cbButton(label, `${userId}:${c.cardName}`, { id: PC_SWITCH_BUTTON_IDS[idx]!, style: 1 })
  })

  return {
    markdown: { content: mdLines.join('\n') },
    text: plainLines.join('\n'),
    keyboard: keyboard(pairRows(switchButtons)),
  }
}
