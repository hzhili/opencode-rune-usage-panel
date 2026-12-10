# OpenCode Rune 用量面板 (usage-panel)

**简体中文** | [English](README.en.md)

在 OpenCode Rune 会话输入框上方显示当前会话的用量胶囊：上下文占用环形图与百分比、缓存命中率、token 速率。点击胶囊弹出上下文拆分与累计统计卡。

![用量胶囊与上下文弹层](assets/screenshot.png)

## 功能

- **用量胶囊**：固定在输入框正上方，环形图标按上下文占用百分比（10% 一档）切换，旁边是精确百分比、缓存命中率和 token 速率
- **上下文弹层**：点击胶囊弹出卡片，包含已用量/上限、分段占用条（系统提示词、工具定义、对话消息三段按比例，剩余部分用浅色段表示）以及展开的明细行
- **明细统计**：总用量、输入、输出、缓存读取、缓存写入、速率（带计算口径说明）、会话轮次与步数
- **速率与原生对齐**：按客户端源码 `tokens_per_second` 的口径计算（整轮 output+reasoning 除以各步 streamed−firstToken 时长之和），和原生页脚的 tok/s 一致
- **国际化**：内置简体中文、英文、繁体中文、韩语、德语和西班牙语语言包（`locales/zh.json`、`locales/en.json`、`locales/zht.json`、`locales/ko.json`、`locales/de.json`、`locales/es.json`），文案随界面语言切换

## 安装

把整个 `usage-panel` 文件夹复制到 Rune 的插件目录，然后重启 Rune，首次启动时点“启用插件”：

| 系统 | 插件目录 |
|---|---|
| Windows | `%APPDATA%\rune-opencode\plugins\usage-panel\` |
| macOS | `~/Library/Application Support/rune-opencode/plugins/usage-panel/` |
| Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode/plugins/usage-panel/` |

要求：带 JavaScript 插件 API（contract 1.x）的 OpenCode Rune 构建；本插件在 Windows dev 构建 `0.0.0-dev-1427` 上验证过。

## 指标口径

- **输入**：`input + cacheRead + cacheWrite`，与应用内用量展示口径一致；**输出**：`output`；**总用量**：输入 + 输出
- **缓存命中率**：`cacheRead ÷ 输入`
- **速率**：任一步缺少 `streamed` 时间戳时该轮不显示速率；回合进行中沿用上一轮速率（原生页脚只在整轮流式结束后出现）
- **上下文占用**：服务端上下文用量接口返回的 `measured ÷ limit`；条形图剩余段 = `limit − measured`
- **三段拆分**：服务端上下文原始数据按 `system`（系统提示词）、`tools`（工具定义）、`messages`（对话消息）三个槽位汇总

## 开发

纯 CommonJS JavaScript，无需编译。文件结构：

```text
usage-panel/
  plugin.toml    清单(id/name/version/contract/description)
  init.js        窗口半边: 服务读取 + 胶囊 + 弹层
  format.js      数字格式化工具
  icons/         按 10% 分桶的环形图 SVG(pie-0.svg ~ pie-100.svg)
```

改完保存即热重载（dev 构建），文件哈希变化会再次询问是否启用。快速语法检查：

```sh
node --check init.js
node --check format.js
```

## 许可

MIT