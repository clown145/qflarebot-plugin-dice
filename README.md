# qflarebot-plugin-dice

QFlareBot 的零依赖 TRPG 跑团骰娘插件，运行于 Cloudflare Workers + D1，支持完整骰子表达式、COC 7 版规则、多角色卡与先攻追踪、私聊暗骰以及 Agent `core.tools` 集成。

## 功能特性

- **安全骰子引擎**：纯递归下降解析器 + Web Crypto 拒绝采样均匀随机，零 `eval` / `new Function` / 第三方运行时依赖。
  - 标准骰与缩写：`d100`、`3d6`、`d`（默认面数）、`d%`、`4dF`（命运骰）
  - 留弃骰：`kh[N]` / `k[N]`、`kl[N]`、`dh[N]`、`dl[N]`（如 `4d6kh3`、`2d20kl1`）
  - COC7 奖惩骰：`b[1-3]`、`p[1-3]`（完整处理十位替换与 `00 = 100` 边界）
  - 四则与括号：`(2d6+4)*2`、一元正负、整除截断
  - 多轮掷骰与原因：`3#4d6kh3`、`.r 1d100 侦查`
- **COC 7 版规则集**：
  - `.ra` / `.rc` 技能检定：自动读取当前角色卡属性（支持中英文别名如 `力量/str`、`智力/灵感/int`、`生命/hp`、`理智/san`），支持奖惩骰、目标调整值与 0~5 号房规（`.setcoc`）
  - `.sc` 理智检定：自动同步扣减角色卡 SAN（钳制 `>= 0`），自动提示临时疯狂（单次损失 ≥ 5）与理智归零不定性疯狂
  - `.en` 技能成长检定：成长成功自动 `+1d10` 并写回角色卡
  - `.ti` / `.li` 临时疯狂与总结疯狂症状表
  - `.coc [1-5]` / `.dnd [1-5]` 调查员与 DND 属性生成器
- **角色卡、昵称与先攻追踪（D1 `WITHOUT ROWID`）**：
  - `.st` 录入与增减：支持紧贴中文（`.st 力量60敏捷50`）、`STR:60`、`hp-3`、`san+1d3`、`show` / `del` / `clr`
  - `.pc` 多角色卡：`new` / `tag` / `list` / `del`
  - `.nn` 会话级昵称
  - `.ri` / `.init` 先攻排序、回合推进与可选管理员清空保护
- **私聊暗骰（`.rh`）**：
  - 单聊直接私密回复；群聊先执行 `/dice bind` 获取 6 位绑定码并在私聊核销绑定，之后 `.rh` 结果自动通过私聊推送，群内不泄露点数。
- **双前缀触发**：同时注册标准 `/` 命令与 `.` / `。` 点号正则（支持 `.r1d100`、`.ra侦查`、`.st力量60` 等紧凑写法），并可在面板关闭点号触发。
- **Agent 工具（`apiVersion: 5`）**：导出 `dice` 服务与 `dice.roll`、`dice.check`、`dice.sheet` 三个声明式工具，方便 AI KP/DM 直接掷骰、查卡与更新 HP/SAN。

## 常用指令

| 指令 | 说明 | 示例 |
| --- | --- | --- |
| `.r` / `/r` / `.rd` | 掷骰检定 | `.r 3d6+2 伤害`、`.r 4d6kh3`、`.r 3#1d100` |
| `.rh` / `/rh` | 暗骰（群内私聊发结果） | `.rh 1d100 潜行` |
| `.ra` / `.rc` | COC7 技能检定 | `.ra 侦查`、`.ra b 侦查`、`.ra p2 图书馆 50`、`.ra 力量+10` |
| `.sc` | COC7 理智检定 | `.sc 1/1d6`、`.sc 0/1d10 65` |
| `.en` | 技能成长检定 | `.en 侦查`、`.en 侦查 60` |
| `.ti` / `.li` | 临时 / 总结疯狂表 | `.ti`、`.li` |
| `.coc` / `.dnd` | 人物属性生成 | `.coc 3`、`.dnd 2` |
| `.st` | 角色卡属性录入与调整 | `.st 力量60敏捷50`、`.st hp-3 san+1d3`、`.st show` |
| `.pc` | 多角色卡管理 | `.pc new 侦探`、`.pc tag 侦探`、`.pc list` |
| `.nn` | 当前会话昵称 | `.nn 调查员`、`.nn clr` |
| `.ri` / `.init` | 先攻投掷与轮转 | `.ri +3`、`.ri +2 哥布林`、`.init next`、`.init clr` |
| `.setcoc` | 设置会话 COC7 房规 | `.setcoc 0` ~ `.setcoc 5` |
| `/dice` | 帮助、默认面数与暗骰绑定 | `/dice bind`、`/dice unbind`、`/dice default 20` |

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
npm run sync
```

## License

MIT
