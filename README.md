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

保持官方客户端登录。在寻雁的项目材料栏点「聊天记录」，选平台、群聊或私聊、会话显示名和起止日期。客户端只有托盘图标时，寻雁会尝试恢复窗口并核对会话。托盘图标无法唯一识别时，可以从系统托盘打开目标会话的聊天记录窗口。

- **读取并整理**会翻页、核对日期和补齐媒体。逐日覆盖全部核实后才提交给 Codex，覆盖仍有缺口时可查看已读记录。Codex 用量受限时，本批在当前应用进程内保留，可用「继续整理」接续。默认保存为新稿，指定旧稿发生版本变化时会另存。
- **手动读取与导入**可先预览选中的消息，再决定是否提交。缺页可以粘贴或导入可读文本，每条记录先写 `2026-12-24 09:05 张三`，下一行放正文。
- QQ 优先读取 Windows 无障碍控件。微信也先读控件，必要时从已核对的群聊进入「查找聊天内容」，对独立历史窗口做本机 OCR，并尝试按日筛选。客户端版本、日期控件、翻页能力以及媒体是否仍可下载都会影响覆盖范围。两个平台的完整翻页、原生转写和未下载附件取回仍需实机核实。
- 逐日覆盖会标明无消息、有消息但暂无可整理内容、部分覆盖、失败和未知，并显示证据来源。QQ 会批量核对同月灰色日期格。连续页只确认两端日期之间的整日覆盖。 [聊天记录读取流程](docs/chat-reading-workflow.md)

客户端自动读取依赖 [agent-desktop](https://github.com/vercel-labs/agent-desktop)。如果它在其他位置，启动寻雁前可将 `XUNYAN_AGENT_DESKTOP` 设为对应的可执行文件路径。未配置时仍可使用手动导入。可选的离线语音转写需要安装 Faster Whisper 的 Python 环境，可用 `XUNYAN_ASR_PYTHON` 指向其 Python 可执行文件，再在聊天界面启用模型下载。

## Agent 通过 MCP 操作寻雁

寻雁启动时提供本机 MCP 服务。在「设置与连接」登记 `xunyan` 后，Agent 可以通过 MCP 完成项目管理、材料导入和整理、成稿审阅与导出、待办提醒、设置及聊天工作。使用正式安装版登记后，寻雁完全退出时，已登记的 MCP 客户端可在需要时自动启动它。

文件选择类操作可直接传入绝对路径。`createProjectAt` 和 `exportProject` 接收 `directory`，`addFiles` 接收 `paths`，`chatImport`、`chatAttach` 和单稿 `export` 接收 `path`。成稿更新使用当前修订号，导出保留已有文件。

### 聊天批次

Agent 直接传入项目 ID、平台、会话类型、精确显示名和包含首尾的 `YYYY-MM-DD` 起止日期。官方客户端需登录并且桌面可访问。

1. 用 `projects` 确认项目，调用 `chatScan` 并传入 `scope`，先在本机核对会话和日期。需要补齐媒体并已获得授权时，可用 `chatAutoStart` 并传 `media: true`。如只需当前页，可用 `chatBegin`、`chatFind` 和 `chatRead`。
2. 用 `chatAutoStatus` 读取进度、逐日覆盖、失败代码和缺项。纯本机批次用 `chatScanResume` 续读，媒体或整理批次用 `chatAutoResume`。完成后用 `chatPreview` 按 `nextOffset` 分页回读，或用 `chatImageRead` 取出选定消息的暂存图像。
3. 用 `chatRetry` 补读指定日期或消息。用户确认后，用 `chatCheck` 和 `chatSubmit` 提交所选消息。带缺口时传入逐项确认过的 `acceptedGaps`。获准自动生成时可用 `chatAutoStart` 的 `mode: "organize"`。启动后查询状态，通过 `workspace`、`readDraft` 核对结果。
4. 桌面窗口和 MCP 共用每个项目的一份批次。用 `chatPause` 保留断点，用 `chatClear` 清理本批。重开寻雁后，符合原授权和运行条件时会接续已中断的批次。

## 数据与权限

- 项目、成稿和设置保存在本机。启动聊天自动整理时，会授权该批读取、下载、访问公开分享和提交给当前登录的 Codex。客户端原生转文字可能联网。
- 自动批次的聊天原文、下载副本、转写和提炼断点存放在本机受访问权限保护的目录。上次有效进展后保留 7 天，整理结束、手动清理或到期时清除。手动预览的临时聊天批次退出时清理。QQ 和微信自行管理其缓存。
- MCP 接口只监听本机并验证本机连接令牌。Agent 调用整理、替换成稿或移除材料前，按用户授权执行。
- 提交 Issue 时，请使用虚构示例或已脱敏的复现资料。报告聊天读取问题时可附平台、客户端版本、读取方式和缺项类型。

## 从源码运行

推荐 Windows x64、Node.js 24 或更新的受支持版本，以及 npm。先安装依赖，再构建并运行。

```powershell
npm ci
npm run build
npm test
npm start
```

若安装时跳过了 Electron 的下载脚本，可运行 `node node_modules/electron/install.js` 补齐运行时。使用 `npm run dist` 生成 Windows x64 安装包，默认输出到 `outputs/v0.3.11`。打包还使用 Windows PowerShell 和系统 .NET Framework 的 C# 编译器。开发验收可用 `XUNYAN_TEST_HOME` 指定独立的测试资料目录。

## 开源许可

寻雁项目自身的源码和随附文档使用 [MIT 许可证](LICENSE)。Electron、Chromium 和其他依赖沿用各自的许可证，详见 [第三方许可说明](THIRD_PARTY_NOTICES.md)。
