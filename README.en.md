# OpenCode Rune Usage Panel (usage-panel)

[简体中文](README.md) | **English**

Shows the current session's usage as a pill above the composer in OpenCode Rune: a context-usage ring with percentage, cache hit rate, and token rate. Click the pill to open a context breakdown and cumulative stats card.

![Usage pill and context popover](assets/screenshot-en.png)

## Features

- **Usage pill**: pinned directly above the composer; the ring icon switches in 10% steps based on context usage, with the exact percentage, cache hit rate, and token rate beside it
- **Context popover**: clicking the pill opens a card with used/limit, a segmented usage bar (system prompt, tool definitions, and conversation messages sized proportionally, with the remainder shown as a light segment), and expanded detail rows
- **Detailed stats**: total usage, input, output, cache reads, cache writes, rate (with its calculation basis), and session turns/steps
- **Rate aligned with native**: calculated using the client source `tokens_per_second` definition (turn-wide output+reasoning divided by the summed streamed−firstToken durations), matching the native footer tok/s
- **Internationalization**: built-in Simplified Chinese, English, Traditional Chinese, Korean, German, and Spanish locale packs (`locales/zh.json`, `locales/en.json`, `locales/zht.json`, `locales/ko.json`, `locales/de.json`, `locales/es.json`); copy follows the interface language

## Installation

Copy the whole `usage-panel` folder into Rune's plugins directory, restart Rune, and click "Enable plugin" on first launch:

| Platform | Plugins directory |
|---|---|
| Windows | `%APPDATA%\rune-opencode\plugins\usage-panel\` |
| macOS | `~/Library/Application Support/rune-opencode/plugins/usage-panel/` |
| Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode/plugins/usage-panel/` |

Requirements: an OpenCode Rune build with the JavaScript plugin API (contract 1.x); this plugin was verified on the Windows dev build `0.0.0-dev-1427`.

## Metric definitions

- **Input**: `input + cacheRead + cacheWrite`, matching the in-app usage display; **output**: `output`; **total**: input + output
- **Cache hit rate**: `cacheRead ÷ input`
- **Rate**: not shown for a turn if any step is missing a `streamed` timestamp; while a turn is still running, the previous turn's rate is kept (the native footer appears only after the whole turn has streamed)
- **Context usage**: `measured ÷ limit` from the server context-usage endpoint; the bar's remaining segment is `limit − measured`
- **Three-way breakdown**: the server's raw context data aggregated by slot — `system` (system prompt), `tools` (tool definitions), and `messages` (conversation)

## Development

Plain CommonJS JavaScript, no build step. Layout:

```text
usage-panel/
  plugin.toml    manifest (id/name/version/contract/description)
  init.js        window half: service reads + pill + popover
  format.js      number formatting helpers
  icons/         pie SVG icons bucketed by 10% (pie-0.svg ~ pie-100.svg)
```

Saving changes hot-reloads in dev builds; a changed file hash asks for approval again. Quick syntax check:

```sh
node --check init.js
node --check format.js
```

## License

MIT