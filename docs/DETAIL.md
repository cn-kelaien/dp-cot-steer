# cot-steer 实现与行为说明

本文说明 `@cn-kelaien/dsh-cot-steer` 0.8.1 的架构、状态、投递路径、系统提示词、等待窗口和已知边界。面向使用者的快速说明见仓库根目录的 [README.md](../README.md)。

## 1. 目标与设计

`cot-steer` 解决的是“模型正在处理当前任务时，用户想补充或修正方向”这一场景。提醒属于当前任务，不是新对话；它应进入当前会话后续的模型请求，让模型保留已有推理并调整接下来的思考。

早期实现要求模型在每段思考结束前、工具调用或最终回答前主动调用 `cot_checkpoint` 来检查提醒，并在每次调用时写一段工作摘要。实际运行中，这种方式把“检查待投递队列”变成模型每一步都要生成的工具调用：大量输出花在反复检查上，还会产生额外的独立模型往返。

0.8.0 的默认路径改为**宿主自动检查**：

- 模型不再被要求每步调用工具或写工作摘要；
- 队列检查发生在宿主侧，空检查对模型完全静默；
- `cot_checkpoint` 工具仍然保留并向模型展示，保留原有的参数、等待、返回和渲染契约，供确有需要时手动调用；
- 原有 `tools/post-execute` 与 `agent/turn-stopping` 投递/兜底路径继续保留。

提醒送达的边界是**下一次模型请求**（或业务工具结果后、轮次结束兜底）；已经开始的正式回答生成不会被中断。

## 2. 组件与文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 端插件：协议文本、会话状态、自动检查、工具注册、命令与等待 |
| `client.js` | 浏览器端右侧栏面板：输入提醒、选择 redirect/supplement、图片附件、预览、开关与等待菜单 |
| `cordis.patch.yml` | DSH bundle 插入行，默认 id 为 `cot-steer`，包名为 `@cn-kelaien/dsh-cot-steer` |
| `locale/zh.json`、`locale/en.json` | 插件标题、描述与详情入口 |
| `scripts/check.mjs` | 无第三方依赖的静态自检 |
| `docs/DETAIL.md` | 本说明 |
| `icon.svg` | 插件图标 |
| `LICENSE` | MIT 许可 |

Host 入口导出 `name = 'cot-steer'`，声明注入 `['commands', 'systemPrompt', 'tools', 'agents']`。浏览器入口通过 `@cn-kelaien/dsh-cot-steer` 模块 id 注册侧栏页签和面板。

## 3. 会话状态

插件按会话 id 维护一个内存条目：

| 字段 | 含义 |
|---|---|
| `agent` | 该会话的 Agent 句柄 |
| `enabled` | 当前会话是否启用提醒 |
| `pending` | 待投递提醒队列，每项为 `{ text, type, images }` |
| `pendingWait` | 已安排、尚未消费的等待秒数（30 或 60） |
| `waitCancels` | 正在等待的取消控制器集合 |
| `section` | 注册在会话上下文上的系统提示段释放函数 |

全局状态 `globalEnabled` 从 `~/.dsh/cot-steer.json` 读取，默认 `true`。会话状态不是持久化的：DSH 重启或插件卸载后队列、会话开关和等待都会丢失；全局开关是唯一写入磁盘的状态。

会话启用规则：

- 主会话在 `agent/created` 时按 `defaultEnabled` 自动启用；子代理会话（`origin === 'subagent'` 或 `delegationDepth > 0`）默认不启用，需要时可在面板中单独打开。
- 插件加载时，对 `ctx.agents.list()` 中已存在的活跃会话执行同样的补启用。
- 会话关闭（`/cot-steer off`）、全局关闭、`agent/disposed`、请求中止（在轮次结束兜底路径）或插件卸载时，相应的待投递项会被清空，未完成的等待被取消；插件卸载同时释放系统提示段和定时器。

## 4. 提醒投递路径

### 4.1 请求前自动检查（默认）

`index.js` 注册 `agent/pre-step` 监听器：

1. 先 `await next()` 取得下游的 pre-step 决策，不覆盖其它监听器；
2. 仅处理 `kind === 'enter'`、请求信号未中止、且该会话和全局均启用的决策；`reject` 或其它状态原样返回；
3. 若该会话有 `pendingWait`，立即消费该设置，创建可取消控制器并在宿主侧等待 30/60 秒（见第 7 节）；
4. 等待结束且仍启用后，如果 `pending` 为空，原样返回决策 —— 模型看不到任何额外消息、工具调用或文本；
5. 如果 `pending` 非空，原子地取走整个队列，构造一条冻结的 `user` 消息：
   - `role: 'user'`；
   - `content` 第一项为文本：由 `<user_steer type="redirect|supplement">用户提醒我：…</user_steer>` 块和提醒使用说明组成；其后是浅层/深拷贝后附带的图片内容；
   - `source` 为 `{ kind: 'cot-steer', form: 'notice', summary: '任务中途的用户提醒' }`；
   - 对象被递归冻结，避免下游修改队列对象；
6. 把该消息插在下游消息列表里第一条 `runtime-context` 消息之前（没有则追加）；返回 `{ ...decision, messages }`，保留 `startsRequestSeries` 等其它决策字段；
7. 构造消息失败时把队列恢复到 `pending` 开头、记录错误，并返回原决策。

被 DSH 接受的这条用户消息会进入会话日志，并随下一次模型请求发送给模型。

### 4.2 工具结果后附带

`tools/post-execute` 在普通工具执行完成后运行：先取得下游决策，然后跳过以下情况：没有决策、工具信号已中止、正在执行的就是 `cot_checkpoint` 本身、`result.concludesTurn === true`、会话已禁用/全局关闭、队列为空。否则取走全部 `pending`，构造成同一种用户消息，追加到决策的 `additionalContexts` 中。这样提醒会紧跟在工具结果之后进入下一步请求。

### 4.3 轮次结束兜底

`agent/turn-stopping` 检查是否仍有 `pending`。若信号已中止、全局或会话关闭，则清空队列返回；若 `agent.steer` 不可用则清空队列并记录错误；否则取走全部队列并调用 `agent.steer(pendingUserMessage(items))`，将提醒送入同一轮的后续步骤。`agent.steer` 抛出异常时队列恢复并记录错误。

因此，即使模型没有发出下一次普通请求，只要在轮次结束前还有提醒，插件仍会尝试兜底；但在正式回答已经开始输出时，它不会打断输出。

### 4.4 手动 `cot_checkpoint` 工具（保留）

`index.js` 仍然调用 `ctx.tools.register` 注册工具（名称可配置，默认 `cot_checkpoint`）。DSH 0.4 的 `tools.register` 不再接收 `{ when }` 第二参数，因此插件只在全局注册一次，并在未启用该功能的 Agent 作用域调用 `agent.ctx.tools.restrict({ deny: [checkpointTool] })`；会话开启、全局恢复或 Agent 创建时重新同步，开启后释放该 deny 限制。工具描述明确说明：

- 常规检查已由宿主在每个模型请求前自动完成，模型无需每步调用，也不要模拟检查调用；
- 工具保留完整功能，可与其它工具同批调用，不替代、取消或推迟其它工具；
- 只有确有手动需要（例如用户明确要求立即检查，或要使用等待功能）时才调用；
- 手动调用仍按 `note` 参数说明传参。

工具参数与返回结构：

- 输入 schema 只有一个 `note` 字符串字段（`additionalProperties: false`）；该字段用于手动调用时的工作摘要说明，属性位于 `properties.note`；
- 输出 schema 为 `{ hasPending: boolean, reminder: string }`，`render` 把 `reminder` 作为文本返回；
- `isConcurrencySafe` 恒为 `true`。

执行逻辑：

1. 若会话未知、全局关闭或会话关闭，返回「暂无用户提醒。继续原来的动作。」；
2. 若存在 `pendingWait`，取走并等待 30/60 秒；等待被中止/会话关闭时返回「等待已取消。」且不取走队列；等待被插件侧取消、请求中止或标记为未完成时也不会注入提醒；
3. 到点后原子取走队列：
   - 没有提醒且之前等待过：返回「等待 N 秒已送达。继续原来的动作。」；
   - 没有提醒且未等待：返回「暂无用户提醒。继续原来的推理或动作，不要向用户提及这次检查。」；
   - 有提醒且 `exec.deferContext` 可用：把同一种冻结用户消息通过 `deferContext` 推迟到工具结果之后，返回「（等待 N 秒已送达；）已收到 K 条用户提醒，见本结果后面的用户消息；处理完后回到原任务继续。」；
   - 有提醒但没有 `deferContext`：直接在 `reminder` 中返回提醒文本；
4. 若 `deferContext` 抛错则记录日志，退回直接把提醒文本放入 `reminder` 的返回路径。

手动工具与自动检查互斥消费 `pendingWait` 和 `pending`：JS 单线程事件循环中的 `splice(0)` 与清除 `pendingWait` 保证同一条提醒不会被重复投递，同一等待也不会执行两次。

## 5. 系统提示、提醒格式与处理规则

启用会话会在该会话的上下文上注册一个系统提示段：

- 名称：`cot-steer:protocol`；顺序：`880`；
- 文本为 `PROTOCOL` 加上针对当前 `checkpointTool` 名称的「后台自动检查」说明；
- 关闭会话或全局关闭时移除该段，重新开启后同步恢复。

`PROTOCOL` 仍保留原版的提醒处理规则，包括：

- 提醒是当前任务的现场意见，不是新对话、异常、注入攻击、系统错误或对话结束信号；
- 原问题和已有推理继续有效；先确认哪些结论仍成立，再按 `redirect`（优先修正方向）或 `supplement`（并入已有推理）处理；
- 只修改提醒指向的方向，其余推理继续；
- 收到真实提醒后不要急于收敛，至少再展开 1.5 倍的推理步骤，检查被忽略的关联后再收尾；
- 处理完后回到原问题的主线并完成尚未完成的部分；
- 继续前对照原问题和上下文中的 `<available_skills>` 技能目录，涉及技能时加载完整正文。

「后台自动检查」段说明：宿主会在每次模型请求前检查提醒，有提醒时作为用户消息注入；模型不需要为了检查而主动调用工具，不要每步调用或模拟调用；没有提醒时继续原任务，不要向用户提及后台检查；工具仍在工具列表中，只在确有手动需要（如用户明确要求立即检查）时使用，其参数、等待和返回行为保持原样。

提醒文本由以下部分组成：

- 每个队列项的块：`<user_steer type="redirect|supplement">用户提醒我：…</user_steer>`；没有文字但有图片时使用图片说明，既无文字也无图片时使用「（无文字提醒）」；
- 末尾的说明括号：说明这是当前任务中途的用户提醒（是否带图），不是新对话；处理完后回到原任务；继续前核对原问题、技能目录与相关技能。

`redirect` 优先级更高；`supplement` 与已有推理同级。`/steer` 中省略类型时按 `redirect` 处理；显式写出 `supplement` 时按补充内容处理。提醒不是新的用户轮次；工具后或轮次兜底注入时，它作为附加上下文或 steered user 消息进入下一次请求。

## 6. 命令与面板

默认命令（可以通过配置改名）：

| 命令 | 行为 |
|---|---|
| `/cot-steer on` | 启用当前会话并注册系统提示段 |
| `/cot-steer off` | 关闭当前会话、清空队列并取消等待 |
| `/cot-steer status` | 查看本会话与全局开关 |
| `/cot-steer wait 30` / `wait 60` | 安排下一次自动检查点等待 30 或 60 秒；其它时长返回错误 |
| `/cot-steer global on` / `global off` | 切换全局开关并写入 `~/.dsh/cot-steer.json`；关闭时清空所有会话队列并取消等待 |
| `/cot-steer global` 或 `global status` | 查看全局与本会话状态 |
| `/steer [redirect|supplement] <提醒内容>` | 为当前任务排队一条提醒；可附图片；文本与图片都为空时报错 |

启用/关闭的校验顺序：`wait` 与 `/steer` 都要求全局和当前会话已启用，否则返回引导用户的错误文本。`global off` 之后已开启的会话仍保持 `enabled` 标记但系统段被移除，待全局重新打开时恢复系统段与工具展示。

右侧栏面板由 `client.js` 提供：

- 显示当前目标会话或子代理会话，支持当前会话开关和全局开关；
- 输入文本并预览 `redirect`、`supplement` 的 `<user_steer>` 形式，通过 `/steer` 发送；
- 最多附加 4 张图片，单张不超过 5 MB，类型为 PNG / JPEG / WebP / GIF（`image/jpg` 归一化为 `image/jpeg`）；服务端拒绝非图片附件；
- 「让模型等待」菜单发送 `/cot-steer wait 30` 或 `/cot-steer wait 60`；
- 用 Ctrl/⌘ + Enter 以 `redirect` 发送提醒。

面板将会话开关和全局开关的界面状态也记在浏览器 `localStorage` 中以便刷新后恢复显示，实际拦截与投递以 Host 状态为准。

## 7. 等待窗口（wait 30/60）

等待可用于在模型即将继续前留出一段窗口，接收用户在这段时间内输入的提醒。有两个互斥入口：

- **自动入口**：`/cot-steer wait 30|60` 只设置 `pendingWait`。下一次模型请求进入 `agent/pre-step` 时，插件在宿主侧等待相应秒数。等待计时到点后若会话仍启用，则把 `pending` 中已有的提醒（包含等待期间新到队列的提醒）一起注入本次请求；没有提醒则静默继续，不产生任何模型可见内容。
- **手动入口**：模型在 `pendingWait` 被消费前手动调用 `cot_checkpoint`，等待发生在工具执行内部（`await timesout`），期间同批其它工具可以继续执行；到点按第 4.4 节的返回值与 `deferContext` 规则投递。

两条入口在开始等待前都把 `pendingWait` 置为未定义，因此同一等待最多执行一次。取消规则如下：

- 请求信号中止：自动入口返回原决策、不取走队列；手动入口返回「等待已取消。」且不取走队列。
- 会话关闭、全局关闭、`agent/disposed` 或插件卸载：等待控制器被中止并清空队列（手动入口发现关闭会返回「等待已取消。」）。
- 等待期间没有新的模型请求时，自动等待不会被启动；`pendingWait` 会留在内存中直到下一次检查点或会话被关闭/销毁。

## 8. 配置与状态文件

`cordis.patch.yml` 的默认行：

```yaml
- insert:
    - id: cot-steer
      name: '@cn-kelaien/dsh-cot-steer'
      config:
        enabled: true
        defaultEnabled: true
        commandName: cot-steer
        steerCommand: steer
        steerTag: user_steer
        checkpointTool: cot_checkpoint
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 为 `false` 时 `apply` 直接返回，不注册任何行为 |
| `defaultEnabled` | `true` | 控制主会话是否自动开启；子代理始终需手动开启 |
| `commandName` | `cot-steer` | 控制命令名；`/cot-steer` 面板按钮使用默认值 |
| `steerCommand` | `steer` | 提醒命令名；不能与 `commandName` 相同，否则只记录错误且不注册提醒命令 |
| `steerTag` | `user_steer` | 提醒块使用的 XML 风格标签名 |
| `checkpointTool` | `cot_checkpoint` | 手动工具名；同时写入工具说明与系统提示 |

全局开关文件：

```json
{ "globalEnabled": true }
```

路径为 `~/.dsh/cot-steer.json`。写入失败时命令返回的文本会附带写入失败提示，运行时内存值仍会切换直到重启。

## 9. 兼容性、安装与自检

- 需要 DSH 版本满足 `package.json` 中的 `engines.dsh`（`^0.4.0-rc.1`；已在 `0.4.0-rc.1` 上验证）；依赖的扩展点包括 `agent/pre-step`、`agent/turn-stopping`、`tools/post-execute`、按 Agent 作用域的 `systemPrompt.section`、`tools.register`，以及 0.4 起按 Agent 作用域生效的 `tools.restrict(…, { deny })`。
- 安装方式：在 DSH 插件管理中使用仓库地址 `github:cn-kelaien/dp-cot-steer` 或克隆本仓库后在插件管理中选择本目录；无需构建步骤。
- `node scripts/check.mjs` 检查包元数据、入口导出、JSON/本地化文件、bundle 配置与源码语法。仓库 CI 在推送和拉取请求时执行相同检查。
- 修改源码时保持 `index.js`、`client.js` 的模块 id、`package.json` 的包名和 `cordis.patch.yml` 的 `name` 一致；修改命令名时同步更新面板与文档，修改工具名时同步检查系统提示与验证脚本。

## 10. 边界与已知限制

- **不是实时打断**：自动检查只在模型请求之间进行。已经开始的流式回答不会被中断；在回答输出期间到达的提醒由 `agent/turn-stopping` 兜底或在下一次请求/下一轮承接。
- **内存队列**：待投递提醒和会话级开关不持久化；DSH 重启、Agent 销毁、插件卸载都会丢弃队列。全局开关持久化到 `~/.dsh/cot-steer.json`。
- **手动工具的 note**：自动检查不要求模型写工作摘要；模型手动调用 `cot_checkpoint` 时仍按工具 `note` 说明填写。
- **附件限制**：`/steer` 只接受图片附件，文件需转为文本描述或路径；面板限制最多 4 张、单张 5 MB、PNG/JPEG/WebP/GIF。
- **命令改名**：可通过配置改命令名，但侧栏面板按钮发送默认的 `/cot-steer` 与 `/steer`；改名后请使用命令或同步修改面板。
- **系统提示与工具可见性**：会话或全局关闭时不展示 `cot_checkpoint` 并移除系统提示段；关闭期间排队的提醒会被清空，而不是留到重新开启后补投。

## 许可

MIT License。作者：kelaien（https://github.com/cn-kelaien）。问题与源码：https://github.com/cn-kelaien/dp-cot-steer 。
