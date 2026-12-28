# 在思维链中对话（cot-steer）

`cot-steer` 是面向 DeepSeek Harness（DSH）的中途提醒插件：当模型正在处理当前任务时，用户可以随时补充或修正一条提醒，插件会把提醒送入当前对话的下一次模型请求，让模型在继续推理时吸收这条信息，而不是把它当作新一轮对话。

当前正式版本：**0.8.1**。从 0.8.0 起，待投递提醒的常规检查由宿主自动完成，模型不再被要求每一步主动调用 `cot_checkpoint`，也不必逐次填写工作摘要；`cot_checkpoint` 工具仍保留在模型可见的工具列表中，确有需要时可以手动调用。0.8.1 适配 DSH 0.4：工具按 Agent 作用域用 `tools.restrict` 控制可见性。

## 功能特性

- **请求前自动检查**：宿主在每次模型请求开始前检查当前会话的待投递提醒。有提醒时才把提醒作为一条 `user` 消息注入；没有提醒时按原请求继续，不追加消息，也不产生工具调用或额外模型请求。
- **保留手动工具**：`cot_checkpoint` 仍然注册并对启用中的会话可见，保留 `note` 参数说明、等待、返回值与并发执行语义，供模型在确有手动需要时使用。
- **多种投递时机**：请求前自动检查；普通工具执行完成后由 `tools/post-execute` 附带提醒；轮次结束前仍有待投递提醒时，通过 `agent/turn-stopping` 兜底送入同轮后续步骤。
- **两种提醒方式**：`redirect` 用于修正方向（优先级更高），`supplement` 用于补充信息（与已有推理同级）；提醒中也可以附图片。
- **等待窗口**：`/cot-steer wait 30` 或 `wait 60` 让宿主在下一次自动检查点等待 30 秒或 1 分钟，以便接收这段窗口内到达的提醒。
- **会话与全局开关**：每个主会话默认开启，子代理会话默认关闭；也可以按会话开关，或通过 `/cot-steer global on|off` 切换全局开关。

## 工作原理简述

1. 用户在面板或聊天命令中写入一条提醒，插件把它放入当前会话的内存队列。
2. 在下一次模型请求前，`agent/pre-step` 钩子检查该队列；若安排了等待则先在宿主侧等待。等待结束且仍启用时，插件把队列中的提醒合并为一条 `user` 消息注入请求，并带上 `<user_steer type="…">` 标记。
3. 如果模型在发出请求前调用了普通业务工具，`tools/post-execute` 会在工具结果后附带待投递提醒；如果模型没有调用工具也没有下一次请求，`agent/turn-stopping` 会用 `agent.steer` 把提醒送入同一轮后续步骤。
4. 提醒只改变当前任务的方向或补充信息，不替换原问题，也不会打断已经开始生成的正式回答。

完整机制、状态机、等待窗口和边界条件见 [docs/DETAIL.md](docs/DETAIL.md)。

## 命令

以下为默认 `cordis.patch.yml` 中的命令名：

- `/cot-steer on|off|status|wait 30|60|global on|global off|global status`
- `/steer [redirect|supplement] <提醒内容>`（可附图片；类型省略时为 `redirect`）

侧栏面板提供相同的操作，并支持最多 4 张图片（PNG / JPEG / WebP / GIF，单张不超过 5 MB）以及「让模型等待」菜单。

## 配置

`cordis.patch.yml` 在安装时插入一行 `cot-steer`，默认配置：

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关；为 `false` 时加载后直接返回 |
| `defaultEnabled` | `true` | 新主会话默认开启；子代理会话仍默认关闭 |
| `commandName` | `cot-steer` | 会话控制命令名 |
| `steerCommand` | `steer` | 提醒注入命令名 |
| `steerTag` | `user_steer` | 提醒在消息文本中使用的标签名 |
| `checkpointTool` | `cot_checkpoint` | 保留给模型的手动检查点工具名 |

全局开关保存在 `~/.dsh/cot-steer.json`（`{ "globalEnabled": boolean }`）；默认开启，文件不存在或不可读时按开启处理。会话级开关、待投递队列与等待窗口位于当前 DSH 进程内存中，DSH 或插件卸载后清空。修改 `commandName` 或 `steerCommand` 后应使用新命令名；内置侧栏面板发送的是默认命令名。

## 安装与更新

- 插件是 DSH 原生 bundle，无需构建：在 DSH 的插件管理中添加仓库地址 `https://github.com/cn-kelaien/dp-cot-steer`（或 Git 安装规格 `github:cn-kelaien/dp-cot-steer`），也可以克隆仓库后在插件管理中选择本目录安装。
- 也可以从 npm 安装：在 DSH 插件管理中添加 npm 包名 `@cn-kelaien/dsh-cot-steer`，或在 DSH profile 目录执行 `pnpm add @cn-kelaien/dsh-cot-steer`（npm 页面：<https://www.npmjs.com/package/@cn-kelaien/dsh-cot-steer>）。
- 包名为 `@cn-kelaien/dsh-cot-steer`，所需 DSH 版本见 `package.json` 的 `engines.dsh`（`^0.4.0-rc.1`；在 DSH `0.4.0-rc.1` 上完成兼容性验证）。
- 更新时通过插件管理从同一来源重新安装即可；本地测试数据与配置文件不会被本插件写入。

## 兼容性与边界

- 自动检查发生在两次模型请求之间，不会中断已经开始的流式回答；在正式回答生成期间到达的提醒由轮次结束兜底或下一次用户请求承接。
- 提醒队列是内存状态，不跨进程重启持久化；全局开关会写入上面的配置文件。
- `/steer` 命令接受的附件仅为图片；文件附件不受支持，请改用文本或文件路径。
- 手动调用 `cot_checkpoint` 时，工具仍要求按 `note` 参数说明填写；正常自动检查不会触发模型生成工具调用或摘要文本。
- `cot_checkpoint` 只注册一次，仅在主会话已开启该功能且全局开关开启时对其可见；其他 Agent 通过各自作用域的 `tools.restrict` 隐藏该工具。
- 全局关闭、会话关闭、会话销毁或插件卸载会清空待投递提醒并取消未完成的等待；自动检查或手动工具执行期间的请求中止会保留队列，轮次结束兜底路径的请求中止则会清空队列。

## 校验与开发

```bash
node scripts/check.mjs
```

该脚本检查包元数据、入口导出、JSON、本地化文件、bundle 配置与源码语法。仓库的 GitHub Actions 工作流也会在推送和拉取请求时执行同样的检查。

发布由 `.github/workflows/publish.yml` 完成：推送 `v*` 标签（如 `v0.8.1`）时，工作流会校验标签与 `package.json` 的 `version` 一致、运行自检，然后执行 `npm publish --access public`。首次使用前需在 GitHub 仓库的 Settings → Secrets and variables → Actions 中添加 `NPM_TOKEN`（npm 访问令牌，需具备本包的发布权限）。

## 包内文件

- `index.js`：Host 端插件，包含协议文本、自动检查、手动工具、工具后与轮次结束兜底、命令和等待逻辑。
- `client.js`：侧栏“在思维链中对话”面板。
- `cordis.patch.yml`：DSH bundle 插件行。
- `locale/*.json`：中文和英文标题、描述元数据。
- `docs/DETAIL.md`：实现与行为说明。
- `scripts/check.mjs`：无依赖自检脚本。
- `icon.svg`、`LICENSE`：图标与 MIT 许可。

## 许可与致谢

MIT License。作者：kelaien（[github.com/cn-kelaien](https://github.com/cn-kelaien)）。项目主页与问题反馈：[github.com/cn-kelaien/dp-cot-steer](https://github.com/cn-kelaien/dp-cot-steer)。
