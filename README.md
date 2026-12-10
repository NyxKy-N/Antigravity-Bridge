# Antigravity Bridge MCP

将 Windows 官方 Gemini 桌面端或网页端（以及 Gemini CLI、Claude Desktop、Cursor 等本地 MCP 客户端）桥接到本机 Antigravity 引擎 `agy` 与 Antigravity IDE 的 MCP 服务器。

## 核心能力

- **混合同步转异步编码执行**：`run_coding_task` 默认先等待最多 20 秒，快任务直接返回结果，长任务自动转入后台并返回 `task_id` 和 `conversation_id`，支持通过 `get_task_status` 轮询和按 `conversation_id` 多轮续接会话。
- **内置 OAuth 2.1 + 静态 Bearer 双鉴权**：完整支持 RFC 9728 / RFC 8414 元数据发现、RFC 7591 动态客户端注册、PKCE `S256`、本地口令保护的浏览器授权页以及静态 Bearer Token。
- **Antigravity Live 无 IDE 实时活动流**：内置深色磨砂玻璃 Workbench 面板，实时呈现思考过程卡片、文件修改胶囊（`xxxx.file +n -n` / `NEW` / `RENAMED` / `DELETED` + 可展开红绿 Diff）、连续只读探索自动折叠以及命令实时流式输出。
- **完整工具套件（33 个工具）**：
  - **直接本地编码与文件操作（100% 消耗 Gemini 额度）**：`fs_list_dir`、`fs_find_files`、`fs_search`、`fs_read_file`、`fs_write_file`、`fs_edit_file`、`fs_multi_edit`、`fs_move_file`、`fs_delete_file`、`run_shell_command`、`open_in_antigravity_ide`、`report_thought`
  - **后台常驻进程托管**：`proc_start`、`proc_read_logs`、`proc_stop`
  - **UI 视觉闭环**：`browser_screenshot`（无头 Chrome/Edge 截图 + 控制台报错收集）
  - **安全快照与 Git 操作**：`checkpoint_create`、`checkpoint_restore`、`git_inspect`、`git_commit`、`git_revert`
  - **Android / ADB 联调与剪贴板**：`adb_devices`、`adb_logcat`、`adb_install`、`adb_screencap`、`clipboard_read`、`clipboard_write`
  - **委托 Antigravity 引擎（可选）**：`run_coding_task`、`get_task_status`、`cancel_task`、`list_tasks`、`list_conversations`、`list_models`
- **双传输与永久域名隧道**：支持 **Tailscale Funnel（免费永久 `ts.net` 域名）**、**Cloudflare Tunnel** 以及标准 `stdio`。

---

## 快速开始（接入 Windows 官方 Gemini）

### 方式 A：使用桌面 GUI 托盘客户端（推荐）

双击运行项目根目录下的 `AntigravityBridgeGUI.exe`（或运行 `.\scripts\build-gui.ps1 -CreateDesktopShortcut` 创建桌面快捷方式）：

- **一键启停与永久域名**：默认支持 **Tailscale Funnel（免费永久 `https://*.ts.net/mcp` 地址，重启电脑不变）**，也可切换 Cloudflare 隧道或仅本地 HTTP 模式。
- **自动联动 Gemini**：默认开启 **检测到 Gemini 打开时自动启动 MCP**，在后台常驻托盘后，只要你打开官方 Gemini 桌面端就会自动启动 MCP 服务；也可点击 **启动并打开 Gemini** 一步到位。
- **开机自启与一键装依赖**：内置 Tailscale / cloudflared 一键安装按钮和开机最小化到托盘选项。

也可以通过命令行配置 Tailscale Funnel：

```powershell
.\scripts\setup-tailscale-funnel.ps1
```

### 方式 B：命令行启动

### 1. 安装依赖并构建

```powershell
pnpm install
pnpm build
```

### 2. 安装 `cloudflared`（仅需一次）

```powershell
.\scripts\install-cloudflared.ps1
```

### 3. 启动 MCP 服务与 HTTPS 隧道

```powershell
.\scripts\start-tunnel.ps1
```

首次启动会自动在 `.data\secrets.json` 生成本地密钥，并在终端打印如下信息：
- **MCP Server URL**：`https://<random-id>.trycloudflare.com/mcp`
- **Admin Passphrase**：用于浏览器授权确认页的本地管理口令
- **Static BearerToken**：供 Gemini CLI 或 HTTP 客户端直接使用的静态令牌

### 4. 在官方 Gemini 中添加自定义应用

1. 打开官方 Gemini（桌面端或 `gemini.google.com`）-> **设置 (Settings)** -> **已关联的应用 (Connected Apps)** -> **自定义应用 (Custom apps)**。
2. 点击 **添加自定义应用 (Add a custom app)**，填入终端输出的 `https://.../mcp`。
3. 浏览器弹出本地授权页面时，输入终端显示的 **Admin Passphrase** 并点击 **Approve**。
   - 如果客户端界面需要手动填写高级 OAuth 字段，也可以使用终端输出的 `OAuth Authorize`、`OAuth Token`、`OAuth Client ID` 和 `OAuth ClientSecret`。
4. 授权完成后，在 Gemini 对话中即可让它直接操作你电脑上的项目，例如：
   > 请使用 Antigravity 在 `D:\my-project` 中创建一个 Express 健康检查接口，完成后在 Antigravity IDE 中打开它。

### 5. 给 Gemini 桌面端导入专属 Skill（一次唤醒，整段对话生效）

项目已在 `skill\` 目录下准备好 `antigravity-coder` 技能包：

- 单文件：`d:\mcp-gemini\skill\antigravity-coder\SKILL.md`
- 压缩包：`d:\mcp-gemini\skill\antigravity-coder.zip`

导入与使用方式：

1. 打开官方 Gemini 桌面端（或 `gemini.google.com`）侧边栏 -> **自定义 (Customize)** -> **技能 (Skills)**。
2. 点击 **导入 / 上传 (Upload / Import)**，选择 `skill\antigravity-coder\SKILL.md` 或 `skill\antigravity-coder.zip`。
3. 之后在新对话的第一句话里输入 `@antigravity-coder` 或 `/antigravity-coder`（并给出项目路径）唤醒一次即可。该 Skill 会指示 Gemini 在整段对话中自动记住 `working_dir` 与 Antigravity `conversation_id`，后续追问无需重复调用 Skill 或重复输入目录。

---

## 切换到永久固定域名（Named Tunnel）

临时隧道每次重启都会更换地址。如果你有 Cloudflare 账号和托管域名，可以绑定固定子域名（例如 `https://ag-mcp.yourdomain.com/mcp`）：

1. 在 Cloudflare Zero Trust 控制台创建一个 Tunnel，将 Public Hostname 指向 `http://127.0.0.1:3847`。
2. 复制 `.env.example` 为 `.env`，填入：
   ```env
   PUBLIC_URL=https://ag-mcp.yourdomain.com
   CLOUDFLARED_TUNNEL_TOKEN=<你的-tunnel-token>
   ```
3. 再次运行 `.\scripts\start-tunnel.ps1` 即可自动走固定隧道。
4. 如需开机自启，可运行：
   ```powershell
   .\scripts\install-autostart.ps1
   ```
   卸载自启任务：
   ```powershell
   .\scripts\install-autostart.ps1 -Uninstall
   ```

---

## 接入本地 `stdio` 客户端（Gemini CLI / Claude Desktop / Cursor）

在对应客户端的 MCP 配置中添加（先确保已运行 `pnpm build`）：

```json
{
  "mcpServers": {
    "antigravity-bridge": {
      "command": "node",
      "args": ["d:\\mcp-gemini\\dist\\index.js", "--transport", "stdio"]
    }
  }
}
```

如果使用 Gemini CLI 连接本地已启动的 HTTP 服务（不经过公网隧道）：

```json
{
  "mcpServers": {
    "antigravity-bridge": {
      "httpUrl": "http://127.0.0.1:3847/mcp",
      "headers": {
        "Authorization": "Bearer <你的-MCP_BEARER_TOKEN>"
      }
    }
  }
}
```

---

## 安全与审计说明

- **默认自由权限**：`run_coding_task` 默认允许访问任意本机目录并以 `--mode auto --dangerously-skip-permissions` 运行，符合“不限目录 + 完全自治”的高自由度模式。
- **可选目录白名单**：如果你后续希望限制只允许访问特定代码根目录，可在 `.env` 中设置 `ALLOWED_ROOTS=D:\projects,D:\work`。
- **操作审计日志**：所有工具调用均以 JSONL 格式追加记录到 `.data\audit.jsonl`（自动脱敏密钥）。
- **重置密钥**：删除 `.data\secrets.json` 和 `.data\oauth-store.json` 后重启服务即可吊销旧令牌并重新生成密钥。
