import { definePlugin, type CommandSpec, type PluginToolResult } from '@qqbot/sdk'
import { BUTTON_HANDLERS, dispatchCommand } from './handlers.js'
import {
  createDiceService,
  type CheckToolInput,
  type RollToolInput,
  type ServiceResult,
  type SheetToolInput,
} from './service.js'
import { initStore } from './store.js'
import { CONFIG_SCHEMA, DEFAULT_CONFIG, type Config } from './types.js'

export type {
  CheckToolInput,
  CheckToolOutput,
  DiceService,
  RollToolInput,
  RollToolOutput,
  ServiceResult,
  SheetAdjustChange,
  SheetToolInput,
  SheetToolOutput,
} from './service.js'
export type { CocHouseRule, Config, GroupSettings, InitEntry, InitState, SheetAttrs, UserProfile } from './types.js'

const FUDGE_TAIL = 'f(?:(?:kh|kl|dh|dl|k)\\d*)?(?:\\s|$|[+\\-＋－*＊×/／÷](?=\\d|[(（]|d(?:[\\d%％]|(?![a-z]))))'

/** 精准分指令点号前缀正则（flags: 'i'）：按各指令合法紧凑语法限定前瞻，避免误拦截日常聊天 */
const DOT_COMMAND_PATTERN =
  '^[.。](?:' +
  '(?:init|pc|nn|coc|dnd|setcoc|en|ti|li|dice)(?=\\s|$)' +
  '|(?:st|ra|rc)(?=\\s|$|[\\u4e00-\\u9fa5])' +
  '|sc(?=\\s|$|\\d+(?:d\\d+)?[/／])' +
  '|ri(?=\\s|$|[+\\-＋－]\\d|\\d+d)' +
  `|rd(?=\\s|$|\\d+(?:[d#＃\\s]|$|[+\\-＋－*＊×/／÷\\u4e00-\\u9fa5])|[%％]|${FUDGE_TAIL})` +
  `|(?:rh|r)(?=\\s|$|\\d+[d#＃]|d(?:\\d+|[%％]|${FUDGE_TAIL})|[bp][1-3]?(?:\\s|$)|[(（])` +
  ')'

function cmd(spec: CommandSpec) {
  return {
    ...spec,
    handler: ({ session, ctx, command, argText }: { session: Parameters<typeof dispatchCommand>[0]['session']; ctx: Parameters<typeof dispatchCommand>[0]['ctx']; command: string; argText: string }) =>
      dispatchCommand({ session, ctx }, command, argText),
  }
}

function mapServiceToolOutput(result: unknown): PluginToolResult {
  const res = result as ServiceResult<unknown> | undefined
  if (res && res.ok) return { status: 'success', output: res.data }
  return {
    status: 'failed',
    error: { code: res?.code || 'DICE_ERROR', message: res?.message || '骰娘工具执行失败', retryable: false },
  }
}

export default definePlugin<Config>({
  name: 'dice',
  apiVersion: 5,
  displayName: 'TRPG 跑团骰娘',
  description: 'TRPG 跑团骰娘：支持掷骰表达式、COC7 技能/理智/成长检定、疯狂表、角色卡与先攻管理、私聊暗骰与 Agent 工具',
  permissions: ['db', 'proactive'],
  configSchema: CONFIG_SCHEMA,
  defaultConfig: DEFAULT_CONFIG,

  hooks: {
    async onInstall(ctx) {
      await initStore(ctx.db)
    },
  },

  services: {
    dice: (ctx) => createDiceService(ctx),
  },

  tools: {
    roll: {
      service: 'dice',
      method: 'roll',
      description:
        '使用密码学安全随机数投掷 TRPG 骰子表达式（支持 XdY、d%、dF、kh/kl/dh/dl、COC 奖惩骰 b/p、四则括号与 N# 多轮）。只读无副作用，返回点数明细与总和。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          expression: {
            type: 'string',
            description: '骰子表达式，如 1d100、3d6+2、4d6kh3、2d20kl1、b、p2、4dF、3#1d6；留空按默认面数掷 1 枚。',
            maxLength: 120,
          },
          reason: { type: 'string', description: '可选的掷骰原因说明。', maxLength: 100 },
          defaultSides: {
            type: 'integer',
            description: '可选的默认骰子面数，覆盖插件默认配置。',
            minimum: 2,
            maximum: 100000,
          },
        },
      },
      mapInput: ({ input }) => [input as RollToolInput],
      mapOutput: mapServiceToolOutput,
    },

    check: {
      service: 'dice',
      method: 'check',
      description:
        '为当前用户在当前会话执行 COC7 技能或属性检定。传入 skill 时自动读取其激活角色卡数值（支持中英文别名），支持奖惩骰、目标值调整与 0-5 号房规。仅只读查询。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          skill: {
            type: 'string',
            description: '技能或属性名（如 侦查、力量、san），未传 target 时自动从角色卡读取。',
            minLength: 1,
            maxLength: 40,
          },
          target: { type: 'integer', description: '可选的显式目标值，传入时覆盖角色卡数值。', minimum: 0, maximum: 1000 },
          modifier: { type: 'integer', description: '可选的目标值调整量（正数加值，负数减值）。', minimum: -500, maximum: 500 },
          bonus: { type: 'integer', description: '奖励骰数量（1-3），与 penalty 互斥。', minimum: 1, maximum: 3 },
          penalty: { type: 'integer', description: '惩罚骰数量（1-3），与 bonus 互斥。', minimum: 1, maximum: 3 },
          rule: { type: 'integer', description: '可选的 COC7 房规编号（0-5），默认使用当前会话或插件配置。', minimum: 0, maximum: 5 },
        },
      },
      mapInput: ({ actor, input }) => [actor, input as CheckToolInput],
      mapOutput: mapServiceToolOutput,
    },

    sheet: {
      service: 'dice',
      method: 'sheet',
      description:
        '读取或修改当前用户在当前会话的角色卡属性。支持 get 读取、set 批量设置、adjust 按整数或骰子表达式增减（如扣减 HP/SAN）以及 list_cards 列出角色卡。会写入角色卡存储。',
      permission: 'member',
      sideEffect: 'workspace_write',
      version: 1,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['get', 'set', 'adjust', 'list_cards'],
            description: '操作类型：get 读取属性、set 批量设置、adjust 按数值或骰子表达式增减、list_cards 列出角色卡。',
          },
          cardName: { type: 'string', description: '可选的目标角色卡名称，省略时使用当前激活角色卡。', minLength: 1, maxLength: 24 },
          attributes: {
            type: 'object',
            description: 'set 时为属性名到整数值的映射；adjust 时为属性名到整数或带符号骰子表达式（如 -3、+1d3）的映射。',
            additionalProperties: {
              oneOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 40 }],
            },
          },
          keys: {
            type: 'array',
            description: 'get 时可选的指定属性名列表，省略返回全部属性。',
            items: { type: 'string', minLength: 1, maxLength: 40 },
            maxItems: 50,
          },
        },
      },
      mapInput: ({ actor, input }) => [actor, input as SheetToolInput],
      mapOutput: mapServiceToolOutput,
    },
  },

  commands: {
    r: cmd({ aliases: ['rd'], description: '掷骰检定', usage: '/r [表达式] [原因]' }),
    rh: cmd({ description: '暗骰并私聊发结果', usage: '/rh [表达式] [原因]' }),
    ra: cmd({ aliases: ['rc'], description: 'COC7 技能检定', usage: '/ra [b|p] <技能> [值]' }),
    st: cmd({ description: '录入/修改角色卡属性', usage: '/st <属性><值> | show | clr' }),
    sc: cmd({ description: 'COC7 理智检定', usage: '/sc <成功>/<失败> [SAN]' }),
    ri: cmd({ description: '投掷先攻并加入列表', usage: '/ri [表达式] [名称]' }),
    init: cmd({ description: '查看/轮转先攻列表', usage: '/init [next|del|clr]' }),
    pc: cmd({ description: '多角色卡管理与切换', usage: '/pc <new|tag|list|del> [卡名]' }),
    nn: cmd({ description: '设置当前会话骰娘昵称', usage: '/nn [昵称|clr]' }),
    coc: cmd({ description: '生成 COC7 调查员属性', usage: '/coc [次数]' }),
    dnd: cmd({ description: '生成 DND 人物属性', usage: '/dnd [次数]' }),
    en: cmd({ description: 'COC7 技能成长检定', usage: '/en <技能> [当前值]' }),
    ti: cmd({ description: '抽取 COC7 临时疯狂', usage: '/ti' }),
    li: cmd({ description: '抽取 COC7 总结疯狂', usage: '/li' }),
    setcoc: cmd({ description: '设置群 COC7 房规(0-5)', usage: '/setcoc [0-5]' }),
    dice: cmd({ description: '骰娘帮助与暗骰设置', usage: '/dice [bind|unbind|default]' }),
    'dice bind': cmd({ description: '绑定私聊暗骰通道', usage: '/dice bind [绑定码]' }),
    'dice unbind': cmd({ description: '解绑私聊暗骰通道', usage: '/dice unbind' }),
  },

  regex: [
    {
      pattern: DOT_COMMAND_PATTERN,
      flags: 'i',
      block: true,
      handler({ session, ctx, match }) {
        const cmdName = match[0].slice(1)
        if (!cmdName) return
        return dispatchCommand({ session, ctx }, cmdName, session.content.slice(match[0].length))
      },
    },
  ],

  buttons: BUTTON_HANDLERS,
})
