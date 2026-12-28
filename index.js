/**
 * cot-steer：由后台自动触发检查点，同时保留可手动调用的 cot_checkpoint 工具。
 *
 * - 每次模型请求前，pre-step 钩子在后台检查 pending 提醒；有提醒才注入；
 * - 任意工具执行结束后，post-execute 钩子自动把 pending 提醒附在结果后；
 * - 轮次结束兜底继续保留；
 * - cot_checkpoint 工具仍向模型展示，保留原有参数、等待与返回行为，供按需手动调用。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_STEER_TAG = 'user_steer'
const GLOBAL_CONFIG_FILE = path.join(os.homedir(), '.dsh', 'cot-steer.json')
const SECTION_NAME = 'cot-steer:protocol'
const STEER_SOURCE_KIND = 'cot-steer'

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

## 后台自动检查

本会话启用了后台自动检查：宿主会在每次模型请求开始前检查是否有用户提醒；有提醒时会把真实提醒作为用户消息注入下一次请求。你不需要为了检查提醒而主动调用 \`${toolName}\`，不要每步调用它，也不要模拟检查工具调用。没有收到提醒时按原任务继续，不要向用户提及后台检查。

\`${toolName}\` 仍保留在工具列表中，只有确实需要手动调用时（例如用户明确要求你立即检查一次）才使用；它的参数、等待和返回行为保持原样。`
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

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function cloneValue(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value))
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

  /** @type {Map<string, { agent: object, enabled: boolean, pending: { text: string, type: 'redirect' | 'supplement', images?: unknown[] }[], pendingWait?: number, waitCancels: Set<AbortController>, section?: () => void, toolRestriction?: () => void }>} */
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
    const images = items.flatMap(item => Array.isArray(item.images) ? item.images.map(cloneValue) : [])
    return deepFreeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: reminderText(items) }, ...images],
      source: { kind: STEER_SOURCE_KIND, form: 'notice', summary: '任务中途的用户提醒' },
    })
  }

  function sessionOf(agent) {
    const sid = String(agent.id)
    let entry = sessions.get(sid)
    if (entry === undefined) {
      entry = { agent, enabled: false, pending: [], waitCancels: new Set() }
      sessions.set(sid, entry)
      syncToolRestriction(entry)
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
    syncToolRestriction(entry)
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
    unregisterToolRestriction(entry)
    cancelPendingWait(entry)
  })

  // 插件卸载时释放所有等待定时器，并清理注册在 agent 上下文上的提示段。
  ctx.effect(() => () => {
    for (const entry of sessions.values()) {
      unregisterSection(entry)
      unregisterToolRestriction(entry)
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

  function unregisterToolRestriction(entry) {
    if (entry.toolRestriction !== undefined) {
      try { entry.toolRestriction() } catch (error) { console.error('[cot-steer] release tool restriction failed:', error) }
      entry.toolRestriction = undefined
    }
  }

  // DSH 0.4 起 tools.register 不再接受按 when 条件隐藏的第二个参数。
  // 工具只注册一次，再在启用该功能的 agent 上解除对继承工具的 deny 限制。
  function syncToolRestriction(entry) {
    if (globalEnabled && entry.enabled) {
      unregisterToolRestriction(entry)
      return
    }
    if (entry.toolRestriction !== undefined) return
    const target = entry.agent?.ctx
    if (target === undefined || target.tools === undefined || typeof target.tools.restrict !== 'function') {
      console.error('[cot-steer] tool visibility sync failed: session has no scoped tools.restrict')
      return
    }
    try {
      entry.toolRestriction = target.tools.restrict({ deny: [checkpointTool] })
    } catch (error) {
      console.error('[cot-steer] restrict checkpoint tool failed:', error)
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
          name: SECTION_NAME,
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
    syncToolRestriction(entry)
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
    syncToolRestriction(entry)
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
    for (const entry of sessions.values()) {
      syncSection(entry)
      syncToolRestriction(entry)
    }
    return writeGlobalEnabled(globalEnabled)
  }

  // 插件加载时，对已经存在的活跃主会话补做默认启用；子 agent 保持默认关闭。
  for (const agent of ctx.agents.list()) {
    const entry = sessionOf(agent)
    entry.agent = agent
    autoEnable(agent)
    syncToolRestriction(entry)
  }

  // 后台自动检查点：每次模型请求开始前（在所有下游 pre-step 决策确定后）检查
  // 待投递提醒。有提醒才注入；空结果不产生模型可见的工具调用或消息。
  // 如果用户安排了等待，就先在宿主侧等待 30/60 秒；等待被取消时提醒保留。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision === undefined || decision.kind !== 'enter') return decision
    if (payload.signal?.aborted === true) return decision
    const entry = sessions.get(String(payload.agent.id))
    if (entry === undefined || !globalEnabled || entry.enabled !== true) return decision
    if (typeof entry.pendingWait === 'number' && entry.pendingWait > 0) {
      const waitedSeconds = entry.pendingWait
      entry.pendingWait = undefined
      const controller = new AbortController()
      entry.waitCancels.add(controller)
      let reason
      try {
        reason = await timesout(waitedSeconds, payload.signal, controller.signal)
      } finally {
        entry.waitCancels.delete(controller)
      }
      if (reason !== 'elapsed' || payload.signal?.aborted === true) return decision
      if (sessions.get(String(payload.agent.id)) !== entry || !globalEnabled || entry.enabled !== true) return decision
    }
    if (entry.pending.length === 0) return decision
    const items = entry.pending.splice(0)
    let message
    try {
      message = pendingUserMessage(items)
    } catch (error) {
      entry.pending.unshift(...items)
      console.error('[cot-steer] pre-step build reminder failed:', error)
      return decision
    }
    const messages = Array.isArray(decision.messages) ? [...decision.messages] : []
    const contextIndex = messages.findIndex(item => item?.source?.kind === 'runtime-context')
    if (contextIndex >= 0) messages.splice(contextIndex, 0, message)
    else messages.push(message)
    return { ...decision, messages }
  })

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

  // 保留完整的 cot_checkpoint 工具：正常检查由后台完成，模型仍可按需手动调用。
  ctx.tools.register({
    name: checkpointTool,
    description: '检查用户是否在当前任务中途留下了提醒。正常检查已由后台在每次模型请求开始前自动完成，模型无需为了检查提醒而主动调用本工具，也不要每步调用它；只有在确有手动需要时（例如用户明确要求立即检查或使用等待功能）才调用。本工具保留全部功能：可与其它工具同批调用，不会替代、取消或推迟其它工具；如果用户选择了「让模型等待」，本工具会在返回前等待 30 秒或 1 分钟，并在工具结果里显示「等待 30 秒已送达」或「等待 60 秒已送达」；等待期间同批其它工具照常执行。没有提醒时返回空结果，继续原任务，不要向用户提及这次检查；有提醒时按 <user_steer> 处理，处理完后回到原任务继续。手动调用时仍须按参数说明填写 note。',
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
  })

  ctx.commands.register({
    name: commandName,
    description: '开启或关闭当前会话的“在思维链中对话”模式、安排下一次自动检查点的等待，或切换全局开关',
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
        return { kind: 'success', text: `已安排：后台将在下一次自动检查点等待 ${seconds} 秒。` }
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
      description: '为当前任务排队一条用户提醒；可带 redirect（修正方向，优先级高）或 supplement（补充内容），可附图片。提醒会在下一个模型步骤前由后台自动注入（或经工具结果后注入、轮次结束兜底）。',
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
        return { kind: 'success', text: `已排队（${type}${imageNote}），将在下一个模型步骤前由后台自动注入（或经工具结果后注入、轮次结束兜底）。` }
      },
    })
  } else {
    console.error('[cot-steer] steerCommand 与 commandName 相同，注入命令未注册')
  }
}
