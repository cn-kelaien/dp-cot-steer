/**
 * cot-steer 的浏览器半：右侧栏插话面板。
 * 输入原文 → 预览转化结果 → 调用 Host 命令注入思维链。
 */
window.__ModuleLoader__.load({
  id: '@cn-kelaien/dsh-cot-steer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function steerType(text) {
      if (/漏了|忘了|还要|另外|补充|忽略|没考虑/u.test(text)) return 'supplement';
      return 'redirect';
    }

    function convert(text, type) {
      const resolved = type || steerType(text);
      return `<user_steer type="${resolved}">用户提醒我：${text}</user_steer>`;
    }

    function shortSessionId(value) {
      const text = String(value || '');
      return (text.startsWith('session-') ? text.slice(8) : text).slice(0, 8);
    }

    const MAX_IMAGES = 4;
    const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
    const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';

    function mergeStyles(...parts) {
      return Object.assign({}, ...parts);
    }

    // 线框图标：18px、圆角线帽，颜色跟随按钮文字颜色。
    function Icon({ children }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false', style: { display: 'block', flexShrink: 0 },
      }, children);
    }

    function normalizeImageMediaType(file) {
      const declared = file && typeof file.type === 'string' ? file.type.toLowerCase() : '';
      if (declared === 'image/jpg') return 'image/jpeg';
      if (declared === 'image/png' || declared === 'image/jpeg' || declared === 'image/webp' || declared === 'image/gif') {
        return declared;
      }
      const extension = String(file && file.name || '').split('.').pop().toLowerCase();
      if (extension === 'png') return 'image/png';
      if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
      if (extension === 'webp') return 'image/webp';
      if (extension === 'gif') return 'image/gif';
      return undefined;
    }

    function readImageBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
        reader.onload = () => {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.readAsDataURL(file);
      });
    }

    const selectSubagent = state => state && state.subagent;
    const selectSessionList = state => state;

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px', height: '100%', boxSizing: 'border-box', overflow: 'auto', fontSize: '13px' },
      title: { fontWeight: 600, fontSize: '13px' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      textarea: { width: '100%', minHeight: '92px', resize: 'vertical', boxSizing: 'border-box', padding: '8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,.35))', background: 'var(--dsw-alias-background-input, transparent)', color: 'var(--dsw-alias-text-default, inherit)', font: 'inherit', lineHeight: 1.5 },
      preview: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '8px', borderRadius: '8px', background: 'var(--dsw-alias-background-subtle, rgba(127,127,127,.08))', color: 'var(--dsw-alias-text-secondary, inherit)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', lineHeight: 1.5 },
      button: { padding: '5px 12px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,.35))', background: 'var(--dsw-alias-background-button, transparent)', color: 'inherit', cursor: 'pointer', fontSize: '13px' },
      primary: { padding: '6px 14px', borderRadius: '7px', border: '1px solid transparent', background: 'var(--dsw-alias-accent-default, #4f8cff)', color: '#fff', cursor: 'pointer', fontSize: '13px', fontWeight: 500 },
      hint: { color: 'var(--dsw-alias-text-tertiary, rgba(127,127,127,.9))', fontSize: '12px', lineHeight: 1.5 },
      message: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, inherit)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      error: { fontSize: '12px', color: 'var(--dsw-alias-danger-default, #d9534f)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      badge: { fontSize: '12px', padding: '1px 8px', borderRadius: '999px', background: 'var(--dsw-alias-background-subtle, rgba(127,127,127,.1))' },
      target: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,.25))', background: 'var(--dsw-alias-background-subtle, rgba(127,127,127,.08))' },
      imageRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      thumb: { width: '36px', height: '36px', objectFit: 'cover', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,.25))' },
      iconButton: { height: '34px', padding: '0 10px', boxSizing: 'border-box', borderRadius: '8px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px', cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap', fontFamily: 'inherit', fontSize: '13px', fontWeight: 500, lineHeight: '18px', transition: 'background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease' },
      iconLabel: { whiteSpace: 'nowrap', lineHeight: '18px' },
      iconButtonDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      redirectButton: { background: 'var(--dsw-alias-button-elevated-fill, var(--dsw-alias-background-button, #f1f5f9))', color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary, #64748b))', border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-default, rgba(128,128,128,.3)))' },
      redirectButtonHover: { background: 'var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-background-subtle, rgba(127,127,127,.1)))', color: 'var(--dsw-alias-label-primary, var(--dsw-alias-text-default, #0f172a))' },
      supplementButton: { background: '#1D4ED8', color: '#ffffff', border: '1px solid #1D4ED8' },
      supplementButtonHover: { background: '#1E40AF', borderColor: '#1E40AF' },
      pauseButton: { background: 'transparent', color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary, #64748b))', border: '1px solid transparent' },
      pauseButtonHover: { background: 'var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-background-subtle, rgba(127,127,127,.1)))', color: 'var(--dsw-alias-label-primary, var(--dsw-alias-text-default, #0f172a))', borderColor: 'transparent' },
      pauseButtonOpen: { background: 'var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-background-subtle, rgba(127,127,127,.12)))', color: 'var(--dsw-alias-label-primary, var(--dsw-alias-text-default, #0f172a))', border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-default, rgba(128,128,128,.35)))' },
      pauseWrap: { position: 'relative', display: 'inline-flex' },
      pauseMenu: { position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 30, minWidth: '140px', padding: '4px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: '2px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-default, rgba(128,128,128,.3)))', background: 'var(--dsw-alias-bg-layer-3, #ffffff)', color: 'var(--dsw-alias-label-primary, #1f2937)', boxShadow: '0 8px 24px rgba(15, 23, 42, 0.16)' },
      pauseMenuItem: { display: 'flex', alignItems: 'center', width: '100%', padding: '7px 10px', boxSizing: 'border-box', border: 'none', borderRadius: '6px', background: 'transparent', color: 'inherit', cursor: 'pointer', fontFamily: 'inherit', fontSize: '13px', textAlign: 'left', whiteSpace: 'nowrap' },
      pauseMenuItemHover: { background: 'var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-button-ghost-active-hover, rgba(127,127,127,.12)))' },
      diag: { fontSize: '11px', color: 'var(--dsw-alias-text-tertiary, rgba(127,127,127,.8))', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
    };

    function Panel(props) {
      const sessionId = props && props.sessionId;
      const subagent = props.useSession(selectSubagent);
      const sessionList = props.useSessions(selectSessionList);
      const sessionRow = sessionId !== undefined && sessionList && sessionList.byId ? sessionList.byId[sessionId] : undefined;
      const subagentAddress = subagent && subagent.address ? subagent.address : undefined;
      const subagentParentId = subagentAddress
        ? subagentAddress.parentSessionId
        : (sessionRow && sessionRow.origin === 'subagent' ? sessionRow.parentId : undefined);
      const isSubagent = subagentParentId !== undefined;
      const childIdentity = props.useProjection('subagent');
      const defaultEnabled = !isSubagent;
      const storageKey = sessionId !== undefined ? 'dsh.cot-steer.enabled.' + sessionId : undefined;
      const globalStorageKey = 'dsh.cot-steer.global.enabled';
      const [draft, setDraft] = React.useState('');
      const [message, setMessage] = React.useState('');
      const [failed, setFailed] = React.useState(false);
      const [enabled, setEnabled] = React.useState(defaultEnabled);
      const [globalEnabled, setGlobalEnabled] = React.useState(true);
      const [images, setImages] = React.useState([]);
      const imageInputRef = React.useRef(null);
      const [busy, setBusy] = React.useState(false);
      const [hovered, setHovered] = React.useState(null);
      const [waitMenuOpen, setWaitMenuOpen] = React.useState(false);
      const pauseButtonRef = React.useRef(null);
      const pauseMenuRef = React.useRef(null);

      React.useEffect(() => {
        if (sessionId === undefined) return;
        let stored = null;
        try { stored = window.localStorage.getItem(storageKey); } catch (_unreadable) {}
        setEnabled(stored === null ? defaultEnabled : stored === '1');
      }, [sessionId, storageKey, defaultEnabled]);

      React.useEffect(() => {
        let stored = null;
        try { stored = window.localStorage.getItem(globalStorageKey); } catch (_unreadable) {}
        if (stored !== null) setGlobalEnabled(stored === '1');
      }, []);

      // 暂停菜单：点击外部或按 Escape 收起；换会话、忙碌或开关变化时也收起。
      React.useEffect(() => {
        if (!waitMenuOpen) return undefined;
        const onPointerDown = event => {
          const root = pauseMenuRef.current;
          if (root && !root.contains(event.target)) setWaitMenuOpen(false);
        };
        const onKeyDown = event => {
          if (event.key !== 'Escape') return;
          setWaitMenuOpen(false);
          if (pauseButtonRef.current && typeof pauseButtonRef.current.focus === 'function') pauseButtonRef.current.focus();
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [waitMenuOpen]);

      React.useEffect(() => {
        if (busy || !enabled || !globalEnabled) setWaitMenuOpen(false);
      }, [busy, enabled, globalEnabled]);

      React.useEffect(() => {
        setWaitMenuOpen(false);
      }, [sessionId]);

      let targetLabel;
      if (isSubagent) {
        const parentId = subagentParentId;
        const parentRow = sessionList && sessionList.byId ? sessionList.byId[parentId] : undefined;
        const parentTitle = (parentRow && (parentRow.displayTitle || parentRow.title)) || String(parentId);
        const catalog = sessionList && sessionList.projectionsBySession && sessionList.projectionsBySession[parentId]
          ? sessionList.projectionsBySession[parentId].values && sessionList.projectionsBySession[parentId].values.subagentCatalog
          : undefined;
        const entry = Array.isArray(catalog) ? catalog.find(item => item && item.id === sessionId) : undefined;
        const childName = (entry && (entry.name || entry.label))
          || (childIdentity && childIdentity.label)
          || (sessionRow && (sessionRow.displayTitle || sessionRow.title))
          || String(sessionId);
        targetLabel = '会话《' + parentTitle + '》（' + shortSessionId(parentId) + '）→ 子 agent「' + childName + '」';
      } else {
        const title = (sessionRow && (sessionRow.displayTitle || sessionRow.title))
          || (sessionId !== undefined ? String(sessionId) : '未知会话');
        targetLabel = '会话《' + title + '》' + (sessionId !== undefined ? '（' + shortSessionId(sessionId) + '）' : '');
      }
      const targetHint = (isSubagent
        ? '当前是子 agent：默认不继承主会话，需要在这里单独开启；插话只作用于这个子 agent。'
        : '当前是主会话：默认开启；插话只作用于这个会话。')
        + (globalEnabled ? '' : ' 全局已关闭：所有会话暂不生效。');

      const say = React.useCallback((text, isError) => {
        setMessage(String(text == null ? '' : text));
        setFailed(isError === true);
      }, []);

      const run = React.useCallback(async (line, attachments) => {
        if (!sessionId) {
          say('面板没有拿到 sessionId，无法定位当前对话。', true);
          return undefined;
        }
        if (!props.runCommand) {
          say('面板没有连接 Host 命令通道。', true);
          return undefined;
        }
        const result = await props.runCommand(sessionId, line, attachments || []);
        if (!result || result.ok !== true) {
          const detail = result && result.error
            ? (result.error.code ? result.error.code + ': ' : '') + (result.error.message || '')
            : '命令通道没有返回结果';
          say('命令调用失败：' + detail, true);
          return undefined;
        }
        const execution = result.value;
        if (!execution) {
          say('命令没有被 Host 接受（未知命令或参数不合法）。', true);
          return undefined;
        }
        const outcome = execution.result || {};
        say(outcome.text || '', outcome.kind === 'error');
        return execution;
      }, [sessionId, props.runCommand, say]);

      const toggle = React.useCallback(async () => {
        if (busy) return;
        setBusy(true);
        try {
          const next = !enabled;
          const execution = await run('/cot-steer ' + (next ? 'on' : 'off'));
          if (execution && execution.result && execution.result.kind === 'success') {
            setEnabled(next);
            if (storageKey !== undefined) {
              try { window.localStorage.setItem(storageKey, next ? '1' : '0'); } catch (_unwritable) {}
            }
          }
        } catch (error) {
          say('切换失败：' + (error && error.message ? error.message : String(error)), true);
        } finally {
          setBusy(false);
        }
      }, [busy, enabled, run, say, storageKey]);

      const toggleGlobal = React.useCallback(async () => {
        if (busy) return;
        setBusy(true);
        try {
          const next = !globalEnabled;
          const execution = await run('/cot-steer global ' + (next ? 'on' : 'off'));
          if (execution && execution.result && execution.result.kind === 'success') {
            setGlobalEnabled(next);
            try { window.localStorage.setItem(globalStorageKey, next ? '1' : '0'); } catch (_unwritable) {}
          }
        } catch (error) {
          say('全局切换失败：' + (error && error.message ? error.message : String(error)), true);
        } finally {
          setBusy(false);
        }
      }, [busy, globalEnabled, run, say]);

      const onPickImages = React.useCallback(async (event) => {
        const files = Array.from(event.target.files || []);
        event.target.value = '';
        if (files.length === 0) return;
        const accepted = [];
        for (const file of files) {
          if (images.length + accepted.length >= MAX_IMAGES) {
            say('最多附加 ' + MAX_IMAGES + ' 张图片。', true);
            break;
          }
          if (file && typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
            say('单张图片不能超过 5 MB。', true);
            continue;
          }
          const mediaType = normalizeImageMediaType(file);
          if (!mediaType) {
            say('只支持 PNG / JPEG / WebP / GIF 图片。', true);
            continue;
          }
          try {
            const data = await readImageBase64(file);
            accepted.push({
              id: String(Date.now()) + '-' + Math.random().toString(36).slice(2),
              name: (file && file.name) || 'image',
              mediaType,
              data,
            });
          } catch (error) {
            say('读取图片失败：' + (error && error.message ? error.message : String(error)), true);
          }
        }
        if (accepted.length > 0) {
          setImages(previous => [...previous, ...accepted].slice(0, MAX_IMAGES));
        }
      }, [images, say]);

      const send = React.useCallback(async (type) => {
        const text = draft.trim();
        if (!text && images.length === 0) { say('先输入提醒或添加图片。', true); return; }
        if (busy) return;
        setBusy(true);
        try {
          const line = '/steer ' + type + (text ? ' ' + text.replace(/\s+/g, ' ') : '');
          const attachments = images.map(image => ({
            type: 'image', mediaType: image.mediaType, data: image.data, name: image.name,
          }));
          const execution = await run(line, attachments);
          if (execution && execution.result && execution.result.kind === 'success') {
            setDraft('');
            setImages([]);
          }
        } catch (error) {
          say('注入失败：' + (error && error.message ? error.message : String(error)), true);
        } finally {
          setBusy(false);
        }
      }, [busy, draft, images, run, say]);

      const scheduleWait = React.useCallback(async (seconds) => {
        if (busy) return;
        setWaitMenuOpen(false);
        setBusy(true);
        try {
          await run('/cot-steer wait ' + seconds);
        } catch (error) {
          say('安排等待失败：' + (error && error.message ? error.message : String(error)), true);
        } finally {
          setBusy(false);
        }
      }, [busy, run, say]);

      const canSend = draft.trim().length > 0 || images.length > 0;
      const redirectDisabled = busy || !canSend;
      const supplementDisabled = busy || !canSend;
      const waitDisabled = busy || !enabled || !globalEnabled;
      const menuVisible = waitMenuOpen && !waitDisabled;

      return h('div', { style: styles.wrap },
        h('div', { style: styles.target },
          h('div', { style: styles.hint }, '插话目标'),
          h('div', { style: styles.title }, targetLabel),
          h('div', { style: styles.hint }, targetHint),
        ),
        h('div', { style: styles.row },
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: toggleGlobal },
            globalEnabled ? '全局关闭（所有会话）' : '全局开启（所有会话）'),
          h('span', { style: styles.hint }, globalEnabled ? '全局：已开启' : '全局：已关闭（所有会话暂停注入）'),
        ),
        h('div', { style: styles.row },
          h('span', { style: styles.title }, '在思维链中对话'),
          h('span', { style: styles.badge }, enabled ? (globalEnabled ? '已开启' : '已开启（全局关闭）') : '已关闭'),
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: toggle }, enabled ? '关闭' : '开启'),
        ),
        h('div', { style: styles.hint },
          '输入要提醒模型的内容，再选择注入方式。提醒是对当前这轮思考的现场意见，不是新一轮对话；原问题和已有推理继续有效。',
        ),
        h('textarea', {
          style: styles.textarea,
          value: draft,
          placeholder: '例如：等等，我漏了延迟问题，应该先把它纳入考虑。',
          onChange: event => setDraft(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void send('redirect');
            }
          },
        }),
        h('div', { style: styles.row },
          h('button', {
            type: 'button', style: styles.button, disabled: busy,
            onClick: () => { if (imageInputRef.current) imageInputRef.current.click(); },
          }, '添加图片'),
          h('input', {
            ref: imageInputRef,
            type: 'file',
            accept: IMAGE_ACCEPT,
            multiple: true,
            style: { display: 'none' },
            onChange: onPickImages,
          }),
          h('span', { style: styles.hint },
            images.length > 0
              ? '已选 ' + images.length + ' 张图片（最多 ' + MAX_IMAGES + ' 张，单张 ≤5MB）'
              : '可选：最多 ' + MAX_IMAGES + ' 张，单张 ≤5MB'),
        ),
        images.map(image => h('div', { key: image.id, style: styles.imageRow },
          h('img', {
            src: 'data:' + image.mediaType + ';base64,' + image.data,
            alt: image.name,
            style: styles.thumb,
          }),
          h('span', { style: styles.hint }, image.name),
          h('button', {
            type: 'button', style: styles.button, disabled: busy,
            onClick: () => setImages(previous => previous.filter(item => item.id !== image.id)),
          }, '移除'),
        )),
        h('div', { style: styles.hint },
          '图片会作为提醒附件，在下一个模型步骤前由后台自动注入（或经工具结果后注入、轮次结束兜底）。',
        ),
        h('div', { style: styles.row },
          h('span', { style: styles.hint }, '转化预览'),
        ),
        h('div', { style: styles.preview }, draft.trim()
          ? '修正方向：' + convert(draft.trim(), 'redirect')
          : '（等待输入）'),
        h('div', { style: styles.preview }, draft.trim()
          ? '补充内容：' + convert(draft.trim(), 'supplement')
          : ''),
        h('div', { style: styles.row },
          h('button', {
            type: 'button',
            style: mergeStyles(
              styles.iconButton,
              styles.redirectButton,
              hovered === 'redirect' && !redirectDisabled && styles.redirectButtonHover,
              redirectDisabled && styles.iconButtonDisabled,
            ),
            disabled: redirectDisabled,
            title: '修正思考方向（Ctrl/⌘ + Enter）：高优先级，让模型优先转向你指出的方向，但保留不冲突的已有推理',
            'aria-label': '修正思考方向（Ctrl/⌘ + Enter）',
            onClick: () => void send('redirect'),
            onMouseEnter: () => setHovered('redirect'),
            onMouseLeave: () => setHovered(previous => (previous === 'redirect' ? null : previous)),
          }, h(Icon, null,
            h('path', { d: 'M9 14 4 9l5-5' }),
            h('path', { d: 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v3.5' }),
          ), h('span', { style: styles.iconLabel }, '修正思考方向')),
          h('button', {
            type: 'button',
            style: mergeStyles(
              styles.iconButton,
              styles.supplementButton,
              hovered === 'supplement' && !supplementDisabled && styles.supplementButtonHover,
              supplementDisabled && styles.iconButtonDisabled,
            ),
            disabled: supplementDisabled,
            title: '补充内容：与原思考同级，把新信息并入已有推理，不盖过原问题',
            'aria-label': '补充内容',
            onClick: () => void send('supplement'),
            onMouseEnter: () => setHovered('supplement'),
            onMouseLeave: () => setHovered(previous => (previous === 'supplement' ? null : previous)),
          }, h(Icon, null,
            h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
            h('path', { d: 'M12 7v6' }),
            h('path', { d: 'M9 10h6' }),
          ), h('span', { style: styles.iconLabel }, '补充内容')),
          h('div', { ref: pauseMenuRef, style: styles.pauseWrap },
            h('button', {
              ref: pauseButtonRef,
              type: 'button',
              style: mergeStyles(
                styles.iconButton,
                styles.pauseButton,
                (menuVisible || (hovered === 'pause' && !waitDisabled)) && styles.pauseButtonHover,
                menuVisible && styles.pauseButtonOpen,
                waitDisabled && styles.iconButtonDisabled,
              ),
              disabled: waitDisabled,
              title: '让后台等待：在下一次自动检查点等待 30 秒或 1 分钟',
              'aria-label': '让后台等待：选择下一次自动检查点等待 30 秒或 1 分钟',
              'aria-haspopup': 'menu',
              'aria-expanded': menuVisible ? 'true' : 'false',
              onClick: () => setWaitMenuOpen(open => !open),
              onMouseEnter: () => setHovered('pause'),
              onMouseLeave: () => setHovered(previous => (previous === 'pause' ? null : previous)),
            }, h(Icon, null,
              h('path', { d: 'M8.5 5v14', strokeWidth: 2.2 }),
              h('path', { d: 'M15.5 5v14', strokeWidth: 2.2 }),
            ), h('span', { style: styles.iconLabel }, '让模型等待')),
            menuVisible ? h('div', {
              role: 'menu',
              'aria-label': '下一次自动检查点的等待时长',
              style: styles.pauseMenu,
            },
              [30, 60].map(seconds => {
                const key = 'wait-' + seconds;
                return h('button', {
                  key,
                  type: 'button',
                  role: 'menuitem',
                  style: mergeStyles(styles.pauseMenuItem, hovered === key && styles.pauseMenuItemHover),
                  onClick: () => void scheduleWait(seconds),
                  onMouseEnter: () => setHovered(key),
                  onMouseLeave: () => setHovered(previous => (previous === key ? null : previous)),
                }, seconds === 60 ? '等待 1 分钟' : '等待 30 秒');
              }),
            ) : null,
          ),
          h('span', { style: styles.hint }, 'Ctrl/⌘ + Enter = 修正方向'),
        ),
        message ? h('div', { style: failed ? styles.error : styles.message }, message) : null,
      );
    }

    return {
      inject: ['slots', 'sessions', 'remote', 'remote.commands', 'sidebarRightTabs'],
      apply(ctx) {
        const runCommand = async (sessionId, line, attachments) => {
          try {
            if (!ctx.remote || !ctx.remote.commands) {
              return { ok: false, error: { code: 'NO_REMOTE', message: '浏览器端没有 commands Remote 命名空间' } };
            }
            return await ctx.remote.commands.execute(sessionId, line, attachments || []);
          } catch (error) {
            return { ok: false, error: { code: 'THROWN', message: error && error.message ? error.message : String(error) } };
          }
        };

        const PanelWithRunner = props => {
          const merged = Object.assign({}, props, { runCommand });
          return h(Panel, merged);
        };

        if (ctx.sidebarRightTabs) {
          try {
            ctx.sidebarRightTabs.register({
              id: '@cn-kelaien/dsh-cot-steer',
              kind: 'cot-steer',
              title: () => '在思维链中对话',
              guide: [{
                id: 'cot-steer',
                order: 40,
                title: () => '在思维链中对话',
                description: () => '在每次模型请求前由后台自动检查并注入中途提醒；保留 cot_checkpoint 工具供按需手动调用，可安排下一次自动检查点等待 30 秒或 1 分钟',
              }],
            });
          } catch (error) {
            console.error('[cot-steer] register tab type failed:', error);
          }
        }

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: '@cn-kelaien/dsh-cot-steer',
        }, PanelWithRunner));
      },
    };
  },
});
