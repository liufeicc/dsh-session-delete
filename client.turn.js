/**
 * 「删除本轮对话」的客户端代码块。
 *
 * 入口 `client.js` 用 `require.async('./client.turn.js')` 加载本块，并把入口里的
 * 样式类名表、垃圾桶图标和快照 store 传进来。拆块是为了让入口保持在 800 行以内
 * （AGENTS.md 的源文件长度规范），功能上与入口原属同一个插件。
 *
 * 读取轮次选择的桥 `window.__dshTurnRailBridge` 由 `dsh-split-workspaces` 建立、
 * 由 `patches/dsh-turnrail-bridge` 给平台 ChatView 打的补丁发布；没有桥时按钮
 * 退化为「删除最新一轮」，主对话里的行为不变。
 *
 * @module @local/dsh-session-delete/client.turn
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete/client.turn.js',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React;
    const h = React.createElement;

    /** 中英文案（由入口在注册词典前合并进自己的词典对象）。 */
    const zh = {
      'turnDelete.button': '删除本轮对话',
      'turnDelete.selectedButton': '删除所选轮次（第 {n} 次对话）',
      'turnDelete.selectedButtonNoIndex': '删除所选轮次',
      'turnDelete.title.latest': '删除本轮对话',
      'turnDelete.title.selected': '删除所选轮次',
      'turnDelete.desc.latest': '删除最新一轮对话（第 {n} 次，共 {total} 次）的提问、回答和工具过程？',
      'turnDelete.desc.latestPlain': '删除最新一轮对话的提问、回答和工具过程？',
      'turnDelete.desc.selected': '删除第 {n} 次对话（“{prompt}”）的提问、回答和工具过程？',
      'turnDelete.desc.selectedNoPrompt': '删除第 {n} 次对话的提问、回答和工具过程？',
      'turnDelete.desc.selectedUnknown': '删除所选轮次对话的提问、回答和工具过程？',
      'turnDelete.note': '这一轮会从会话历史和模型记忆中移除，其它轮次保留并依次前移；会话 id 和标题不变。此操作不可恢复。',
      'turnDelete.confirm': '删除',
      'turnDelete.busy': '正在删除…',
      'turnDelete.stopAndDelete': '停止并删除',
      'turnDelete.stopping': '正在停止…',
      'turnDelete.failed': '删除本轮失败',
      'turnDelete.notMounted': '删除功能还没准备好，请刷新页面后再试。',
      'turnDelete.reason.missing': '找不到这一轮对话（可能已经被删除）。',
      'turnDelete.reason.open': '这一轮还没有结束，等它停下来再试。',
      'turnDelete.reason.subagent': '子代理会话不支持删除轮次。',
      'turnDelete.reason.invalid': '轮次标识无效。',
    };

    const en = {
      'turnDelete.button': 'Delete this turn',
      'turnDelete.selectedButton': 'Delete selected turn ({n})',
      'turnDelete.selectedButtonNoIndex': 'Delete selected turn',
      'turnDelete.title.latest': 'Delete this turn',
      'turnDelete.title.selected': 'Delete selected turn',
      'turnDelete.desc.latest': 'Delete the latest turn ({n} of {total}) — its prompt, answer, and tool process?',
      'turnDelete.desc.latestPlain': 'Delete the latest turn — its prompt, answer, and tool process?',
      'turnDelete.desc.selected': 'Delete turn {n} (“{prompt}”) — its prompt, answer, and tool process?',
      'turnDelete.desc.selectedNoPrompt': 'Delete turn {n} — its prompt, answer, and tool process?',
      'turnDelete.desc.selectedUnknown': 'Delete the selected turn — its prompt, answer, and tool process?',
      'turnDelete.note': 'This turn is removed from the conversation history and model memory; other turns stay and shift up. The session id and title are unchanged. This cannot be undone.',
      'turnDelete.confirm': 'Delete',
      'turnDelete.busy': 'Deleting…',
      'turnDelete.stopAndDelete': 'Stop and delete',
      'turnDelete.stopping': 'Stopping…',
      'turnDelete.failed': 'Deleting this turn failed',
      'turnDelete.notMounted': 'Deletion is not ready yet — reload the page and try again.',
      'turnDelete.reason.missing': 'That turn cannot be found (it may already be deleted).',
      'turnDelete.reason.open': 'That turn has not finished yet; wait for it to stop and try again.',
      'turnDelete.reason.subagent': 'Subagent sessions do not support deleting turns.',
      'turnDelete.reason.invalid': 'The turn identifier is invalid.',
    };

    /**
     * 构造本轮删除按钮与确认框。
     * @param options - 入口提供的样式类名表与垃圾桶图标组件。
     * @returns `{ TurnDeleteButton, TurnActionDialog }`。
     */
    function createTurnActions({ css, TrashIcon }) {
    /**
     * 读平铺窗格轮次栏（`window.__dshTurnRailBridge`）的当前状态。
     *
     * 只把「窗格正在显示（isPane）」时的选择当作选中：同一个会话在主对话里
     * 可能保留旧的轮次栏选择状态，但主对话没有卡片可选，此时应删最新一轮。
     */
    function readTurnRail(sessionId) {
      const bridge = typeof window === 'undefined' ? undefined : window.__dshTurnRailBridge;
      if (bridge === undefined || bridge === null || typeof bridge.isPane !== 'function'
        || bridge.isPane(sessionId) !== true) {
        return { selected: undefined, items: [] };
      }
      const selected = typeof bridge.getSelected === 'function' ? bridge.getSelected(sessionId) : undefined;
      const api = typeof bridge.get === 'function' ? bridge.get(sessionId) : undefined;
      return { selected, items: Array.isArray(api?.items) ? api.items : [] };
    }

    /** 订阅轮次栏变化；桥晚于按钮创建时也能在出现后接管。 */
    function useTurnRail(sessionId) {
      const [, bump] = useState(0);
      useEffect(() => {
        if (typeof window === 'undefined') return undefined;
        let unsubscribe = () => {};
        const bind = () => {
          unsubscribe();
          const bridge = window.__dshTurnRailBridge;
          if (bridge !== undefined && bridge !== null && typeof bridge.subscribe === 'function') {
            unsubscribe = bridge.subscribe(() => bump((value) => value + 1));
          }
          bump((value) => value + 1);
        };
        bind();
        window.addEventListener('dsh-turnrail-bridge-ready', bind);
        return () => {
          unsubscribe();
          window.removeEventListener('dsh-turnrail-bridge-ready', bind);
        };
      }, [sessionId]);
      return readTurnRail(sessionId);
    }

    /**
     * 输入框工具行的「删除本轮对话」按钮。
     *
     * 上面的轮次卡片选中了某一轮就删那一轮；没选中（或主对话里没有卡片）就删最新一轮。
     * 提示文字随选中状态变化，方便确认删的是哪一次对话。
     */
    function TurnDeleteButton({ sessionId, openTurnDelete, t }) {
      const rail = useTurnRail(sessionId);
      const selectedTurn = rail.selected;
      const index = selectedTurn === undefined
        ? -1
        : rail.items.findIndex((item) => item.turn === selectedTurn);
      /* 即使轮次清单暂时还没加载出来，只要桥上记着选中轮次，就必须删它而不是最新轮。 */
      const hasSelection = selectedTurn !== undefined;
      const selectedItem = index >= 0 ? rail.items[index] : undefined;
      const label = hasSelection
        ? (index >= 0 ? t('turnDelete.selectedButton', { n: String(index + 1) }) : t('turnDelete.selectedButtonNoIndex'))
        : t('turnDelete.button');
      return h('button', {
        type: 'button',
        className: css.resetBtn,
        title: label,
        'aria-label': label,
        onClick: () => {
          const latest = hasSelection ? undefined : rail.items.at(-1);
          const target = selectedItem ?? latest;
          openTurnDelete({
            sessionId,
            turn: hasSelection ? selectedTurn : target?.turn,
            ordinal: index >= 0 ? index + 1 : (hasSelection ? undefined : (rail.items.length > 0 ? rail.items.length : undefined)),
            total: rail.items.length,
            selected: hasSelection,
            prompt: typeof target?.prompt === 'string' ? target.prompt.slice(0, 80) : '',
          });
        },
      }, TrashIcon());
    }

    /**
     * 重置 / 删除本轮共用的确认框。
     *
     * `request.kind` 决定文案与动作：reset 清空全部历史；deleteTurn 删 `turn`
     * 指定的那一轮。删除本轮时若 Host 回报 `running`，这里会像删除会话那样
     * 换成「停止并删除」按钮，再请求一次 `stopActivity: true`。
     */
    function TurnActionDialog({ turnActionStore, runTurnAction, t }) {
      const request = useSyncExternalStore(turnActionStore.subscribe, turnActionStore.getSnapshot);
      const [busy, setBusy] = useState(false);
      const [stopping, setStopping] = useState(false);
      const [error, setError] = useState(null);
      const target = request === null
        ? null
        : request.kind + ':' + request.sessionId + ':' + String(request.turn ?? '');
      const dialogRef = useRef(null);
      const isTurn = request !== null && request.kind === 'deleteTurn';

      useEffect(() => {
        setBusy(false);
        setStopping(false);
        setError(null);
      }, [target]);

      const close = useCallback(() => {
        if (!busy) turnActionStore.set(null);
      }, [busy, turnActionStore]);

      useEffect(() => {
        if (target === null) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          close();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [target, close]);

      useEffect(() => {
        if (target === null) return;
        const node = dialogRef.current;
        if (node !== null && typeof node.focus === 'function') node.focus();
      }, [target]);

      if (request === null) return null;

      const run = (stopActivity) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        Promise.resolve(runTurnAction(request, stopActivity)).then((outcome) => {
          if (outcome?.ok !== true) {
            setBusy(false);
            setStopping(outcome?.reason === 'running');
            setError(outcome?.text ?? (isTurn ? t('turnDelete.failed') : t('reset.failed')));
            return;
          }
          turnActionStore.set(null);
          /*
           * 删除一轮时入口已经重新拉取当前会话（resync），这里只在无法重新拉取
           * 或重置会话时整页刷新。动作入口用 `reload: false` 明确告诉确认框无需刷新。
           */
          if (outcome.reload !== false
            && typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
            window.location.reload();
          }
        }).catch((reason) => {
          setBusy(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };

      const titleKey = isTurn
        ? (request.selected ? 'turnDelete.title.selected' : 'turnDelete.title.latest')
        : 'reset.title';
      const ordinal = request.ordinal === undefined ? undefined : String(request.ordinal);
      let desc;
      if (!isTurn) {
        desc = t('reset.desc', { title: request.displayTitle || t('reset.untitled') });
      } else if (request.selected) {
        if (ordinal === undefined) desc = t('turnDelete.desc.selectedUnknown');
        else if (request.prompt !== '') desc = t('turnDelete.desc.selected', { n: ordinal, prompt: request.prompt });
        else desc = t('turnDelete.desc.selectedNoPrompt', { n: ordinal });
      } else {
        desc = ordinal === undefined
          ? t('turnDelete.desc.latestPlain')
          : t('turnDelete.desc.latest', { n: ordinal, total: String(request.total ?? '') });
      }
      const confirmLabel = busy
        ? t(isTurn ? 'turnDelete.busy' : 'reset.confirm')
        : t(isTurn ? 'turnDelete.confirm' : 'reset.confirm');

      return h('div', { className: css.overlay },
        h('div', { className: css.mask, onClick: close, 'aria-hidden': true }),
        h('div', {
          className: css.dialog,
          role: 'alertdialog',
          'aria-modal': true,
          'aria-label': t(titleKey),
          tabIndex: -1,
          ref: dialogRef,
        },
          h('h2', { className: css.title }, t(titleKey)),
          h('p', { className: css.desc }, desc),
          h('p', { className: css.note }, t(isTurn ? 'turnDelete.note' : 'reset.note')),
          error === null ? null : h('p', { className: css.error, role: 'alert' }, error),
          h('div', { className: css.footer },
            h('button', { type: 'button', className: css.button, disabled: busy, onClick: close }, t('dialog.cancel')),
            stopping && isTurn
              ? h('button', {
                  type: 'button',
                  className: css.button + ' ' + css.buttonDanger,
                  disabled: busy,
                  onClick: () => run(true),
                }, busy ? t('turnDelete.stopping') : t('turnDelete.stopAndDelete'))
              : h('button', {
                  type: 'button',
                  className: css.button + ' ' + css.buttonDanger,
                  disabled: busy,
                  onClick: () => run(false),
                }, confirmLabel))));
    }

      return { TurnDeleteButton, TurnActionDialog };
    }

    return { createTurnActions, zh, en };
  },
});
