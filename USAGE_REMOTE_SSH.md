# Codex & AGY Remote Bridge v0.14.0 使用指南（重点：Remote-SSH）

本扩展（ID：`local-dev.codex-agy-remote-bridge`）将上游 `Codex-Remote` v0.13.1 移植到了 **Windows**，并内置双后端切换：**Codex** 与 **Antigravity (AGY)**。

---

## 1. 核心原理：为什么远端服务器什么都不用装？

扩展在 `package.json` 中声明了 `"extensionKind": ["ui"]`，始终运行在**本地 Windows 的 VS Code UI 宿主**上：

```text
本地 Windows（VS Code + 本扩展 + Codex/AGY + 网络代理）
   │
   ├─ 文件读写 / 搜索 / Diff 审批 ──▶ VS Code Remote-SSH 工作区 API (`vscode.workspace.fs` / `WorkspaceEdit`)
   ├─ 命令执行 / Git 工作树 / 快照 ──▶ 远端隐藏集成终端（nonce 校验临时目录回传输出与退出码）
   └─ AI 模型通信 / 鉴权 / 代理   ──▶ 全部走本地 Windows 环境
```

因此**远端 SSH 服务器不需要**：
- 不需要安装 `codex` 或 `agy`
- 不需要配置 OpenAI / Google API Key 或登录态
- 不需要给远端配置翻墙代理

> **AGY 安全隔离说明**：使用 AGY 连接远端时，本地 `agy acp --stdio` 进程在一个空的临时目录启动，只通过本机 `127.0.0.1` 的 Streamable HTTP MCP 暴露 `remote_list` / `remote_read` / `remote_search` / `remote_write` / `remote_run` 五个工具；AGY 自带的本地工具会被权限门禁拒绝，防止误改本地文件。

---

## 2. 安装 / 升级到 v0.14.0

1. 在本地 Windows 终端执行安装（本机 VS Code CLI 在 Scoop 目录）：
   ```powershell
   D:\scoop\apps\vscode\current\bin\code.cmd --install-extension "e:\IT\Project\COdex_remote\dist\codex-agy-remote-bridge-0.14.0.vsix" --force
   ```
   也可以在 VS Code 里按 `Ctrl+Shift+P` → **Extensions: Install from VSIX...** → 选择 `dist/codex-agy-remote-bridge-0.14.0.vsix`。
2. 执行 `Ctrl+Shift+P` → **Developer: Reload Window** 重载窗口。
3. 确保本地 VS Code 已安装官方 **Remote - SSH** 扩展（`ms-vscode-remote.remote-ssh`）。

---

## 3. Remote-SSH 快速上手

1. 按 `Ctrl+Shift+P` → **Remote-SSH: Connect to Host...**，连接你的 Linux 或 Windows SSH 服务器。
2. 在 SSH 窗口中打开远端项目文件夹（需信任工作区）。
3. 点击左侧活动栏的 **Codex & AGY Remote** 图标，打开「项目开发」面板。
4. 在聊天面板顶部确认：
   - **项目路径**：显示当前远端主机与路径。
   - **后端切换**：选择 `Codex` 或 `AGY`（会话开始后该对话锁定后端，想换后端可新建对话）。
5. **先做自检**：在输入框直接发送：
   ```text
   /doctor
   ```
   它会依次检查：
   - 当前后端（`codex` / `agy`）、解析到的本地可执行文件路径与来源（如 `msix` / `path`）
   - 桥接模式与能力集
   - 目标工作区类型（`remote` / `os` / `shell` / `remoteName`）
   - 调用 `remote_list` 读取远端根目录项数
   - 调用 `remote_run` 在远端终端执行环境探测命令并返回退出码与输出
6. **最小功能验证**（建议先用测试目录）：
   - 发送：`请调用 remote_list 列出根目录，仅读取，不执行命令`
   - 发送：`新建 bridge-test.txt 写入 hello，然后运行 pwd`（核对 Diff 审批与远端工作路径）

---

## 4. Linux 远端 vs Windows 远端差异

| 对比项 | Linux Remote-SSH | Windows Remote-SSH |
| --- | --- | --- |
| 默认 Shell | `/bin/bash -ic`（需 GNU coreutils，如 `stdbuf`） | PowerShell（优先 `pwsh.exe`，回退 `powershell.exe` 5.1） |
| 可选 Shell | — | 可切换为 Git Bash（设置 `remoteBridge.windowsShell` = `"git-bash"`） |
| 路径识别 | 自动识别 POSIX 路径 | 自动识别 `/C:/...` 等 Windows 路径 |
| 检查点与版本树 | 远端有 `python3` 时自动启用 `snapshot.py` | 远端有 Python 3 时自动启用 `snapshot.py` |
| 无 Python 3 时 | **自动降级**（提示 `PYTHON_UNAVAILABLE`），仅禁用检查点，不影响聊天、读写和终端执行 | 同左 |
| 终端执行超时 | 单条命令上限 120 秒，超时不自动重试 | 同左 |

> 提醒：如果远端 Linux 没有 `python3`，或远端 Windows 没装 Python 3，不会阻断正常使用，只是无法创建轮末快照和版本树回退。

---

## 5. 关键配置项（写在本地用户 `settings.json`）

所有配置项的 scope 都是 `machine`，只需在**本地 Windows 的 VS Code 用户设置**中配置：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `remoteBridge.provider` | `"codex"` | 新对话默认 AI 后端：`"codex"` 或 `"agy"`（面板顶部也可随时切换） |
| `remoteBridge.codexPath` | `"codex"` | 本地 `codex` 可执行文件路径。Windows 保持默认或留空时自动检测 PATH 与 MSIX 内置版（`OpenAI.Codex`） |
| `remoteBridge.agyPath` | `""` | 本地 `agy` / `antigravity-cli` 可执行文件路径。留空时自动检测 PATH 与 Scoop 安装路径 |
| `remoteBridge.nodePath` | `"node"` | 本地 Node.js 可执行文件路径 |
| `remoteBridge.background` | `false` | 后台保活模式。默认 `false`（直连）；设为 `true` 后关闭窗口可继续生成最多 24 小时（Windows 使用命名管道 `\\.\pipe\cbr-<hex>`） |
| `remoteBridge.windowsShell` | `"powershell"` | Windows 目标工作区的命令 Shell：`"powershell"` 或 `"git-bash"` |
| `remoteBridge.gitBashPath` | `""` | 可选：手动指定 Git Bash 的 `bash.exe` 完整路径（留空自动检测） |
| `remoteBridge.maxParallel` | `3` | 单窗口最大并行任务数（1–12），超出排队 |
| `remoteBridge.checkpoints` | `true` | 每轮保存源码快照（需目标端 Python 3） |
| `remoteBridge.incrementalSnapshots` | `false` | 按元数据复用未变化快照，每 20 次全量扫描（网络挂载建议保持 `false`） |
| `remoteBridge.snapshotLimitMiB` | `0` | 单项目快照对象容量上限（MiB），`0` 表示不限 |

示例配置：

```json
{
  "remoteBridge.provider": "agy",
  "remoteBridge.background": false,
  "remoteBridge.windowsShell": "powershell",
  "remoteBridge.maxParallel": 3
}
```

---

## 6. 常用功能与命令

- **多对话并行**：点击右上角新建对话或从时钟打开历史，可同时在多个对话/项目上跑任务；点 `＋只读` 可在修改代码的同时开只读问答。
- **Git 工作树隔离**：「工作树 ▾」→「新建隔离对话」，在同级目录创建独立 Git 工作树试验多套方案，支持预览补丁并合入原项目。
- **命令面板命令**：
  - `Codex & AGY Remote: 切换项目`（`remoteBridge.switchProject`）
  - `Codex & AGY Remote: 管理检查点`（`remoteBridge.manageCheckpoints`，查看占用或处理断线后的待确认恢复）
- **自检命令**：在聊天框发送 `/doctor`。

---

## 7. 代理与常见排障

1. **AGY 提示 OAuth 刷新失败 / 连接 Google 超时**
   - 本机 Clash 监听在 `127.0.0.1:7897`（如果系统代理未开或终端未设代理），启动 VS Code 的环境需要能继承 `HTTP_PROXY` / `HTTPS_PROXY`（或开启 Clash TUN 模式）。
   - 扩展在启动 AGY 时会自动将 `127.0.0.1,localhost` 写入 `NO_PROXY` / `no_proxy`，确保内置 loopback MCP 通信不被代理拦截。
2. **远端命令找不到工具或环境变量**
   - Linux 远端使用 `/bin/bash -ic` 启动，确保需要的环境变量写在 `~/.bashrc` 中。
   - Windows 远端默认 PowerShell；若要执行 Unix 风格命令，可将 `remoteBridge.windowsShell` 改为 `"git-bash"`。
3. **提示找不到 `codex` 或 `agy`（ENOENT）**
   - 运行 `/doctor` 查看自动检测结果，或在本地用户 `settings.json` 显式填写 `remoteBridge.codexPath` / `remoteBridge.agyPath`。
   - 注意：`agy` 的 Scoop `.shim` 会被自动解析到底层 `antigravity-cli.exe`，通常留空即可。
4. **远端 `git` / `pip` 没走代理**
   - 插件不会自动把本地代理注入远端终端命令；远端网络访问需远端服务器本身具备网络条件。
5. **后台保活模式（`background: true`）**
   - 默认为直连模式（`false`）。如要关闭窗口后继续生成，改为 `true` 并新建会话。
   - 等待审批或新的工具调用仍需要窗口在线才能确认。
6. **SSH 文件系统暂时抖动**
   - 插件在发起工具请求前会等待 Remote-SSH 恢复（最长约 2 分钟）；若仍中断导致检查点有待确认记录，打开命令面板运行 **Codex & AGY Remote: 管理检查点** 处理。
