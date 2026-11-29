# Antigravity Workbench

一个面向 Windows 11 的非官方 Antigravity CLI 网页工作台。在浏览器里直接聊天，需要改文件时再选本地项目。模型、额度和工具来自你自己的 agy 账号。

## 第一次启动

1. 安装 [Node.js](https://nodejs.org/)（24 或更新版本）、[Git for Windows](https://git-scm.com/downloads/win) 和 [Google Antigravity CLI](https://antigravity.google/)。打开 PowerShell，运行 `agy`，按提示登录，确认能对话后退出。
2. 在本仓库页面点 **Code → Download ZIP**，解压到一个你可以写入的文件夹。也可以使用 Git 克隆仓库。
3. 双击解压后的 **start.cmd**。第一次会下载依赖，随后浏览器会打开 [本地工作台](http://localhost:3000)。使用期间保留启动窗口，结束时按 Ctrl+C。

如果已经在项目目录打开 PowerShell，也可以直接运行：

```powershell
.\start.cmd
```

如果提示找不到 agy，重新打开 PowerShell，运行 `agy --version`，确认安装成功且命令可用。首次安装如果在编译 node-pty 时失败，请按 [node-pty 的 Windows 安装说明](https://github.com/microsoft/node-pty#windows) 补齐编译工具，再运行启动器。

## 怎么用

- **聊天**　打开页面直接打字。输入框旁可以选择本机 agy 提供的模型和思考强度。任务进行中可以插话、排队或停止；刷新后从左侧列表继续历史对话。
- **处理文件**　点「打开项目」选择普通文件夹或 Git 仓库。用「规划」查看方案，用「执行」改文件。默认逐项显示 agy 的审批请求。开启「自动」会让工作台代为批准请求。
- **发反馈**　选中聊天正文或代码，点「加批注」。可以跨消息攒几段，编辑完一次发送。输入 @ 引用文件，粘贴截图作为附件。
- **语音输入**　在支持浏览器听写的 Chrome 中，点输入框旁的麦克风，按浏览器提示允许访问麦克风后说话。再点一次结束，检查或修改转写的文字后点发送。浏览器可能把音频交给其在线语音服务；该服务的可用性也会影响听写。
- **输入指令**　输入 / 查看本机支持的操作，或按 Ctrl+K 搜索。右栏显示 agy 报告的剩余额度，输入 `/usage` 可查看完整结果。
- **审查代码**　展开右栏「文件更改」，点文件看差异；撤回前会核对已知的修改。提交和推送使用你本机 Git 的权限。
- **连接工具**　工作台沿用 agy 已配置的 MCP 服务，例如 GitHub 或 Linear。在「连接器」里可检查服务能否列出工具。

可选的 GitHub MCP 启动脚本 `lib/github-mcp.mjs` 供已配置 GitHub CLI 的用户接入。只有显式运行或配置 agy 调用该脚本时，它才会使用本机 gh 登录凭据连接 GitHub 官方 MCP。

其他入口见[功能对照](功能对照.md)。不同 CLI 版本、账号或浏览器可能提供不同选项。

## 数据放在哪里

服务监听本机回环地址。工作台把聊天记录、项目列表和草稿等数据保存在本机的数据库或浏览器存储里。工作台数据库位于项目的 `data` 目录，默认的普通聊天工作目录位于项目同级的 `.antigravity-workbench-chats`。模型请求、授权和工具调用仍会访问相应服务。运行 `start.cmd` 的环境变量（包括代理）会传给 agy。

## 运行测试

```powershell
npm.cmd ci
npm.cmd test
```

项目采用 [MIT 许可证](LICENSE)。
