/**
 * Client half of the session-delete bundle.
 *
 * It contributes two slots, one Remote namespace, and one Client service:
 *   - a `sidebar.workspaces.session.menu.item` row (id `session-delete`,
 *     order 500, right after the shipped `archive` row) that asks for
 *     confirmation,
 *   - a `shell.overlay` dialog that names the Session and performs the
 *     deletion,
 *   - the `sessionDelete` Remote namespace of this package's Host half,
 *     mounted through `ctx.remote.$mount` with a hand-written descriptor: the
 *     Host side is a source-mode Service, so an explicitly strict input codec
 *     (the Client mount requirement) carries no schema work,
 *   - the `sessionDeleteUi` Client service (`ctx.provide`), which is how another
 *     Client plugin — today the tiled panel's session dropdown — asks *this*
 *     dialog to delete a Session instead of re-implementing the confirmation,
 *     the "stop it first" branch, and the Session-list bookkeeping.
 *
 * After a successful deletion the Client Session list is told about it, so the
 * row disappears immediately instead of waiting for the next baseline pull;
 * the workspace accounting change arrives on the existing Workspace stream. A
 * caller that passed `onDeleted` is notified too, so it can let go of a
 * Session it was displaying.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React;
    const h = React.createElement;

    /** Package identity: module id, Remote package name, and CSS tag identity. */
    const PLUGIN_ID = '@local/dsh-session-delete';
    /** Slot keys this plugin contributes to. */
    const MENU_SLOT = 'sidebar.workspaces.session.menu.item';
    const OVERLAY_SLOT = 'shell.overlay';
    /** 输入框工具行：BTW 按钮也注册在这里（order 40），重置排在它右边。 */
    const INPUT_LEFT_SLOT = 'conversation.input.left';
    /** Remote namespace/service key of the Host operation. */
    const SERVICE_KEY = 'sessionDelete';
    /**
     * Client service key: the confirmation dialog as seen by other Client
     * plugins. Deliberately *not* prefixed with `remote.` — it is a local UI
     * entry point, not a wire endpoint, and the name must not collide with the
     * Remote namespace service that the Gateway installs for this package.
     */
    const UI_SERVICE_KEY = 'sessionDeleteUi';
    /** Locale namespace owned by this plugin. */
    const NS = 'session-delete';
    /** Identity of the injected stylesheet. */
    const CSS_ID = PLUGIN_ID + '/client.css';

    const CSS = [
      '.dshSessionDelete_itemWrap{position:relative}',
      '.dshSessionDelete_item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
      '.dshSessionDelete_item:hover:not(:disabled),.dshSessionDelete_item:focus-visible:not(:disabled){background:var(--dsw-alias-bg-layer-1);outline:none}',
      '.dshSessionDelete_item:disabled{opacity:.4;cursor:not-allowed}',
      '.dshSessionDelete_itemDanger{color:var(--dsw-alias-state-error-primary)}',
      '.dshSessionDelete_itemIcon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}',
      '.dshSessionDelete_itemLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshSessionDelete_overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto}',
      '.dshSessionDelete_mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.35))}',
      '.dshSessionDelete_dialog{position:relative;z-index:1;box-sizing:border-box;display:flex;flex-direction:column;gap:14px;width:min(400px,100%);padding:22px 24px 20px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-overlay);box-shadow:0 18px 48px rgba(0,0,0,.32)}',
      '.dshSessionDelete_title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}',
      '.dshSessionDelete_desc{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);word-break:break-word}',
      '.dshSessionDelete_note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dshSessionDelete_error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);word-break:break-word}',
      '.dshSessionDelete_footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:4px}',
      '.dshSessionDelete_button{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer}',
      '.dshSessionDelete_button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1)}',
      '.dshSessionDelete_button:disabled{opacity:.4;cursor:not-allowed}',
      '.dshSessionDelete_buttonDanger{color:var(--dsw-alias-state-error-primary)}',
      '.dshSessionDelete_buttonDanger:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1)}',
      /*
       * 重置按钮：和 BTW 按钮同样大小、同样配色的无边框图标按钮，
       * 放在输入框工具行里，鼠标悬停才点亮。
       */
      '.dshSessionDelete_resetBtn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:color .12s ease,background .12s ease}',
      '.dshSessionDelete_resetBtn:hover:not(:disabled),.dshSessionDelete_resetBtn:focus-visible{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}',
      '.dshSessionDelete_resetBtn:disabled{opacity:.4;cursor:not-allowed}',
    ].join('');

    /** Class-name table for the injected stylesheet. */
    const css = {
      itemWrap: 'dshSessionDelete_itemWrap',
      item: 'dshSessionDelete_item',
      itemDanger: 'dshSessionDelete_itemDanger',
      itemIcon: 'dshSessionDelete_itemIcon',
      itemLabel: 'dshSessionDelete_itemLabel',
      overlay: 'dshSessionDelete_overlay',
      mask: 'dshSessionDelete_mask',
      dialog: 'dshSessionDelete_dialog',
      title: 'dshSessionDelete_title',
      desc: 'dshSessionDelete_desc',
      note: 'dshSessionDelete_note',
      error: 'dshSessionDelete_error',
      footer: 'dshSessionDelete_footer',
      button: 'dshSessionDelete_button',
      buttonDanger: 'dshSessionDelete_buttonDanger',
      resetBtn: 'dshSessionDelete_resetBtn',
    };

    const zh = {
      'menu.deleteSession': '删除会话',
      'dialog.title': '删除会话',
      'dialog.desc': '确定要永久删除“{title}”吗？',
      'dialog.descUntitled': '确定要永久删除这个会话吗？',
      'dialog.note': '会话记录会从磁盘上删除，无法恢复；已归档、已置顶的状态一并清除。',
      'dialog.confirm': '删除',
      'dialog.cancel': '取消',
      'dialog.busy': '正在删除…',
      'dialog.stopAndDelete': '停止并删除',
      'dialog.stopping': '正在停止…',
      'dialog.notMounted': '删除功能还没准备好，请刷新页面后再试。',
      'dialog.failed': '删除失败',
      'reason.running': '这个会话正在运行，需要先停止它。',
      'reason.invalid': '会话标识无效。',
      'reason.missing': '磁盘上已经找不到这个会话的记录。',
      'reset.button': '重置会话',
      'reset.title': '重置会话',
      'reset.desc': '清空“{title}”的全部对话历史与记忆？',
      'reset.untitled': '这个会话',
      'reset.note': '会话本身保留在列表中、id 不变（分派图、会议记录、工作说明的引用不会失效）。此操作不可恢复。',
      'reset.confirm': '重置',
      'reset.failed': '重置失败',
    };

    const en = {
      'menu.deleteSession': 'Delete session',
      'dialog.title': 'Delete session',
      'dialog.desc': 'Permanently delete “{title}”?',
      'dialog.descUntitled': 'Permanently delete this session?',
      'dialog.note': 'Its log is removed from disk and cannot be restored; archive and pin state go with it.',
      'dialog.confirm': 'Delete',
      'dialog.cancel': 'Cancel',
      'dialog.busy': 'Deleting…',
      'dialog.stopAndDelete': 'Stop and delete',
      'dialog.stopping': 'Stopping…',
      'dialog.notMounted': 'Deletion is not ready yet — reload the page and try again.',
      'dialog.failed': 'Deleting failed',
      'reason.running': 'This session is running, so its work has to be stopped first.',
      'reason.invalid': 'The session identity is invalid.',
      'reason.missing': 'No durable record of this session is left on disk.',
      'reset.button': 'Reset session',
      'reset.title': 'Reset session',
      'reset.desc': 'Clear all conversation history and memory of “{title}”?',
      'reset.untitled': 'this session',
      'reset.note': 'The session stays in the list and keeps its id, so dispatch graphs, meeting records and work notes keep working. This cannot be undone.',
      'reset.confirm': 'Reset',
      'reset.failed': 'Reset failed',
    };

    /**
     * 本包的三个 Remote 方法：删会话、重置会话、删除一轮对话。
     *
     * 描述符手写有两条硬约束：`ctx.remote.$mount` 要求输入编解码器是
     * `strict`，客户端 Typert 注册表又要求严格编解码器带 `create()` 工厂；
     * 这里用一个宽松的直通工厂，真正的输入校验由 Host 操作自己做（SRC JSON
     * 结果不需要再写结果编解码器）。
     */
    const REMOTE_METHODS = [
      ['delete', 'DeleteSessionRequest'],
      ['reset', 'ResetSessionRequest'],
      ['deleteTurn', 'DeleteTurnRequest'],
    ];
    const REMOTE_DESCRIPTORS = REMOTE_METHODS.map(([method, typeSymbol]) => ({
      id: PLUGIN_ID + '#sessionDelete/' + method,
      service: SERVICE_KEY,
      namespace: SERVICE_KEY,
      method,
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'request',
        wire: 'request',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: PLUGIN_ID + '#' + typeSymbol,
          create: () => ({ parse: (value) => value }),
        },
      }],
      result: { mode: 'src-json' },
    }));

    /**
     * 删除本轮对话的客户端代码块（`client.turn.js`）。入口保持精简（AGENTS.md
     * 的 800 行上限），由浏览器模块系统的包内代码块机制按文件版本加载；加载
     * 失败会让插件挂载失败并显式报错，而不是悄悄少一个按钮。
     */
    const turnChunk = typeof require.async === 'function'
      ? require.async('./client.turn.js')
      : Promise.reject(new Error('client module loader 不支持包内代码块（require.async 缺失）'));

    /** Small trash glyph for the menu row. */
    function TrashIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M3 5h10M6.5 5V3.5h3V5M5 5l.6 8h4.8L11 5M6.8 7.2v4M9.2 7.2v4',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    /** Minimal snapshot store: the pending deletion, shared by row and dialog. */
    function createSnapshotStore(initial) {
      let snapshot = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        set: (next) => {
          if (next === snapshot) return;
          snapshot = next;
          for (const listener of [...listeners]) listener();
        },
      };
    }

    /**
     * One row of a Session's "..." menu: ask for confirmation, never delete here.
     * @param props - the row's Session, the slot's menu state, and the opener.
     * @returns one `role="menuitem"` button.
     */
    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, requestDelete, t }) {
      const [, setMenuOpen] = useMenuOpenState();
      return h('div', { className: css.itemWrap },
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: css.item + ' ' + css.itemDanger,
          onClick: () => {
            setMenuOpen(false);
            requestDelete(sessionId, displayTitle);
          },
        },
          h('span', { className: css.itemIcon }, TrashIcon()),
          h('span', { className: css.itemLabel }, t('menu.deleteSession'))));
    }

    /** 循环箭头：重置图标。 */
    function ResetIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M13 8a5 5 0 1 1-1.5-3.54M13 3.2V5.6h-2.4',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    /**
     * 输入框工具行的「重置」按钮。
     *
     * 点一下只打开确认框（真正干活的是 `shell.overlay` 那一格），
     * 因为它是一次清空历史、不可恢复的操作。
     */
    function ResetButton({ sessionId, openReset, t }) {
      return h('button', {
        type: 'button',
        className: css.resetBtn,
        title: t('reset.button'),
        'aria-label': t('reset.button'),
        onClick: () => openReset(sessionId),
      }, ResetIcon());
    }

    /** The dialog's own copy of one refusal or failure. */
    function reasonText(reason, t) {
      if (reason === 'running' || reason === 'invalid' || reason === 'missing') return t('reason.' + reason);
      return t('dialog.failed') + (reason === undefined ? '' : ': ' + String(reason));
    }

    /**
     * The `shell.overlay` entry: nothing while no deletion is pending,
     * otherwise the confirmation for that Session. A Session whose Agent is
     * running comes back as `running`, and the dialog then offers the stopping
     * path instead of a dead end.
     * @param props - the pending-deletion store, the Host operation, and the locale seat.
     * @returns the dialog, or null.
     */
    function DeleteConfirmDialog({ requestStore, deleteSession, getSessions, t }) {
      const request = useSyncExternalStore(requestStore.subscribe, requestStore.getSnapshot);
      const [busy, setBusy] = useState(false);
      const [stopping, setStopping] = useState(false);
      const [error, setError] = useState(null);
      const target = request === null ? null : request.sessionId;
      const dialogRef = useRef(null);

      useEffect(() => {
        setBusy(false);
        setStopping(false);
        setError(null);
      }, [target]);

      const close = useCallback(() => {
        if (!busy) requestStore.set(null);
      }, [busy, requestStore]);

      useEffect(() => {
        if (target === null) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          close();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [target, close]);

      useEffect(() => {
        if (target === null) return;
        const node = dialogRef.current;
        if (node !== null && typeof node.focus === 'function') node.focus();
      }, [target]);

      if (request === null) return null;

      /**
       * Run one deletion attempt.
       * @param stopActivity - whether the Host may stop running work first.
       */
      const run = (stopActivity) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        deleteSession(request.sessionId, stopActivity).then((outcome) => {
          if (outcome.deleted !== true && outcome.reason !== 'missing') {
            setBusy(false);
            setStopping(outcome.reason === 'running');
            setError(reasonText(outcome.reason, t));
            return;
          }
          const sessions = getSessions();
          if (sessions !== undefined) {
            if (typeof sessions.handleSessionRemoved === 'function') sessions.handleSessionRemoved(request.sessionId);
            if (typeof sessions.refresh === 'function') Promise.resolve(sessions.refresh()).catch(() => {});
          }
          /*
           * 通知发起方（今天的调用方是平铺面板的会话下拉）。放在会话列表之后：
           * 调用方通常要做的正是「松开这个会话」，而列表已经先一步把它撤了下来。
           * 回调抛错不影响这次删除 —— 记录在案，然后照常关掉弹窗。
           */
          if (typeof request.onDeleted === 'function') {
            try {
              request.onDeleted(request.sessionId);
            } catch (error) {
              console.error('[session-delete] 删除成功后的回调抛错:', error);
            }
          }
          requestStore.set(null);
        }).catch((reason) => {
          setBusy(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };

      const title = request.displayTitle === undefined || request.displayTitle === '' ? t('dialog.descUntitled') : t('dialog.desc', { title: request.displayTitle });

      return h('div', { className: css.overlay },
        h('div', { className: css.mask, onClick: close, 'aria-hidden': true }),
        h('div', {
          className: css.dialog,
          role: 'alertdialog',
          'aria-modal': true,
          'aria-label': t('dialog.title'),
          tabIndex: -1,
          ref: dialogRef,
        },
          h('h2', { className: css.title }, t('dialog.title')),
          h('p', { className: css.desc }, title),
          h('p', { className: css.note }, t('dialog.note')),
          error === null ? null : h('p', { className: css.error, role: 'alert' }, error),
          h('div', { className: css.footer },
            h('button', { type: 'button', className: css.button, disabled: busy, onClick: close }, t('dialog.cancel')),
            stopping
              ? h('button', {
                  type: 'button',
                  className: css.button + ' ' + css.buttonDanger,
                  disabled: busy,
                  onClick: () => run(true),
                }, busy ? t('dialog.stopping') : t('dialog.stopAndDelete'))
              : h('button', {
                  type: 'button',
                  className: css.button + ' ' + css.buttonDanger,
                  disabled: busy,
                  onClick: () => run(false),
                }, busy ? t('dialog.busy') : t('dialog.confirm')))));
    }

    /** Client half: stylesheet, dictionaries, the Remote namespace, row and dialog. */
    async function apply(ctx) {
      const turn = await turnChunk;
      Object.assign(zh, turn.zh);
      Object.assign(en, turn.en);
      const { TurnActionDialog, TurnDeleteButton } = turn.createTurnActions({ css, TrashIcon });
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {};
        const existing = document.querySelector('style[data-plugin-css=' + JSON.stringify(CSS_ID) + ']');
        if (existing !== null) return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = PLUGIN_ID;
        tag.dataset.pluginCss = CSS_ID;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }, 'session-delete: styles');

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: dictionaries');
      const t = ctx.locale.bind(NS);

      /**
       * The mount outcome, kept so an unavailable namespace can explain itself
       * instead of only saying "not ready".
       */
      let mountFailure = null;

      ctx.effect(() => {
        let disposed = false;
        let unmount;
        ctx.remote.$mount({ package: PLUGIN_ID, descriptors: REMOTE_DESCRIPTORS }).then((dispose) => {
          if (disposed) void dispose();
          else {
            unmount = dispose;
            mountFailure = null;
          }
        }, (error) => {
          mountFailure = error instanceof Error ? error.message : String(error);
          console.error('[session-delete] mounting the Host namespace failed:', error);
        });
        return () => {
          disposed = true;
          if (unmount !== undefined) void unmount();
        };
      }, 'session-delete: Host namespace');

      const requestStore = createSnapshotStore(null);

      /*
       * 把确认弹窗开放给别的客户端插件。
       *
       * 为什么不干脆让调用方自己去调 `remote.sessionDelete`：删除从来不只是「一次远端
       * 调用」——「正在跑的会话要先停下来再删」「删完要告诉会话列表」「失败原因是哪一类」
       * 全在这扇窗后面。这是一条**不可恢复**的破坏性操作，实现与确认只该有一份；谁绕过
       * 它谁就要把上面那几件事重写一遍，而且两份实现迟早会不一致。
       *
       * 因此这里只暴露一个入口，形状刻意压到最小：删哪个会话（`sessionId`）、显示什么
       * 名字（`displayTitle`，可为空）、删成功之后通知谁（`onDeleted`，可选）。
       * `ctx.provide` 把服务挂在当前 fiber 上，插件卸载时自动反注册；调用方按 Cordis 的
       * 老规矩在**用的时候** `ctx.get('sessionDeleteUi')` 惰性解析（写进 inject 列表会
       * 形成先有鸡还是先有蛋）。
       *
       * @param call - `{ sessionId, displayTitle?, onDeleted? }`。
       * @returns 是否受理；`sessionId` 不合法时返回 false，调用方据此报「没准备好」。
       */
      ctx.provide(UI_SERVICE_KEY, {
        request(call) {
          const sessionId = call === null || typeof call !== 'object' ? undefined : call.sessionId;
          if (typeof sessionId !== 'string' || sessionId === '') return false;
          requestStore.set({
            sessionId,
            displayTitle: typeof call.displayTitle === 'string' ? call.displayTitle : '',
            onDeleted: typeof call.onDeleted === 'function' ? call.onDeleted : null,
          });
          return true;
        },
      });

      /**
       * Run the Host deletion and unwrap the Remote result.
       * @param sessionId - the Session to remove.
       * @param stopActivity - whether the Host may stop running work first.
       */
      const deleteSession = async (sessionId, stopActivity) => {
        const service = ctx.get('remote.' + SERVICE_KEY);
        if (service === undefined) {
          throw new Error(mountFailure === null ? t('dialog.notMounted') : t('dialog.notMounted') + ' — ' + mountFailure);
        }
        const result = await service.delete({ sessionId, stopActivity: stopActivity === true });
        if (result.ok !== true) throw new Error(result.error === undefined ? t('dialog.failed') : result.error.message);
        return result.value;
      };

      /**
       * 待确认的会话轮次动作：`{ kind: 'reset' | 'deleteTurn', ... }`。
       * 重置与删除本轮共用一扇确认框和一套 overlay 样式。
       */
      const turnActionStore = createSnapshotStore(null);

      /** 打开重置确认框。 */
      const openReset = (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        turnActionStore.set({ kind: 'reset', sessionId, displayTitle: '' });
      };

      /** 打开删除本轮确认框；`turn` 省略时 Host 会删最新一轮。 */
      const openTurnDelete = (request) => {
        if (request === null || typeof request !== 'object') return;
        if (typeof request.sessionId !== 'string' || request.sessionId === '') return;
        turnActionStore.set({ ...request, kind: 'deleteTurn' });
      };

      /**
       * 调 Host 的 reset 并去掉 Remote 的 `{ ok, value }` 外壳。
       * @param sessionId - 要重置的会话。
       * @returns Host 返回的结果。
       */
      const resetSession = async (sessionId) => {
        const service = ctx.get('remote.' + SERVICE_KEY);
        if (service === undefined) {
          throw new Error(mountFailure === null ? t('dialog.notMounted') : t('dialog.notMounted') + ' — ' + mountFailure);
        }
        const result = await service.reset({ sessionId });
        if (result.ok !== true) throw new Error(result.error === undefined ? t('reset.failed') : result.error.message);
        if (result.value?.reset !== true) throw new Error(t('reset.failed') + (result.value?.reason === undefined ? '' : ': ' + String(result.value.reason)));
        return result.value;
      };

      ctx.slots.inject(MENU_SLOT, () => ctx.slots.register({
        name: MENU_SLOT,
        id: 'session-delete',
        order: 500,
        locale: NS,
        inject: () => ({
          requestDelete: (sessionId, displayTitle) => {
            requestStore.set({ sessionId, displayTitle: displayTitle ?? '' });
          },
        }),
      }, DeleteSessionMenuItem));

      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: 'session-delete.confirm',
        locale: NS,
        inject: () => ({
          requestStore,
          deleteSession,
          getSessions: () => ctx.get('sessions'),
        }),
      }, DeleteConfirmDialog));

      /* 重置的确认框。和删除共用一套 overlay 样式，文案各说各的。 */
      /** 调 Host 的 deleteTurn 并去掉 Remote 的 `{ ok, value }` 外壳。 */
      const deleteTurn = async (sessionId, turn, stopActivity) => {
        const service = ctx.get('remote.' + SERVICE_KEY);
        if (service === undefined) {
          throw new Error(mountFailure === null
            ? t('turnDelete.notMounted')
            : t('turnDelete.notMounted') + ' — ' + mountFailure);
        }
        const payload = { sessionId, stopActivity: stopActivity === true };
        if (typeof turn === 'number') payload.turn = turn;
        const result = await service.deleteTurn(payload);
        if (result.ok !== true) {
          throw new Error(result.error === undefined ? t('turnDelete.failed') : result.error.message);
        }
        return result.value;
      };

      /** 删除本轮失败的本地化文案；未知原因带上 Host 原文。 */
      const turnDeleteFailureText = (outcome) => {
        const reason = outcome?.reason;
        if (reason === 'running') return t('reason.running');
        if (reason === 'missing' || reason === 'open' || reason === 'subagent' || reason === 'invalid') {
          return t('turnDelete.reason.' + reason);
        }
        const detail = outcome?.message ?? reason;
        return t('turnDelete.failed') + (detail === undefined ? '' : ': ' + String(detail));
      };

      /**
       * 让当前打开的对话视图重新拉取这个会话的完整事件窗口。
       *
       * Host 删除一轮后日志已被重写，但浏览器里的 Session 仍持有删除前的
       * `eventSource` 快照。`sessions.binding(sessionId).session.resync()` 会
       * 丢弃旧事件流并从 Host 重新打开（open），随后对话视图通过既有订阅刷新。
       * 这里不重载整页；只有拿不到这个会话或 DSH 升级移除了 resync 时才退回
       * 整页刷新（由调用方根据返回值决定）。
       *
       * 删除一轮会让日志里的 seq 整体前移（变小）。重开后的 follow 快照虽然
       * 带着新的 projections 基线，但客户端的 ProjectionValueStore 按“高 seq
       * 胜出”合并：旧投影的 seq 比新基线还大，不先清掉的话 turnOutline/title
       * 等会停留在删除前的值。因此先 clear 再 resync，让新基线重新灌入。
       *
       * @param sessionId - 已重写日志的会话 id。
       * @returns 是否成功重新打开；没有打开中的会话或接口不可用时为 false。
       */
      const resyncSessionView = async (sessionId) => {
        const sessions = ctx.get('sessions');
        if (sessions === undefined || sessions === null || typeof sessions.binding !== 'function') return false;
        const binding = sessions.binding(sessionId);
        const session = binding === undefined || binding === null ? undefined : binding.session;
        if (session === undefined || session === null || typeof session.resync !== 'function') return false;
        const projections = session.projections;
        if (projections !== undefined && projections !== null && typeof projections.clear === 'function') {
          projections.clear();
        }
        await session.resync();
        /* 会话列表行（标题/空会话/运行中）顺带做一次基线刷新；失败不影响对话视图。 */
        if (typeof sessions.refresh === 'function') {
          try {
            void Promise.resolve(sessions.refresh()).catch(() => {});
          } catch {
            /* 列表刷新失败不影响重同步 */
          }
        }
        return true;
      };

      /** 清掉平铺窗格轮次栏对本次删除轮次的选中，避免编号前移后误指向另一轮。 */
      const clearTurnRailSelection = (sessionId) => {
        if (typeof window === 'undefined') return;
        const bridge = window.__dshTurnRailBridge;
        if (bridge === undefined || bridge === null || typeof bridge.selectTurn !== 'function') return;
        bridge.selectTurn(sessionId, undefined);
      };

      /**
       * 确认框的统一动作入口：重置与删除本轮各自完成后返回 `{ ok, reload? }`。
       * 重置会重建会话，保持原有的整页刷新；删除一轮先尝试只重新拉取该会话。
       */
      const runTurnAction = async (request, stopActivity) => {
        if (request.kind === 'reset') {
          await resetSession(request.sessionId);
          return { ok: true, reload: true };
        }
        const outcome = await deleteTurn(request.sessionId, request.turn, stopActivity);
        if (outcome?.deleted !== true) {
          return { ok: false, reason: outcome?.reason, text: turnDeleteFailureText(outcome) };
        }
        clearTurnRailSelection(request.sessionId);
        try {
          if (await resyncSessionView(request.sessionId)) return { ok: true, reload: false };
        } catch (error) {
          console.warn('[session-delete] 删除本轮后重新拉取会话失败，退回整页刷新:', error);
        }
        return { ok: true, reload: true };
      };

      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: 'session-delete.reset-confirm',
        locale: NS,
        inject: () => ({ turnActionStore, runTurnAction }),
      }, TurnActionDialog));

      /* 输入框工具行的「重置」按钮，排在 BTW（order 40）右边。 */
      ctx.slots.inject(INPUT_LEFT_SLOT, () => ctx.slots.register({
        name: INPUT_LEFT_SLOT,
        id: 'reset',
        order: 41,
        locale: NS,
        inject: () => ({ openReset }),
      }, ResetButton));

      /* 「重置」右边的「删除本轮对话」按钮（order 42）。 */
      ctx.slots.inject(INPUT_LEFT_SLOT, () => ctx.slots.register({
        name: INPUT_LEFT_SLOT,
        id: 'delete-turn',
        order: 42,
        locale: NS,
        inject: () => ({ openTurnDelete }),
      }, TurnDeleteButton));
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      apply,
    };
  },
});
