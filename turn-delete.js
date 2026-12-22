/**
 * 删除一轮对话的 Host 操作。
 *
 * 真正的改写逻辑在 `turn-rewrite.js`（纯计算）；这里负责「安全地换上新的日志」：
 *   1. 运行中的会话按用户选择先停活动并归档（防止旧 Agent / 定时唤醒继续写入）；
 *   2. 读取完整事件表并用纯函数算出删掉目标回合后的新事件表；
 *   3. 关闭持久化写句柄，把旧日志目录挪到备份位置（失败可回滚），清投影缓存；
 *   4. 从内存注册表移除旧 Agent / Session 条目，用同一个 session id 写入新日志；
 *   5. `sessionController.resolveAgent` 按正常恢复流程把新日志重新载入；
 *      模型的上下文来自 surface 折叠结果，所以被删回合既不在界面历史里，
 *      也不会再进入模型记忆；
 *   6. 成功才删备份并恢复归档/置顶状态；任一步失败都把旧日志、缓存和内存条目放回去。
 *
 * 本文件不直接依赖 `@deepseek-ai/*`（手工组合包无法解析这个全局安装路径），
 * 只通过 `ctx.get(...)` 使用已经挂载的 Host 服务。
 *
 * @module @local/dsh-session-delete/turn-delete
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { removeTurnFromEvents } from './turn-rewrite.js';

/** 停止活动后等待 Agent 静默的上限。 */
const IDLE_TIMEOUT_MS = 5000;

/** 从任意抛出物里取可读文本。 */
function messageOf(reason) {
  return reason instanceof Error ? reason.message : String(reason);
}

/** 最多等 `ms` 毫秒，但允许 `work` 提前结束。 */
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

/** 读取当前会话的不可变头部和完整事件表；优先用已挂载的内存快照。 */
async function inspectSession(service, controller, sessionId) {
  const result = await controller.inspect(sessionId);
  if (result === null || typeof result !== 'object') return undefined;
  const meta = result.meta;
  const events = Array.isArray(result.events) ? [...result.events] : undefined;
  if (meta === undefined || events === undefined) return undefined;
  return { meta, events, inheritedEventCount: result.inheritedEventCount ?? 0 };
}

/** 关闭该会话在持久化层的写句柄，避免重建时仍被占用。 */
async function closeWriter(persistence, sessionId) {
  const tracker = persistence === undefined ? undefined : persistence.tracker;
  if (tracker === undefined || !(tracker.writers instanceof Map)) return;
  const writer = tracker.writers.get(sessionId);
  try {
    if (writer !== undefined && writer !== null && typeof writer.close === 'function') {
      await writer.close();
    } else if (writer === null && typeof tracker.releaseClaim === 'function') {
      tracker.releaseClaim(sessionId);
    }
  } catch {
    /* 关不掉时后面 create 会给出具体原因；这里不掩盖原始错误 */
  }
}

/** 找到最后一条项目边界上的标题文字，用于日志里完全没有标题事件时兜底。 */
function lastTitleOf(events) {
  const title = events.filter((event) => event.type === 'session/title').at(-1);
  return typeof title?.data?.title === 'string' ? title.data.title : undefined;
}

/**
 * 执行删除一轮对话。
 * @param service - `SessionDeleteService` 实例（复用其 dshHome / findSessionDir / agentOf）。
 * @param request - `{ sessionId, turn?, stopActivity? }`。
 * @returns `{ deleted: true, ... }` 或 `{ deleted: false, reason, message? }`。
 */
export async function deleteTurnImpl(service, request) {
  if (request === null || typeof request !== 'object') return { deleted: false, reason: 'invalid' };
  const sessionId = request.sessionId;
  if (typeof sessionId !== 'string' || sessionId === '') return { deleted: false, reason: 'invalid' };
  let targetTurn = request.turn;
  if (targetTurn === undefined || targetTurn === null) {
    targetTurn = undefined;
  } else if (!Number.isInteger(targetTurn) || targetTurn < 1) {
    return { deleted: false, reason: 'invalid' };
  }
  const stopActivity = request.stopActivity === true;

  const ctx = service.ctx;
  const agents = ctx.get('agents');
  const sessions = ctx.get('sessions');
  const registry = ctx.get('workspaceRegistry');
  const controller = ctx.get('sessionController');
  const persistence = ctx.get('sessionPersistence');
  if (controller === undefined) return { deleted: false, reason: 'no-session-controller' };

  const agent = service.agentOf(sessionId);
  if (agent !== undefined && agent.status === 'running' && !stopActivity) {
    return { deleted: false, reason: 'running' };
  }

  /* 提前识别子代理会话：它们由父会话管理，不能走普通的恢复路径。 */
  let header = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId)?.header : undefined;
  if (header === undefined && agent?.session?.header !== undefined) header = agent.session.header;
  if (header?.origin === 'subagent') return { deleted: false, reason: 'subagent' };

  const wasPinned = registry !== undefined
    && Array.isArray(registry.pinnedSessionIds)
    && registry.pinnedSessionIds.includes(sessionId);
  const wasArchived = registry !== undefined
    && Array.isArray(registry.archivedSessionIds)
    && registry.archivedSessionIds.includes(sessionId);

  /* 运行中/有存活 Agent 时先停活动并归档；这是防止旧 Agent 继续写日志的守卫。 */
  let archivedForGuard = false;
  if (agent !== undefined && registry !== undefined) {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true });
      archivedForGuard = true;
    } catch {
      /* 归档失败仍尽量等它空闲；下面真正改写前还会检查回合是否已闭合 */
    }
  }
  if (agent !== undefined) {
    await settled(typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined, IDLE_TIMEOUT_MS);
  }

  /** 恢复这次守卫动作前的归档/置顶状态（失败路径和提前返回都用它）。 */
  const restoreGuardState = async () => {
    if (archivedForGuard && !wasArchived && registry !== undefined) {
      try {
        await registry.unarchiveSession(sessionId);
      } catch {
        /* 恢复失败不影响回滚结果 */
      }
    }
    if (wasPinned && registry !== undefined) {
      try {
        await registry.pinSession(sessionId);
      } catch {
        /* 置顶恢复失败不影响回滚结果 */
      }
    }
  };

  /* 读取完整日志，决定要删除哪一轮。没有显式选择时删最新一轮。 */
  let inspection;
  try {
    inspection = await inspectSession(service, controller, sessionId);
  } catch (error) {
    await restoreGuardState();
    return { deleted: false, reason: 'inspect-failed', message: messageOf(error) };
  }
  if (inspection === undefined) {
    await restoreGuardState();
    return { deleted: false, reason: 'missing' };
  }
  const meta = inspection.meta;
  if (meta.origin === 'subagent') {
    await restoreGuardState();
    return { deleted: false, reason: 'subagent' };
  }
  if (meta.version !== undefined && meta.version !== 4) {
    await restoreGuardState();
    return { deleted: false, reason: 'unsupported-format' };
  }
  if (targetTurn === undefined) {
    const starts = inspection.events.filter((event) => event.type === 'turn/start');
    const lastStart = starts.at(-1);
    if (lastStart === undefined) {
      await restoreGuardState();
      return { deleted: false, reason: 'missing' };
    }
    targetTurn = lastStart.data?.turn;
  }

  let rewritten;
  try {
    rewritten = removeTurnFromEvents(inspection.events, targetTurn);
  } catch (error) {
    await restoreGuardState();
    return {
      deleted: false,
      reason: typeof error?.code === 'string' ? error.code : 'rewrite-failed',
      message: messageOf(error),
    };
  }
  if (Boolean(meta.isSeeded) !== rewritten.isSeeded) {
    await restoreGuardState();
    return { deleted: false, reason: 'invalid-log', message: 'seeded 标记与日志不一致' };
  }

  const inheritedEventCount = rewritten.isSeeded ? rewritten.inheritedEventCount : 0;
  const cached = join(service.dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json');

  /*
   * 先关闭写句柄，再找目录/挪目录：close() 会把会话里缓冲的事件刷回磁盘并
   * 物化尚未落盘的日志；如果先挪目录再关，缓冲数据会写到旧路径或丢失。
   */
  await closeWriter(persistence, sessionId);
  const directory = await service.findSessionDir(sessionId);

  /* 先把旧日志挪到备份位置；这一步失败但不影响旧目录时返回，保留原会话。 */
  let backup;
  if (directory !== undefined) {
    const candidate = join(
      service.dshHome(),
      'storages',
      'session-turn-backups',
      sessionId + '-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8),
    );
    try {
      await mkdir(dirname(candidate), { recursive: true });
      await rename(directory, candidate);
      backup = candidate;
    } catch {
      backup = undefined;
      try {
        await rm(directory, { recursive: true, force: true });
      } catch {
        await restoreGuardState();
        return { deleted: false, reason: 'backup-failed', message: '无法移走旧会话日志' };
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

  const agentEntry = agents !== undefined && agents.store instanceof Map ? agents.store.get(sessionId) : undefined;
  const sessionEntry = sessions !== undefined && sessions.store instanceof Map ? sessions.store.get(sessionId) : undefined;
  if (agents !== undefined && agents.store instanceof Map) agents.store.delete(sessionId);
  if (sessions !== undefined && sessions.store instanceof Map) sessions.store.delete(sessionId);

  /** 写入新日志并恢复 Agent；失败时回滚旧日志、缓存和内存条目。 */
  let handle;
  let failure;
  try {
    if (persistence === undefined || typeof persistence.create !== 'function') {
      throw new Error('没有可用的会话持久化服务');
    }
    const headerToWrite = { ...meta, version: meta.version ?? 4 };
    handle = await persistence.create(headerToWrite, { inheritedEventCount });
    if (rewritten.events.length > 0) await handle.append(rewritten.events);
    await handle.close();
    handle = undefined;

    const resolved = await controller.resolveAgent(sessionId);
    if (resolved === undefined || resolved.error !== undefined || resolved.agent === undefined) {
      throw new Error(resolved?.error?.message ?? '恢复会话失败');
    }
  } catch (error) {
    failure = error;
  }

  if (failure !== undefined) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        /* 尽力关闭 */
      }
    }
    /* 删除新日志目录（它在旧目录原来的位置），再把旧日志放回去。 */
    const newDirectory = directory ?? await service.findSessionDir(sessionId).catch(() => undefined);
    if (newDirectory !== undefined) {
      try {
        await rm(newDirectory, { recursive: true, force: true });
      } catch {
        /* 删不掉新日志时仍尝试恢复备份；两份日志不能靠覆盖混在一起 */
      }
    }
    if (backup !== undefined && directory !== undefined) {
      try {
        await mkdir(dirname(directory), { recursive: true });
        await rename(backup, directory);
      } catch {
        /* 备份还在 session-turn-backups 下，不丢数据 */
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
    if (agents !== undefined && agents.store instanceof Map && agentEntry !== undefined) agents.store.set(sessionId, agentEntry);
    if (sessions !== undefined && sessions.store instanceof Map && sessionEntry !== undefined) sessions.store.set(sessionId, sessionEntry);
    await restoreGuardState();
    return {
      deleted: false,
      reason: 'rewrite-failed',
      message: messageOf(failure),
    };
  }

  if (backup !== undefined) {
    try {
      await rm(backup, { recursive: true, force: true });
    } catch {
      /* 备份删不掉只占空间 */
    }
  }
  await restoreGuardState();

  return {
    deleted: true,
    sessionId,
    turn: rewritten.turn,
    removedEvents: rewritten.removedCount,
    remainingEvents: rewritten.events.length,
    inheritedEventCount,
    title: rewritten.title ?? lastTitleOf(inspection.events),
  };
}
