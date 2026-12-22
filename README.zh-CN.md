# LCEDA Pro Workbench

[English](README.md) | 简体中文

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/Antigravity-MCP%20App-0E6E52.svg)](plugin.json)

面向 **Google Antigravity** 的 **嘉立创EDA专业版（JLCEDA Pro / `lceda-pro`）与 EasyEDA Pro（`easyeda-pro`）** 可视化 PCB / 原理图工作台插件。内嵌 [`easyeda-viewer`](https://github.com/easyeda/easyeda-viewer)（`v0.7.17`，Apache-2.0）离线渲染引擎，并安全桥接本地官方桌面端 CLI。

在 Antigravity 侧边栏直接打开 `.eprj3` / `.epro2` 工程，在画布上框选或批注器件；AI 代理读取你的批注与选中器件后，通过官方 CLI 安全修改工程、执行 DRC，并自动刷新侧边栏高亮受影响的器件。全程本地离线运行，零外部网络请求。

## 架构概览

```mermaid
flowchart LR
  User["用户（Antigravity 侧边栏）"]
  Agent["Antigravity 代理"]
  Pane["MCP App 画布 (ui://lceda-workbench/app.html)"]
  Server["MCP 服务器 (server/index.mjs)"]
  Store["批注与选中状态 (PLUGIN_DATA)"]
  FS["本地工程 (.eprj3 / .epro2)"]
  CLI["lceda-pro / easyeda-pro CLI"]

  User <-->|"浏览、选中、批注"| Pane
  User <-->|"审阅与确认修改"| Agent
  Agent <-->|"4 个模型可见工具"| Server
  Pane <-->|"9 个仅应用工具 + 分片 gzip"| Server
  Server <-->|"原子 JSON 写入"| Store
  Server -->|"安全扫描与打包"| FS
  Server -->|"execFile 白名单动作"| CLI
  Agent -->|"Source API 修改、保存与 DRC"| CLI
  CLI <-->|"会话安全同步"| FS
```

## 核心特性

- **单文件离线矢量画布：** 内嵌 `easyeda-viewer`（`v0.7.17`）与 LeaferJS，构建为自包含 `ui/dist/index.html`（`< 5 MiB`），采用严格默认 CSP（并附带独立浏览器预览 `<meta>` CSP），零外部 CDN/网络请求。
- **多格式工程加载：** 支持 `.eprj3` 目录、`.epro2`、`.zip`、`.esch2`、`.epcb2`、`.epan2`、`.esym2` 与 `.elibz2`，通过 gzip 分片传输（每片原始数据 `<= 384 KiB`）。
- **画布批注与选中同步：** 兼容 `schemaVersion: 1`（`group`: `"schematic" | "pcb"`）的文字 / 矩形 / 圆形批注（含 `pending` / `resolved` 状态与回复线程），并与当前选中器件信息一并原子持久化至 `${PLUGIN_DATA}/annotations/`。
- **人机协作闭环：** 代理打开工作台 → 读取待处理批注与选中器件 → 通过官方 CLI 安全修改并运行 DRC → 调用 `workbench_focus_components`（或 `open_workbench`，`reload: true`）实时刷新并高亮改动器件。
- **安全 CLI 桥接：** 自动探测 `lceda-pro` / `easyeda-pro` 安装、桥接状态及运行模式（`ONLINE` / `HALF_OFFLINE` / `OFFLINE`），支持严格白名单动作（`drc`、`export_bom`、`export_gerber`、`export_netlist`、`export_png`、`open_in_client`、`validate_file`、`switch_mode`、`update_component_attr`）。
- **精简运行时安装：** 浏览器端依赖（`@modelcontextprotocol/ext-apps`、`fflate`、`leafer-ui`）作为构建期 `devDependencies` 编译进 `ui/dist/index.html`；安装到插件目录时仅需安装 `@modelcontextprotocol/sdk` 与 `zod`（`^4.6.6`）。
- **画布图像导出：** 支持将视图导出为 `.png` 或 `.svg`（`<= 15 MiB`），保存至 `<projectDir>/exports/` 或 `${PLUGIN_DATA}/exports/`。

## 环境要求

- 支持 MCP App 插件的 **Google Antigravity** 桌面端。
- **Node.js `>= 20.0.0`**（附带 `npm`）。
- **嘉立创EDA专业版（`lceda-pro`）或 EasyEDA Pro（`easyeda-pro`）桌面客户端：**
  - 仅进行可视化浏览与画布批注时，无需安装或启动桌面客户端 CLI。
  - 使用 CLI 自动化动作需桌面专业版 **`>= 4.1.70`**。
  - 推荐 **`4.1.118+` / `4.1.128`**，以获得完整的异步 Source API 与等待屏障支持。

## 安装指南

从新克隆的仓库一键构建并安装至 `~/.gemini/config/plugins/lceda-workbench`（若缺少 `node_modules` 会自动安装构建依赖、构建 `ui/dist/index.html`、以 `--ignore-scripts` 安装精简生产依赖，并验证 MCP 服务器可正常启动）：

```bash
git clone https://github.com/CarbonAnime/agy-lceda-workbench.git
cd agy-lceda-workbench
node scripts/install.mjs --build
```

也可以分步执行构建与安装：

```bash
npm ci
npm run build:ui
node scripts/install.mjs
```

### 安装脚本参数

```text
node scripts/install.mjs [--target=<dir>] [--build] [--link-deps] [--skip-npm] [--help]
```

- `--target=<dir>` — 指定自定义插件安装目录（默认 `~/.gemini/config/plugins/lceda-workbench`；自动拒绝符号链接目标、仓库内路径、主目录根路径、Windows UNC 路径及系统目录）。
- `--build` — 若仓库缺少 `node_modules` 则先运行 `npm ci`，再执行 `npm run build:ui` 后复制运行时文件。
- `--link-deps` — 使用符号链接（POSIX）或目录联接（Windows）挂载仓库 `node_modules`，跳过 `npm ci --omit=dev --ignore-scripts`。
- `--skip-npm` — 仅复制运行时文件，跳过安装生产依赖与实时服务器启动校验。

脚本**仅复制运行时文件**（`plugin.json`、`mcp_config.json`、`package.json`、`package-lock.json`、`LICENSE`、`NOTICE`、`README*.md`、`assets/`、`skills/`、`rules/`、`server/`、`ui/dist/index.html`），不会复制 `.git`、`tests/`、`vendor/` 或 `ui/src/`。除非指定 `--skip-npm`，安装结束后会自动拉起目标目录的 MCP 服务器，完成 `initialize` 与 `ui://lceda-workbench/app.html` 读取验证。

安装完成后，在 Antigravity 中打开 `[lceda-workbench](customization://lceda-workbench)` 确认插件已启用。若界面缓存尚未显示新目录，请刷新或重启 Antigravity 桌面客户端。

### 推荐起步提示词

- `打开 LCEDA 工作台并列出我最近的 PCB / 原理图工程`
- `读取当前工程的画布批注与选中器件，给出修改方案`
- `运行 DRC 检查，并在侧边栏刷新高亮受影响的器件`

## MCP 工具清单

UI 资源：`ui://lceda-workbench/app.html`（`text/html;profile=mcp-app`，`prefersBorder: false`）。
`mcp_config.json` 中的服务键为 `workbench`（在 Antigravity 中的命名空间为 `lceda-workbench_workbench`）。

### 模型与界面均可见工具（4 个）

| 工具名 | 用途 |
| --- | --- |
| `open_workbench` | 声明 `aux_pane`（`hideFloatingComposer: true`）与 `global` 入口。打开或刷新侧边栏工作台（支持可选参数 `projectPath`、`docType`、`highlightDesignators`、`notice`、`reload`，也支持 `{}`，响应 `< 128 KiB`）。 |
| `workbench_list_projects` | 扫描已配置的工程根目录（及可选临时扫描的 `extraDir`），返回裁剪后的工程列表（`< 128 KiB`）与 `CliStatus`。 |
| `workbench_get_annotations` | 读取已保存的画布批注（`statusFilter`: `"all" \| "pending" \| "resolved"`）及最新选中器件信息（安全上限 `< 512 KiB`，超限时附带 `truncated` 标记）。 |
| `workbench_focus_components` | 向已打开的工作台推送重载与器件高亮更新（全部参数均为可选，调用 `{}` 返回默认视图；不重复注册 `+` 菜单入口；传入 `projectPath` 时 `reload` 默认为 `true`）。 |

### 仅应用内部可见工具（9 个）

| 工具名 | 用途 |
| --- | --- |
| `app_list_projects` | 为界面刷新工程列表、最近路径、根目录与 CLI 状态。 |
| `app_load_project_meta` | 打包并 gzip 压缩工程文件、计算指纹并写入分片缓存。 |
| `app_load_project_chunk` | 向前端按片传输压缩数据（每片原始大小 `<= 384 KiB` / base64 `<= 512 KiB`）。 |
| `app_check_project_changed` | 校验磁盘工程指纹与当前已加载版本是否一致。 |
| `app_save_annotations` | 校验 `projectPath` 与逐条批注结构，原子保存 `AnnotationSnapshot`（`<= 768 KiB`）。 |
| `app_save_selection` | 校验 `projectPath` 并持久化最新选中器件信息（`SelectionInfo`）。 |
| `app_cli_status` | 查询检测到的 CLI 版本、桥接连通性与运行模式。 |
| `app_cli_action` | 执行白名单 CLI 动作（`drc`、`export_bom`、`export_gerber`、`export_netlist`、`export_png`、`open_in_client`、`validate_file`、`switch_mode`、`update_component_attr`）。 |
| `app_export_canvas_image` | 将安全校验后的 `.png` 或 `.svg` 快照（`<= 15 MiB`）保存至 `exports/`。 |

### 服务器启动参数

支持 `--data-dir=<path>`（默认 `~/.gemini/antigravity/plugin_data/lceda-workbench`）、`--html=<path>`（环境变量 `LCEDA_WORKBENCH_APP_HTML`）、`--project-roots=<p1;p2>`（环境变量 `LCEDA_WORKBENCH_PROJECT_ROOTS`）与 `--cli-path=<path>`（环境变量 `LCEDA_WORKBENCH_CLI_PATH`）。

## 安全模型

- **零 Shell 拼接：** CLI 调用仅使用 `execFile` 参数数组（`shell: false`），绝不使用 `exec`、`cmd.exe` 或拼接 Shell 命令字符串；`scripts/install.mjs` 直接定位 `npm-cli.js` 并使用 `--ignore-scripts` 安装运行时依赖。
- **白名单动作与固定模板：** `app_cli_action` 仅执行经过审计的固定 JS 模板，用户参数仅通过 `--args` JSON 传入。
- **会话安全：** 桥接创建的无头会话总在 `finally` 中销毁，绝不关闭或中断 `origin: "user"` 用户会话。
- **路径边界限制：** 经 `fs.realpathSync` 规范化并防范路径穿越、符号链接逃逸与 Windows UNC/设备路径，仅允许访问配置的 `APP_PROJECT_DIR`、`--project-roots` 或用户显式打开的工程路径，拒绝系统目录、敏感点目录（`.ssh`、`.aws`、`.gnupg`、`.gemini/config`）及敏感文件（`.env*`、`*.pem`、`*.key` 等）；导出目录创建后再次校验真实路径边界。
- **资源与 CSP 限制：** 工程解压上限 `64 MiB`、`.eprj3` 文件数上限 `500`、持久化批注上限 `768 KiB`、导出图片上限 `15 MiB`；默认严格 CSP 禁止任何外部 `connectDomains`、`resourceDomains` 与 `frameDomains`，并附带等效独立预览 `<meta>` CSP。

## 已知局限

- **只读画布 + CLI 混合工作流：** 嵌入式画布用于浏览、选中与批注，不直接编辑铜箔或原理图几何数据。实际改动通过「画布批注 → 代理调用 CLI 修改 → 工作台刷新高亮」闭环完成。
- **复杂交互操作仍需桌面端：** 手工布线、铺铜微调、推挤布局与 3D 检查建议通过 `open_in_client` 在嘉立创EDA专业版 / EasyEDA Pro 桌面客户端中完成。
- **版本限制：** 浏览器版 EasyEDA 无 CLI；旧版标准版（6.x `lceda.exe` / `easyeda.exe`）不支持 CLI。
- **CLI 版本差异：** 命令与 Source API 会随客户端版本演进，实际调用前请以本机客户端的 `--help` 与渐进式 `doc` 查询结果为准。

## 开发与验证

```bash
npm run check:server   # 校验服务器模块语法
npm run build:ui       # 类型检查并构建 ui/dist/index.html
npm test               # 运行 node --test 测试套件
```

## 开源协议与致谢

本项目采用 [Apache License 2.0](LICENSE) 许可。第三方开源致谢详见 [NOTICE](NOTICE)，包括 `easyeda/easyeda-viewer`（`v0.7.17`，Apache-2.0，原始协议保留于 `vendor/easyeda-viewer/LICENSE` 并在运行时编译进 `ui/dist/index.html`）、LeaferJS、fflate、`@modelcontextprotocol/ext-apps`、`@modelcontextprotocol/sdk`、`zod` 以及内联 Lucide / Feather SVG 图标。

EasyEDA、JLCEDA 与嘉立创EDA 为各自权利人的商标或产品名称。本项目为独立社区集成，与嘉立创或 EasyEDA 官方无隶属或背书关系。
