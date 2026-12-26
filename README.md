# 寻雁 Xunyan

寻雁是一个 Windows 本地信息整理工作台。可以把文字、附件、公开链接和 QQ、微信聊天记录整理成专题资料库、行动清单或可分享稿。成稿以 Markdown 编辑，也支持按条件导出 Word 和 PDF。

## 下载与开始使用

在 [GitHub Releases](https://github.com/Frankie-Charing/xunyan/releases) 下载 Windows x64 候选安装包。升级前请从系统托盘完全退出寻雁。安装程序更新当前用户的应用目录，沿用已有项目和设置。

1. 打开寻雁，新建项目并选择整理模式。
2. 在材料栏添加文字、附件、截图或公开链接，检查提取出的内容。
3. 若需要 AI 整理，请在本机安装并登录 [Codex CLI](https://developers.openai.com/codex/cli/)。默认从 PATH 查找 `codex`，也可在「设置与连接」中指定客户端路径。
4. 在成稿界面编辑或导出结果。行动清单可从「待办」托盘图标查看，完全退出应用后停止后台提醒。

Word 和 PDF 导出需要 Python、`markdown-it-py` 和对应的 Office 组件。Office 文件的正文提取与画面渲染能力不同，画面渲染还取决于本机安装的 Word、WPS 等组件。图片和扫描 PDF 的本机 OCR 使用 Windows 识别语言。

## QQ 和微信聊天整理

在官方客户端打开目标会话。在寻雁的项目材料栏点「聊天记录」，选平台、群聊或私聊、会话显示名和起止日期。

- **读取并整理**会尝试翻页、核对日期、补齐媒体，再提交当前批次给 Codex。默认保存为新稿。指定旧稿时，版本发生变化会另存。尚未核实的日期和媒体缺项会显示在进度或成稿中。
- **手动读取与导入**可先预览选中的消息，再决定是否提交。缺页可以粘贴或导入可读文本，每条记录先写 `2026-12-24 09:05 张三`，下一行放正文。
- QQ 优先读取 Windows 无障碍控件。微信也先读控件，必要时对已核对的窗口做本机 OCR。客户端版本、日期控件、翻页能力以及媒体是否仍可下载都会影响覆盖范围。目前自动翻页、原生转写和未下载附件取回仍待双端实测验收。

客户端自动读取依赖 [agent-desktop](https://github.com/vercel-labs/agent-desktop)。如果它在其他位置，启动寻雁前可将 `XUNYAN_AGENT_DESKTOP` 设为对应的可执行文件路径。未配置时仍可使用手动导入。可选的离线语音转写需要安装 Faster Whisper 的 Python 环境，可用 `XUNYAN_ASR_PYTHON` 指向其 Python 可执行文件，再在聊天界面启用模型下载。

## 数据与权限

- 项目、成稿和设置保存在本机。启动聊天自动整理时，会授权该批读取、下载、访问公开分享和提交给当前登录的 Codex。客户端原生转文字可能联网。
- 寻雁的聊天原文、截图、下载副本和转写按批次暂存，批次结束或应用退出时清理。QQ 和微信自行产生的缓存由对应客户端管理。
- 外部 Codex 对话集成默认关闭。需要时在「设置与连接」打开外部连接并「登记外部工具」，然后在新 Codex 会话使用寻雁 MCP 工具。该接口只监听本机。
- 提交 Issue 时，请使用虚构示例或已脱敏的复现资料。报告聊天读取问题时可附平台、客户端版本、读取方式和缺项类型。

## 从源码运行

推荐 Windows x64、Node.js 24 或更新的受支持版本，以及 npm。先安装依赖，再构建并运行。

```powershell
npm ci
npm run build
npm test
npm start
```

若安装时跳过了 Electron 的下载脚本，可运行 `node node_modules/electron/install.js` 补齐运行时。使用 `npm run dist` 生成 Windows x64 安装包，默认输出到 `outputs/v0.3.0`。打包还使用 Windows PowerShell 和系统 .NET Framework 的 C# 编译器。开发验收可用 `XUNYAN_TEST_HOME` 指定独立的测试资料目录。

## 开源许可

寻雁项目自身的源码和随附文档使用 [MIT 许可证](LICENSE)。Electron、Chromium 和其他依赖沿用各自的许可证，详见 [第三方许可说明](THIRD_PARTY_NOTICES.md)。
