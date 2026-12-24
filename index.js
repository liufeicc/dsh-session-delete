/**
 * 删除会话 — Host half: the one operation that permanently removes one Session.
 *
 * The Harness has no Session deletion primitive: the archive set only hides a
 * Session, and session persistence only creates, opens, stats, and lists logs.
 * This row adds the missing operation. It deletes exactly what makes a Session
 * exist — its durable log directory, the projection-cache entry derived from
 * it, and the workspace/archive/pin accounting that keeps it listed.
 *
 * Liveness shapes the operation. A resumed Session's Agent — and with it the
 * log's write handle — stays alive in this process for as long as the Host
 * runs, so "live" is not "running": an idle Session that was merely opened once
 * is still live, and refusing those would refuse almost every row. The
 * operation therefore:
 *
 *   - refuses only a Session whose Agent is actually `running`;
 *   - archives the Session durably before removing a live log. Archival is the
 *     documented wake block (the `agent/pre-step` gate reads the durable archive
 *     set), and `stopActivity` cancels a running turn the way the user's own
 *     stop does — so a still-live Agent cannot append into the deleted log and
 *     resurrect it, even from a queued wake or a goal round;
 *   - waits for the Agent to reach quiescence before unlinking, so no in-flight
 *     drain recreates the file it is writing.
 *
 * The operation is exposed to the browser half over the Typert Gateway as the
 * Remote endpoint `sessionDelete/delete`. A hand-authored bundle cannot resolve
 * `@deepseek-ai/*` packages (Node resolves the linked package's real path, and
 * the dsh install is not on it), so the Remote marker and binding that the
 * generated `TypertRemoteService` would normally carry are written by hand:
 * the Gateway's source-mode discovery only needs the marker property on the
 * class prototype and the `typertRemote` binding on the live Service value.
 *
 * @module @local/dsh-session-delete
 */
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { deleteTurnImpl } from './turn-delete.js';

/** Loader row id, and the plugin's own stable name. */
export const name = 'session-delete';

/** Services the row needs before it activates. */
export const inject = ['sessionPersistence'];

/** Cordis service key, Typert namespace, and wire namespace of the operation. */
export const SERVICE_KEY = 'sessionDelete';

/** How long a stopped Agent is given to reach quiescence before the log is removed. */
const IDLE_TIMEOUT_MS = 5000;

/** Prototype property the Gateway reads for a Service's Remote method markers. */
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * The Remote method marker set of this Service (`delete` / `reset` / `deleteTurn`),
 * shaped exactly like generated Remote descriptors: a versioned, frozen prototype
 * descriptor.
 */
const REMOTE_MARKERS = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'delete', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'reset', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'deleteTurn', invocation: Object.freeze({ kind: 'direct' }) }),
  ]),
});

/**
 * Encode one path segment the way the JSONL session backend does, so a Session
 * id whose characters are escaped still resolves to its own directory name.
 * @param raw - the raw session id.
 * @returns the on-disk directory name for that id.
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/** Whether one path is an existing directory. */
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Human-readable message of any thrown value. */
function messageOf(reason) {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Settle after `ms` at the latest, following `work` when it finishes first. */
function settled(work, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    Promise.resolve(work).then(done, done);
  });
}

/**
 * 给刚刚重建的空 Session 补一个空回合，保留它在所有会话列表里的可见性。
 *
 * DSH 用 `sessionListMetadata.blank` 表示“还没开始过任何回合”。重置后的
 * 会话没有消息，自然会被标成 blank；平台侧边栏会隐藏非当前空白会话，
 * split-workspaces 也会把普通空白会话压成每条工作区只留最近一条。结果是
 * 连续重置多个会话时，前面的会话看起来“消失”了，实际日志还在。
 *
 * 只补 `turn/start` + `turn/end` 两条生命周期事件，不写 user/assistant
 * 消息，不给模型增加任何上下文；标题、session id、工作区归属和分派绑定
 * 都保持原样。这样 blank 变为 false，会话就作为普通已有会话继续显示。
 *
 * 关键约束：`controller.create` 已经创建了该会话的 live Agent loop，它的
 * 内存 `phase.lastTurn` 还是 0。直接向日志 append `turn/start` 不会更新这个
 * 内存计数器；用户随后发的第一条消息会被 loop 写成第二个 `turn 1`，日志
 * 出现重复 turn 编号，之后加载历史时被 `SessionFormatError:
 * turn/start does not open the expected turn` 拒绝。因此这里只在 Agent 处于
 * 初始 idle 状态（`phase.lastTurn === 0`）时补空回合，并在两条事件写入
 * 成功后把 `phase.lastTurn` 同步为 1；拿不到活 Agent 时无需同步（下次恢复
 * 时 loop 会从日志投影读出 turn 1）。若 Agent 已在运行或已有回合，则不写
 * 空回合，避免破坏正在进行的会话。
 *
 * @param sessions - Host 的 sessions 服务；重建后的 Session 从这里取。
 * @param agents - Host 的 agents 服务；同时用于取 live Agent 的 phase。
 * @param sessionId - 已重建完成的 Session id。
 * @returns 是否成功补上标记；补不上时不影响重置本身。
 */
function markResetSessionVisible(sessions, agents, sessionId) {
  const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
  const target = (sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined)
    ?? agent?.session;
  if (target === undefined || target === null || typeof target.append !== 'function') return false;
  /* live Agent loop 存在时，必须能在补完事件后同步它的内存轮次计数器。 */
  let phase;
  if (agent !== undefined && agent !== null) {
    phase = agent.phase;
    if (phase === undefined || phase === null || typeof phase !== 'object') return false;
    if (phase.kind !== 'idle' || phase.lastTurn !== 0) return false;
  }
  try {
    target.append('turn/start', { turn: 1 });
    target.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    /* 让同一个 live Agent loop 的下一次真实回合从 turn 2 开始。 */
    if (phase !== undefined) phase.lastTurn = 1;
    return true;
  } catch {
    return false;
  }
}

/** One Session's permanent removal, callable by this plugin's Client half. */
class SessionDeleteService {
  /** @param ctx - the plugin's Host Context (service lookups, DSH home). */
  constructor(ctx) {
    this.ctx = ctx;
  }

  /**
   * The configured session root, when the mounted persistence backend exposes
   * one; otherwise the default `$DSH_HOME/sessions`.
   * @returns the absolute session root directory.
   */
  sessionRoot() {
    const persistence = this.ctx.get('sessionPersistence');
    const root = persistence === undefined ? undefined : persistence.root;
    if (typeof root === 'string' && root !== '') return root;
    return join(this.dshHome(), 'sessions');
  }

  /** The DSH home directory: storage roots hang off it. */
  dshHome() {
    const home = process.env.DSH_HOME;
    return home === undefined || home === '' ? join(homedir(), '.dsh') : home;
  }

  /**
   * The live Agent driving one Session, when this Host has one. Its presence —
   * not the Session's mere residency in the store — is what makes a deletion
   * need the archival guard.
   * @param sessionId - the Session to look up.
   * @returns the Agent, or undefined when this process never resumed it.
   */
  agentOf(sessionId) {
    const agents = this.ctx.get('agents');
    return agents === undefined || typeof agents.get !== 'function' ? undefined : agents.get(sessionId);
  }

  /**
   * Find the durable directory of one Session: every project directory under
   * the session root is searched for a child named after the encoded id, so
   * the caller never re-derives the cwd grouping key.
   * @param sessionId - the Session whose directory is looked for.
   * @returns the absolute directory path, or undefined when no log exists.
   */
  async findSessionDir(sessionId) {
    const root = this.sessionRoot();
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const segment = encodeSegment(sessionId);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(root, entry.name, segment);
      if (await isDirectory(candidate)) return candidate;
    }
    return undefined;
  }

  /**
   * Stop a live Session's work and durably block its later wakes, so the log
   * this operation is about to unlink is not recreated by an append.
   *
   * Archival is the guard rather than a bookkeeping step: the durable archive
   * set is exactly what the `agent/pre-step` gate reads, so a queued wake, a
   * goal round, or a schedule tick cannot start a turn on the deleted Session.
   * `stopActivity` also cancels a running turn the way the user's own stop
   * does, and the wait keeps an in-flight drain from landing after the unlink.
   * @param sessionId - the live Session whose log will be removed.
   * @param agent - its live Agent.
   * @returns the names of the guard steps that failed.
   */
  async guard(sessionId, agent) {
    const failures = [];
    const registry = this.ctx.get('workspaceRegistry');
    if (registry !== undefined) {
      try {
        await registry.archiveSession(sessionId, { stopActivity: true });
      } catch (error) {
        failures.push('archive: ' + messageOf(error));
      }
    }
    try {
      await settled(typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined, IDLE_TIMEOUT_MS);
    } catch (error) {
      failures.push('idle wait: ' + messageOf(error));
    }
    return failures;
  }

  /**
   * 调用核心补丁提供的按会话释放入口，把旧 Agent 的 teardown 真正执行掉。
   *
   * 旧实现只删 `agents.store` / `sessions.store` 里的条目，Agent 仍被
   * `AgentLoop` 内部的 teardown 闭包引用，完整 Session 日志也就留在内存里。
   * 核心补丁不存在时返回 `unavailable`，调用方保留旧逻辑，避免破坏删除/重置本身。
   *
   * @param sessionId - 要释放的会话 id。
   * @returns `{ released, reason? }`。
   */
  async releaseLiveAgent(sessionId) {
    const loop = this.ctx.get('agentLoop');
    if (loop === undefined || loop === null || typeof loop.releaseAgent !== 'function') {
      return { released: false, reason: 'unavailable' };
    }
    try {
      return await loop.releaseAgent(sessionId, { requireIdle: false });
    } catch (error) {
      return { released: false, reason: messageOf(error) };
    }
  }

  /**
   * Drop the derived state that outlives the log: the persisted projection
   * cache entry, the pin membership, the workspace accounting the sidebar
   * lists this Session from, and — for a Session no live Agent can wake — the
   * archival tombstone. A live Session stays archived on purpose: that id is
   * what keeps its still-resident Agent from writing a fresh log. Failures
   * here are reported per step and never resurrect the Session, so they do not
   * fail the deletion.
   * @param sessionId - the already-deleted Session.
   * @param guarded - whether a live Agent was archived to protect the deletion.
   * @returns the names of the cleanup steps that failed.
   */
  async cleanup(sessionId, guarded) {
    const failures = [];
    const cached = join(this.dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json');
    try {
      await rm(cached, { force: true });
    } catch (error) {
      failures.push('projection cache: ' + messageOf(error));
    }
    const registry = this.ctx.get('workspaceRegistry');
    if (registry === undefined) return failures;
    const steps = [['unpin', () => registry.unpinSession(sessionId)]];
    if (!guarded) steps.push(['unarchive', () => registry.unarchiveSession(sessionId)]);
    for (const [step, run] of steps) {
      try {
        await run();
      } catch (error) {
        failures.push(step + ': ' + messageOf(error));
      }
    }
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(sessionId)) continue;
      try {
        await workspace.detachSession(sessionId);
      } catch (error) {
        failures.push('detach from ' + workspace.title + ': ' + messageOf(error));
      }
    }
    return failures;
  }

  /**
   * 重置一个会话：清空全部对话历史，**保留 session id**。
   *
   * 为什么必须保留 id：分派图、会议记录、工作说明都按 session id 索引，
   * 换一个新 id 等于把它们全废掉。所以这里不能「删了重建一个新会话」，
   * 而是把同一个 id 的会话内容清空。
   *
   * 步骤：
   *   1. 记下 cwd / agentPreset / 标题；
   *   2. 停掉活动并归档（防止活着的 Agent 往删掉的日志里追加）；
   *   3. 删日志目录与投影缓存；
   *   4. **从内存两张注册表移除条目** —— 关键一步：不删的话
   *      `sessionController.create({ sessionId })` 会看到活着的 Agent，
   *      `reuseLive` 因「会话不是空白」返回 undefined，转而 `createMinted`
   *      生成一个**新 id**，id 就变了；
   *   5. 用同一个 id 重建（日志没了 → 走 `createAgent(sessionId)` 分支）；
   *   6. 恢复标题，补一个空回合让会话保持非空白，再取消归档。
   *
   * 第 4 步直接操作 `store`（普通类字段，不是私有），DSH 升级若改名需重新适配。
   *
   * @param request - `{ sessionId }`。
   * @returns `{ reset: true, sessionId, created, visible }` 或 `{ reset: false, reason }`；
   *   `visible` 标记是否成功补上“已开始过回合”的状态，避免重置后的会话被空白规则隐藏。
   */
  async reset(request) {
    const sessionId = request === null || typeof request !== 'object' ? undefined : request.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') return { reset: false, reason: 'invalid' };

    const ctx = this.ctx;
    const agents = ctx.get('agents');
    const sessions = ctx.get('sessions');
    const registry = ctx.get('workspaceRegistry');
    const controller = ctx.get('sessionController');
    if (controller === undefined) return { reset: false, reason: 'no-session-controller' };

    const agent = this.agentOf(sessionId);
    const live = sessions === undefined || typeof sessions.get !== 'function' ? undefined : sessions.get(sessionId);

    /* 1. 记下重建需要的信息。冷会话（不在内存）要从持久化记录里找 cwd。 */
    let header = live === undefined ? undefined : live.header;
    if (header === undefined && agent !== undefined) header = agent.session.header;
    if (header === undefined) {
      const query = ctx.get('sessionQuery');
      if (query !== undefined && typeof query.listSessions === 'function') {
        try {
          const records = await query.listSessions();
          const found = records.find((item) => item?.header?.id === sessionId);
          if (found !== undefined) header = found.header;
        } catch {
          /* 查询失败就当作信息缺失，下面会报错 */
        }
      }
    }
    const cwd = header === undefined ? undefined : header.cwd;
    if (typeof cwd !== 'string' || cwd === '') return { reset: false, reason: 'no-cwd' };
    const agentPreset = header === undefined ? undefined : header.agentPreset;

    const cached = join(this.dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json');
    let title = '';
    try {
      const parsed = JSON.parse(await readFile(cached, 'utf8'));
      title = typeof parsed?.record?.rows?.title?.val === 'string' ? parsed.record.rows.title.val : '';
    } catch {
      /* 没有缓存或读不出来就不恢复标题 */
    }

    /*
     * 归档会把置顶一起摘掉（置顶与归档互斥）。重置不该改变置顶状态，
     * 所以先记下来、最后再放回去。
     */
    const wasPinned = registry !== undefined
      && Array.isArray(registry.pinnedSessionIds)
      && registry.pinnedSessionIds.includes(sessionId);

    /* 2. 停活动并归档：不让活着的 Agent 把日志重新写出来。 */
    if (agent !== undefined && registry !== undefined) {
      try {
        await registry.archiveSession(sessionId, { stopActivity: true });
      } catch {
        /* 归档失败仍继续：下面 whenIdle 会等它停下来 */
      }
    }
    if (agent !== undefined) {
      await settled(typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined, IDLE_TIMEOUT_MS);
      /*
       * 旧 Agent 已经停下，先走核心补丁的真正 teardown：它会关闭写句柄、释放
       * scope，并把 Agent/Session 从注册表摘掉。这样后面的 2b 即使找不到写句柄
       * 也没关系；create 新会话时不会撞到旧写句柄，旧日志的内存也能归还。
       */
      const released = await this.releaseLiveAgent(sessionId);
      if (released.released !== true && released.reason !== 'unavailable') {
        this.ctx.logger?.warn?.('session-delete: 释放旧 Agent 失败 ' + sessionId + ': ' + String(released.reason));
      }
    }

    /*
     * 2b. 关掉持久化层的写句柄。
     *
     * 只删注册表条目不会释放进程内那个写句柄：它还占着
     * `sessionPersistence.tracker.writers` 里的 id。不关的话重建时
     * `registerCreated` 会抛 `SessionAlreadyExistsError`（就是 "already exists"
     * 那次失败的原因）。先关再删日志，因为 `close()` 会把缓冲的事件写回去。
     */
    const persistence = ctx.get('sessionPersistence');
    const tracker = persistence === undefined ? undefined : persistence.tracker;
    if (tracker !== undefined && tracker.writers instanceof Map) {
      const writer = tracker.writers.get(sessionId);
      try {
        if (writer !== undefined && writer !== null && typeof writer.close === 'function') {
          await writer.close();
        } else if (writer === null && typeof tracker.releaseClaim === 'function') {
          tracker.releaseClaim(sessionId);
        }
      } catch {
        /* 关不掉仍继续：重建会给出具体原因 */
      }
    }

    /*
     * 3. 把日志目录**挪走**而不是直接删。
     *
     * 重建有可能失败（比如 preset 不可用），直接删会把用户的会话弄丢 ——
     * 挪到备份位置后失败还能放回去，成功了再删备份。
     */
    const directory = await this.findSessionDir(sessionId);
    let backup;
    if (directory !== undefined) {
      try {
        backup = join(this.dshHome(), 'storages', 'session-reset-backups', sessionId + '-' + String(Date.now()));
        await mkdir(dirname(backup), { recursive: true });
        await rename(directory, backup);
      } catch {
        backup = undefined;
        try {
          await rm(directory, { recursive: true, force: true });
        } catch {
          /* 删不掉也无计可施：下面 create 会因日志还在而失败，返回原因 */
        }
      }
    }
    let cacheText;
    try {
      cacheText = await readFile(cached, 'utf8');
    } catch {
      /* 没有缓存 */
    }
    try {
      await rm(cached, { force: true });
    } catch {
      /* 缓存删不掉不影响重建 */
    }

    /*
     * 4. 从内存注册表移除条目。
     *
     * 这是全局唯一能「让同一个 id 重新长出来」的办法：不删的话
     * `claim` 看到活着的 Agent，`reuseLive` 因为会话不是空白而返回 undefined，
     * 接着 `createMinted` 会生成一个新 id。
     */
    const agentEntry = agents !== undefined && agents.store instanceof Map ? agents.store.get(sessionId) : undefined;
    const sessionEntry = sessions !== undefined && sessions.store instanceof Map ? sessions.store.get(sessionId) : undefined;
    if (agents !== undefined && agents.store instanceof Map) agents.store.delete(sessionId);
    if (sessions !== undefined && sessions.store instanceof Map) sessions.store.delete(sessionId);

    /* 5. 用同一个 id 重建。日志已经没了，create 会走 createAgent(same id) 分支。 */
    let created;
    try {
      created = await controller.create({
        sessionId,
        cwd,
        ...agentPreset === undefined ? {} : { agentPreset },
      });
    } catch (error) {
      /*
       * 回滚：把内存条目、日志目录和投影缓存放回去。
       *
       * 只有「重置失败且什么都没丢」才谈得上可以重试；否则一次失败就把
       * 会话的日志删没了，用户能看到的只剩一个打不开的条目。
       */
      if (agents !== undefined && agents.store instanceof Map && agentEntry !== undefined) agents.store.set(sessionId, agentEntry);
      if (sessions !== undefined && sessions.store instanceof Map && sessionEntry !== undefined) sessions.store.set(sessionId, sessionEntry);
      if (backup !== undefined && directory !== undefined) {
        try {
          await rename(backup, directory);
        } catch {
          /* 放不回去就留着备份目录，不覆盖 */
        }
      }
      if (cacheText !== undefined) {
        try {
          await mkdir(dirname(cached), { recursive: true });
          await writeFile(cached, cacheText);
        } catch {
          /* 缓存放不回去不影响日志本身 */
        }
      }
      return { reset: false, reason: 'create-failed: ' + messageOf(error) };
    }

    /* 重建成功：可以把备份删掉了。 */
    if (backup !== undefined) {
      try {
        await rm(backup, { recursive: true, force: true });
      } catch {
        /* 备份删不掉只占空间，不影响会话 */
      }
    }

    /* 6. 恢复标题、取消归档。 */
    if (title !== '') {
      try {
        await controller.rename({ sessionId, title });
      } catch {
        /* 标题恢复失败不算重置失败 */
      }
    }
    /*
     * 6b. 空回合标记。
     *
     * 必须放在取消归档之前：新 Session 此时还受归档门禁保护，不会在标记
     * 之前就有排队的 wake 开始真实回合。补上后它的 `blank` 变为 false，
     * 取消归档回到工作区时会作为普通已有会话显示，而不是被空白过滤规则藏掉。
     */
    const visible = markResetSessionVisible(sessions, agents, sessionId);
    if (!visible) {
      this.ctx.logger?.warn?.('session-delete: 重置后的会话未能标记为非空白，界面可能仍会隐藏它');
    }
    /*
     * 重置后一律取消归档：重置的目的就是「让这个会话重新可用」，
     * 留在归档里既看不见、也会被 `agent/pre-step` 门禁挡住不能发言。
     */
    if (registry !== undefined) {
      try {
        await registry.unarchiveSession(sessionId);
      } catch {
        /* 取消归档失败也不影响会话本身 */
      }
    }
    if (wasPinned && registry !== undefined) {
      try {
        await registry.pinSession(sessionId);
      } catch {
        /* 置顶恢复失败不影响重置结果 */
      }
    }

    return { reset: true, sessionId, created: created?.sessionId === sessionId, visible };
  }

  /**
   * 删除会话里指定的一轮对话（不删除会话本身）。
   *
   * 请求形状：`{ sessionId, turn?, stopActivity? }`。`turn` 是日志里的回合号；
   * 省略时删最新一轮（输入框按钮在未选中轮次卡片时的默认行为）。
   * 具体的安全替换、回滚和恢复流程在 `turn-delete.js`。
   * @param request - 线缆请求。
   * @returns `{ deleted: true, ... }`，或 `{ deleted: false, reason, message? }`。
   */
  async deleteTurn(request) {
    return deleteTurnImpl(this, request);
  }

  /**
   * Permanently delete one Session.
   *
   * A running Session is refused unless the caller passes `stopActivity`, which
   * is what the dialog's "stop and delete" offers: the work is stopped and then
   * the log is removed. An unknown Session is reported as absent instead of
   * failing, so a stale row can be cleared.
   * @param request - the wire request carrying `sessionId` and optional `stopActivity`.
   * @returns a plain JSON outcome: `deleted`, and on refusal why.
   */
  async delete(request) {
    const sessionId = request === null || typeof request !== 'object' ? undefined : request.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') return { deleted: false, reason: 'invalid' };
    const stopActivity = request.stopActivity === true;
    const agent = this.agentOf(sessionId);
    if (agent !== undefined && agent.status === 'running' && !stopActivity) return { deleted: false, reason: 'running' };

    const failures = [];
    if (agent !== undefined) failures.push(...(await this.guard(sessionId, agent)));

    const directory = await this.findSessionDir(sessionId);
    if (directory === undefined) {
      if (agent !== undefined) {
        const released = await this.releaseLiveAgent(sessionId);
        if (released.released !== true && released.reason !== 'unavailable') {
          failures.push('release: ' + String(released.reason));
        }
      }
      return { deleted: false, reason: 'missing', failures };
    }

    /*
     * 先释放活 Agent，再删日志：teardown 会关闭写句柄并解除 AgentLoop 内部
     * 对完整 Session 日志的引用；否则即使磁盘日志删了，内存也还占着。
     * 放在 rm 之前，避免关闭句柄时把缓冲事件又写回已删除目录。
     */
    if (agent !== undefined) {
      const released = await this.releaseLiveAgent(sessionId);
      if (released.released !== true && released.reason !== 'unavailable') {
        failures.push('release: ' + String(released.reason));
      }
    }

    await rm(directory, { recursive: true, force: true });
    failures.push(...(await this.cleanup(sessionId, agent !== undefined)));
    return { deleted: true, sessionId, directory, guarded: agent !== undefined, failures };
  }
}

Object.defineProperty(SessionDeleteService.prototype, REMOTE_METHODS, {
  configurable: true,
  value: REMOTE_MARKERS,
});

/**
 * Register the Session deletion Service so the Gateway can resolve
 * `sessionDelete/delete` for this Client.
 *
 * `ctx.provide` registers the value under a Cordis service key owned by this
 * plugin's fiber, and the hand-written `typertRemote` binding plus the
 * prototype markers above are exactly what the Gateway's source-mode discovery
 * reads; nothing else about the generated Remote machinery is required.
 * @param ctx - Host Context of this plugin row.
 */
export function apply(ctx) {
  const service = new SessionDeleteService(ctx);
  Object.defineProperty(service, 'typertRemote', {
    configurable: true,
    value: Object.freeze({ service, serviceKey: SERVICE_KEY, namespace: SERVICE_KEY }),
  });
  ctx.provide(SERVICE_KEY, service);
}
