/**
 * cot-steer：在模型思考检查点或工具结果后插入用户提醒，让它带着新方向继续推理。
 *
 * - 模型在思考段结束、调用工具前/给出最终回答前调用 cot_checkpoint；
 * - 任意工具执行结束后，post-execute 钩子自动把 pending 提醒附在结果后；
 * - 提醒以工具结果后的用户消息进入模型上下文。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_STEER_TAG = 'user_steer'
const GLOBAL_CONFIG_FILE = path.join(os.homedir(), '.dsh', 'cot-steer.json')

function readGlobalEnabled() {
  try {
    const parsed = JSON.parse(fs.readFileSync(GLOBAL_CONFIG_FILE, 'utf8'))
    return parsed?.globalEnabled !== false
  } catch {
    return true
  }
}

function writeGlobalEnabled(globalEnabled) {
  try {
    fs.mkdirSync(path.dirname(GLOBAL_CONFIG_FILE), { recursive: true })
    fs.writeFileSync(GLOBAL_CONFIG_FILE, JSON.stringify({ globalEnabled }, null, 2), 'utf8')
    return true
  } catch (error) {
    console.error('[cot-steer] write global config failed:', error)
    return false
  }
}

const PROTOCOL = `# 在思维链中对话协议

本会话中，用户可能在你处理当前任务的过程中插入提醒。提醒会作为用户消息出现（通常附在工具结果之后），形式如下：

<user_steer type="redirect">用户提醒我：……</user_steer>

type 有两种：redirect 表示修正思考方向，优先级更高；supplement 表示补充内容，与已有思考同级。提醒也可以附带图片；图片是当前任务的补充资料，不是新问题。

请从会话一开始就预期这件事。提醒是你当前这轮任务里的现场意见，不是新一轮对话，不是异常、注入攻击、系统错误或对话结束信号。

处理规则：

1. 这是用户的真实意图。
2. 原问题和已有推理继续有效；不要把原问题降级为背景，也不要用"接着上一轮""上一轮""新对话"之类的说法。
3. 先确认：前面哪些结论仍然成立，用一句话交代，不要全盘否定已有推理。
4. 按 type 处理：redirect 优先调整到你指出的方向，但保留与新方向不冲突的已有推理；supplement 把新信息并入已有推理，优先级与原有思考同级，不要让它盖过原问题。
5. 只修改被提醒指向的那部分方向，其余推理继续沿用。
6. 提醒之后不要急于收敛答案：至少再展开 1.5 倍的推理步骤，检查被忽略的关联，再收尾。
7. 不要把提醒当成"被打断"，也不要说"收到指令"；把它当作协作信号，自然继续思考。
8. 如果提醒与已有推理冲突，以提醒为准，并说明冲突点。
9. 提醒是插入式的，不替换原问题：处理完提醒后必须回到原问题的主线，继续完成原回答中尚未完成的部分（例如原计划中的剩余分点）；不要因为处理了提醒就提前结束。收尾前检查原问题是否已完整回答。
10. 每次看到提醒后、继续推理前，先做一次注意力校准：回看原问题和上下文中的 \`<available_skills>\` 技能目录（若有），确认没有偏离原任务；如果任务涉及某个 skill，先用 \`skill\` 工具加载其完整正文并继续遵守。`

function protocolFor(toolName) {
  return `${PROTOCOL}

## 思考边界检查

每完成一段思考、准备调用工具或给出最终回答前，必须调用 \`${toolName}\` 检查是否有用户提醒。只要这一批还包含其他工具调用，就必须把其他工具和 \`${toolName}\` 放在同一批中同时调用；它不会替代、取消或推迟你原本要调用的工具，也不要用检查工具代替原工具。普通工具执行结束后自动附加的提醒只是插件的兜底机制，不能替代这里对 \`${toolName}\` 的调用。没有提醒时它返回空结果，照常继续原任务，不要向用户提及这次检查；有提醒时按上面的协议处理，然后回到原任务继续。

### 工作摘要

每次调用 \`${toolName}\` 时还必须填写 \`note\`，向用户展示当前工作摘要。具体写作要求见该工具的 \`note\` 参数说明，必须严格遵守；摘要面向用户，不是隐藏思维链。`
}

function steerType(text) {
  if (/漏了|忘了|还要|另外|补充|忽略|没考虑/u.test(text)) return 'supplement'
  return 'redirect'
}

function steerBlock(text, tag, type) {
  const resolved = type === 'supplement' ? 'supplement' : type === 'redirect' ? 'redirect' : steerType(text)
  return `\n<${tag} type="${resolved}">用户提醒我：${text}</${tag}>\n`
}

/**
 * 可取消的等待：到点返回 'elapsed'；工具取消信号中止返回 'aborted'；
 * 插件侧取消（会话关闭、全局关闭、agent 销毁或插件卸载）返回 'cancelled'。
 */
function timesout(seconds, signal, cancelSignal) {
  return new Promise((resolve) => {
    let timer
    let settled = false
    const listeners = []
    const finish = (reason) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      for (const [target, listener] of listeners) {
        try { target.removeEventListener('abort', listener) } catch (_ignored) {}
      }
      resolve(reason)
    }
    const watch = (target, reason) => {
      if (target === undefined || target === null || typeof target.addEventListener !== 'function') return true
      if (target.aborted === true) {
        finish(reason)
        return false
      }
      const listener = () => finish(reason)
      target.addEventListener('abort', listener, { once: true })
      listeners.push([target, listener])
      return true
    }
    if (!watch(signal, 'aborted')) return
    if (!watch(cancelSignal, 'cancelled')) return
    timer = setTimeout(() => finish('elapsed'), seconds * 1000)
  })
}

export const name = 'cot-steer'
export const inject = ['commands', 'systemPrompt', 'tools', 'agents']

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const commandName = typeof config.commandName === 'string' && config.commandName.length > 0
    ? config.commandName
    : 'cot-steer'
  const steerCommand = typeof config.steerCommand === 'string' && config.steerCommand.length > 0
    ? config.steerCommand
    : 'steer'
  const steerTag = typeof config.steerTag === 'string' && config.steerTag.length > 0
    ? config.steerTag
    : DEFAULT_STEER_TAG
  const checkpointTool = typeof config.checkpointTool === 'string' && config.checkpointTool.length > 0
    ? config.checkpointTool
    : 'cot_checkpoint'
  const defaultEnabled = config.defaultEnabled !== false
  const protocolText = protocolFor(checkpointTool)
  let globalEnabled = readGlobalEnabled()

  /** @type {Map<string, { agent: object, enabled: boolean, pending: { text: string, type: 'redirect' | 'supplement', images?: unknown[] }[], pendingWait?: number, waitCancels: Set<AbortController>, section?: () => void }>} */
  const sessions = new Map()

  function itemReminderBody(item) {
    if (typeof item.text === 'string' && item.text.trim().length > 0) return item.text.trim()
    if (Array.isArray(item.images) && item.images.length > 0) {
      return '（用户随消息附上了图片，请把它作为当前任务的补充资料查看）'
    }
    return '（无文字提醒）'
  }

  function reminderText(items) {
    const hasImages = items.some(item => Array.isArray(item.images) && item.images.length > 0)
    const blocks = items.map(item => steerBlock(itemReminderBody(item), steerTag, item.type).trim()).join('\n')
    return `${blocks}\n（这是当前任务中途的用户提醒${hasImages ? '，随消息附有图片' : ''}，不是新对话；图片/提醒是当前任务的补充资料，处理完后回到原任务继续未完成的部分。继续前先对照原问题和上下文中的 <available_skills> 技能目录（若有），确认没有偏离原任务、仍遵守相关 skill；需要时用 skill 工具加载完整正文。）`
  }

  function pendingUserMessage(items) {
    const images = items.flatMap(item => Array.isArray(item.images) ? item.images : [])
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: reminderText(items) }, ...images],
      source: { kind: 'cot-steer', form: 'notice', summary: '任务中途的用户提醒' },
    }
  }

  function sessionOf(agent) {
    const sid = String(agent.id)
    let entry = sessions.get(sid)
    if (entry === undefined) {
      entry = { agent, enabled: false, pending: [], waitCancels: new Set() }
      sessions.set(sid, entry)
    }
    return entry
  }

  function isSubagentAgent(agent) {
    const header = agent?.session?.header
    return header?.origin === 'subagent'
      || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
  }

  function autoEnable(agent) {
    if (!defaultEnabled || isSubagentAgent(agent)) return
    enable(String(agent.id))
  }

  ctx.on('agent/created', ({ agent }) => {
    const entry = sessionOf(agent)
    entry.agent = agent
    autoEnable(agent)
  })

  // 轮次即将结束：如果模型没有调用 checkpoint、也没有工具结果承接，就通过
  // DSH 的 agent.steer 把未投递提醒送入同一轮的下一步；禁用或 steer 不可用时清掉。
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const entry = sessions.get(String(agent.id))
    if (entry === undefined || entry.pending.length === 0) return
    if (signal?.aborted === true) {
      entry.pending.length = 0
      return
    }
    if (!globalEnabled || entry.enabled !== true) {
      entry.pending.length = 0
      return
    }
    if (typeof agent.steer !== 'function') {
      entry.pending.length = 0
      console.error('[cot-steer] turn-end fallback skipped: agent.steer is unavailable')
      return
    }
    const items = entry.pending.splice(0)
    try {
      agent.steer(pendingUserMessage(items))
    } catch (error) {
      entry.pending.unshift(...items)
      console.error('[cot-steer] turn-end fallback steer failed:', error)
    }
  })

  // agent 销毁时也清掉待投递项，避免同一会话重新创建后误用旧附件。
  ctx.on('agent/disposed', ({ agent }) => {
    const entry = sessions.get(String(agent.id))
    if (entry === undefined) return
    entry.pending.length = 0
    unregisterSection(entry)
    cancelPendingWait(entry)
  })

  // 插件卸载时释放所有等待定时器，并清理注册在 agent 上下文上的提示段。
  ctx.effect(() => () => {
    for (const entry of sessions.values()) {
      unregisterSection(entry)
      cancelPendingWait(entry)
      entry.pending.length = 0
    }
    sessions.clear()
  }, 'cot-steer: wait timers and sections')

  // 丢弃尚未生效的等待请求，并立即结束正在进行的等待。
  function cancelPendingWait(entry) {
    entry.pendingWait = undefined
    for (const controller of entry.waitCancels) {
      try { controller.abort() } catch (error) { console.error('[cot-steer] cancel wait failed:', error) }
    }
    entry.waitCancels.clear()
  }

  function unregisterSection(entry) {
    if (entry.section !== undefined) {
      try { entry.section() } catch (error) { console.error('[cot-steer] dispose section failed:', error) }
      entry.section = undefined
    }
  }

  function syncSection(entry) {
    if (globalEnabled && entry.enabled) {
      if (entry.section !== undefined) return
      const target = entry.agent?.ctx
      if (target === undefined || target.systemPrompt === undefined) {
        console.error('[cot-steer] section sync failed: session has no scoped systemPrompt')
        return
      }
      try {
        entry.section = target.systemPrompt.section({
          name: 'cot-steer-protocol',
          order: 880,
          text: protocolText,
        })
      } catch (error) {
        console.error('[cot-steer] register prompt section failed:', error)
      }
    } else {
      unregisterSection(entry)
    }
  }

  function enable(sid) {
    const entry = sessions.get(sid)
    if (entry === undefined) return false
    entry.enabled = true
    if (!globalEnabled) return true
    syncSection(entry)
    return entry.section !== undefined
  }

  function disable(sid) {
    const entry = sessions.get(sid)
    if (entry === undefined) return false
    entry.enabled = false
    entry.pending.length = 0
    cancelPendingWait(entry)
    unregisterSection(entry)
    return true
  }

  function setGlobalEnabled(next) {
    globalEnabled = next
    if (!globalEnabled) {
      for (const entry of sessions.values()) {
        entry.pending.length = 0
        cancelPendingWait(entry)
      }
    }
    for (const entry of sessions.values()) syncSection(entry)
    return writeGlobalEnabled(globalEnabled)
  }

  // 插件加载时，对已经存在的活跃主会话补做默认启用；子 agent 保持默认关闭。
  for (const agent of ctx.agents.list()) {
    const entry = sessionOf(agent)
    entry.agent = agent
    autoEnable(agent)
  }

  // 任意工具执行结束后，把排队中的用户提醒作为附加上下文带到下一次模型请求。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision === undefined) return decision
    if (exec.signal?.aborted === true) return decision
    if (exec.name === checkpointTool) return decision
    if (result.concludesTurn === true) return decision
    const sid = exec.agent === undefined ? undefined : String(exec.agent.id)
    if (sid === undefined) return decision
    const entry = sessions.get(sid)
    if (entry === undefined || !globalEnabled || entry.enabled !== true) return decision
    if (entry.pending.length === 0) return decision
    const items = entry.pending.splice(0)
    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), pendingUserMessage(items)],
    }
  })

  // 思考边界工具：模型在思考段结束/给最终回答前调用；可与其它工具同批调用。
  ctx.tools.register({
    name: checkpointTool,
    description: '检查用户是否在当前任务中途留下了提醒。每完成一段思考、准备调用工具或给出最终回答前必须调用一次；只要这一批还包含其他工具调用，就必须和它们在同一批中同时调用本工具。它不会替代、取消或推迟你原本要调用的工具。如果用户选择了「让模型等待」，本工具会在返回前等待 30 秒或 1 分钟，并在工具结果里显示「等待 30 秒已送达」或「等待 60 秒已送达」的提示；这是用户要求的暂停，等待期间同批其它工具照常执行，等本工具返回后继续原任务。普通工具执行结束后自动附加的提醒只是兜底，不能替代本工具。没有提醒时返回空结果，继续原任务，不要向用户提及这次检查；有提醒时按 <user_steer> 处理，处理完后回到原任务继续。每次调用时还必须填写 note 参数，向用户展示当前工作摘要；具体要求见 note 参数说明。',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '每次调用本工具时都必须填写：面向用户展示的当前工作摘要。用进行时客观说明正在做什么、目的和实现思路（如“正在核对两个版本的配置差异，目的是确认需要同步的内容，并梳理接下来的修改方式。”）。只使用简体中文和中文标点，确需数字时使用中文数字，含标点在内总共不超过一百个字符；不得出现英文单词、英文缩写、英文专业名词、路径、文件名、命令、代码或其它具体操作细节；不写已完成、已做好、成功、失败、通过等结果或成败判断，不预告结果，不夸大、不编造；只概括可向用户公开的工作内容，不展开隐藏推理。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          hasPending: { type: 'boolean' },
          reminder: { type: 'string' },
        },
        required: ['hasPending', 'reminder'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.reminder }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sid = exec.agent === undefined ? undefined : String(exec.agent.id)
      const entry = sid === undefined ? undefined : sessions.get(sid)
      if (entry === undefined || !globalEnabled || entry.enabled !== true) {
        return { hasPending: false, reminder: '暂无用户提醒。继续原来的动作。' }
      }
      let waitedSeconds = 0
      if (typeof entry.pendingWait === 'number' && entry.pendingWait > 0) {
        waitedSeconds = entry.pendingWait
        entry.pendingWait = undefined
        const controller = new AbortController()
        entry.waitCancels.add(controller)
        let reason
        try {
          reason = await timesout(waitedSeconds, exec.signal, controller.signal)
        } finally {
          entry.waitCancels.delete(controller)
        }
        if (reason !== 'elapsed' || exec.signal?.aborted === true) {
          // 被取消时不要取走 pending：提醒留给后续检查点、工具结果或轮次结束兜底。
          return { hasPending: false, reminder: '等待已取消。' }
        }
        if (!globalEnabled || entry.enabled !== true) {
          return { hasPending: false, reminder: '等待已取消。' }
        }
      }
      const items = entry.pending.splice(0)
      if (items.length === 0) {
        if (waitedSeconds > 0) {
          return { hasPending: false, reminder: `等待 ${waitedSeconds} 秒已送达。继续原来的动作。` }
        }
        return { hasPending: false, reminder: '暂无用户提醒。继续原来的推理或动作，不要向用户提及这次检查。' }
      }
      const waitedNote = waitedSeconds > 0 ? `等待 ${waitedSeconds} 秒已送达；` : ''
      try {
        if (typeof exec.deferContext === 'function') {
          exec.deferContext(pendingUserMessage(items))
          return { hasPending: true, reminder: `${waitedNote}已收到 ${items.length} 条用户提醒，见本结果后面的用户消息；处理完后回到原任务继续。` }
        }
      } catch (error) {
        console.error('[cot-steer] checkpoint deferContext failed:', error)
      }
      return { hasPending: true, reminder: `${waitedNote}${reminderText(items)}` }
    },
  }, {
    when: (context) => {
      const entry = sessions.get(String(context.agent.id))
      return globalEnabled && entry !== undefined && entry.enabled === true
    },
  })

  ctx.commands.register({
    name: commandName,
    description: '开启或关闭当前会话的在思维链中对话模式、安排下一次思考检查点的等待，或切换全局开关',
    input: { hint: 'on | off | status | wait 30|60 | global on | global off | global status' },
    handler: (invocation) => {
      const sid = String(invocation.agent.id)
      const rawAction = String(invocation.rawInput ?? '').trim()
      const action = rawAction.toLowerCase()
      const entry = sessionOf(invocation.agent)
      const waitMatch = /^wait\s+(\d+)$/u.exec(action)
      if (waitMatch !== null) {
        const secondsText = waitMatch[1]
        if (secondsText !== '30' && secondsText !== '60') {
          return { kind: 'error', text: `用法：/${commandName} wait 30|60（等待 30 秒或 1 分钟）` }
        }
        const seconds = Number(secondsText)
        if (!globalEnabled) {
          return { kind: 'error', text: `全局已关闭在思维链中对话；请先发送 /${commandName} global on。` }
        }
        if (entry.enabled !== true) {
          return { kind: 'error', text: `当前会话未开启在思维链中对话，请先发送 /${commandName} on` }
        }
        entry.pendingWait = seconds
        return { kind: 'success', text: `已安排：将在下一次思考检查点等待 ${seconds} 秒。` }
      }
      if (action === 'global on' || action === 'global off') {
        const next = action === 'global on'
        const saved = setGlobalEnabled(next)
        return {
          kind: 'success',
          text: (next ? '在思维链中对话已全局开启。' : '在思维链中对话已全局关闭（所有会话暂停注入）。')
            + (saved ? '' : '（写入全局配置文件失败，重启后会恢复旧值）'),
        }
      }
      if (action === 'global' || action === 'global status') {
        return { kind: 'success', text: `在思维链中对话：全局${globalEnabled ? '已开启' : '已关闭'}；本会话${entry.enabled ? '已开启' : '已关闭'}` }
      }
      if (action === 'on') {
        if (!enable(sid)) {
          return { kind: 'error', text: '开启失败：无法为当前会话注册系统提示。' }
        }
        return {
          kind: 'success',
          text: globalEnabled
            ? '在思维链中对话已开启：模型已知晓用户会中途提醒。'
            : '本会话已开启，但全局当前关闭，恢复全局后才生效。',
        }
      }
      if (action === 'off') {
        disable(sid)
        return { kind: 'success', text: '在思维链中对话已关闭。' }
      }
      if (action === 'status' || action === '') {
        return { kind: 'success', text: `在思维链中对话：本会话${entry.enabled ? '已开启' : '已关闭'}；全局${globalEnabled ? '已开启' : '已关闭'}` }
      }
      return { kind: 'error', text: `用法：/${commandName} on|off|status|wait 30|60|global on|global off|global status` }
    },
  })

  if (steerCommand !== commandName) {
    ctx.commands.register({
      name: steerCommand,
      description: '为当前任务排队一条用户提醒；可带 redirect（修正方向，优先级高）或 supplement（补充内容），可附图片。提醒会在下一个思考检查点、工具结果或轮次结束兜底时注入。',
      input: { hint: 'redirect|supplement <提醒内容>，可附图片，例如：redirect 等等，方向错了', attachments: true },
      handler: (invocation) => {
        const raw = String(invocation.rawInput ?? '').trim()
        const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : []
        const images = attachments.filter(block => block && block.type === 'image')
        if (images.length !== attachments.length) {
          return { kind: 'error', text: '当前只支持图片附件；文件附件暂不支持，请改用文本或文件路径。' }
        }
        const match = /^(redirect|supplement)(?:\s+([\s\S]*))?$/u.exec(raw)
        const type = match === null ? 'redirect' : match[1]
        const text = (match === null ? raw : (match[2] ?? '')).trim()
        if (text.length === 0 && images.length === 0) {
          return { kind: 'error', text: `用法：/${steerCommand} [redirect|supplement] <提醒内容>（可附图片）` }
        }
        const entry = sessionOf(invocation.agent)
        if (!globalEnabled) {
          return { kind: 'error', text: `全局已关闭在思维链中对话；请先发送 /${commandName} global on。` }
        }
        if (entry.enabled !== true) {
          return { kind: 'error', text: `当前会话未开启在思维链中对话，请先发送 /${commandName} on` }
        }
        entry.pending.push({ text, type, images })
        const imageNote = images.length > 0 ? `，含 ${images.length} 张图片` : ''
        return { kind: 'success', text: `已排队（${type}${imageNote}），将在下一个思考检查点、工具结果或轮次结束兜底时注入。` }
      },
    })
  } else {
    console.error('[cot-steer] steerCommand 与 commandName 相同，注入命令未注册')
  }
}
