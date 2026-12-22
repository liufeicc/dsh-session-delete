/**
 * 删除一个已完成回合的纯日志改写逻辑。
 *
 * 会话日志是只追加的事件序列，删除中间一轮不能简单截断；这里把完整事件表
 * 当成一份可重写的数据，返回一份仍然满足 DSH 读取器约束的新事件表。
 *
 * 改写规则：
 *   - 删除目标回合的 `turn/start` 到 `turn/end` 之间所有对话内容事件
 *     （用户消息、助手消息、工具调用、步骤边界、请求头、压缩、命令/交付/反馈等）；
 *   - 会话状态类事件（目标、日程、模式、模型、权限、todo、任务、子代理目录、
 *     收件箱、后台任务、标题、图片卸载等）保留，避免删一轮对话顺手改掉会话设置；
 *   - 后面的回合整体前移一轮：所有顶层 `data.turn` 大于目标回合的数字减一；
 *   - 被删事件留下的 seq 空洞通过重映射补齐；标题消息引用、压缩范围、图片卸载、
 *     命令来源、开发者消息的 headerSeq 等引用同步重映射；
 *   - 跨回合的压缩/裁剪若覆盖了被删回合的内容，整组丢弃，避免摘要里继续残留
 *     已删对话；替换型 surface 事件在重映射后的表面上重算区间；
 *   - 收件箱 splice 事件保留（否则待处理消息会被重新认领），但被删提问的正文
 *     从插入快照里清空，内存与界面都不再出现；
 *   - 原会话标题若因引用被删消息而失去来源，追加一条用户标题事件保留同一个标题。
 *
 * 本文件不依赖任何 DSH 包，方便离线测试；Host 侧只消费它返回的事件表。
 *
 * @module @local/dsh-session-delete/turn-rewrite
 */

/** 会进入模型可见表面的会话事件类型。 */
const SURFACE_TYPES = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/result',
]);

/**
 * 目标回合内部需要保留的会话状态事件。
 *
 * 不在此集合、也不是 plugin 记录的回合内事件都随该轮删除。这里刻意做成
 * 「保留白名单」：新版本新增的对话内容事件默认被删掉，而不是默认留下。
 */
const KEEP_IN_TURN = new Set([
  'agent-preset/selected',
  'agent/inbox/spliced',
  'approval/policy',
  'goal/change',
  'image/offload',
  'job/registered',
  'job/settled',
  'model/selection',
  'permission/preset',
  'plan/mode',
  'sandbox/mode',
  'schedule/change',
  'session-log-deepseek/delivery-accepted',
  'session/end-seed',
  'session/title',
  'session/title-llm-request',
  'subagent/catalog',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'team/member',
  'team/task',
  'team/message/queued',
  'team/message/delivered',
  'todo/write',
  'working-directory/change',
]);

/** 改写失败时带稳定 reason，Host 直接回给客户端。 */
export class TurnRewriteError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'TurnRewriteError';
    this.code = code;
  }
}

/** 是否是携带 surfaceOp / sourceEventSeqs 的消息事件。 */
function isSurfaceEvent(event) {
  return SURFACE_TYPES.has(event.type);
}

/** 取事件顶层的回合号（没有则为 undefined）。 */
function turnOf(event) {
  const value = event?.data?.turn;
  return typeof value === 'number' ? value : undefined;
}

/**
 * 原始日志的 surface 折叠：记录每个替换型事件当时遮住的表面节点。
 *
 * 这是后面重算替换区间的唯一依据；只读，不改事件。
 * @param events - 原始连续事件表。
 * @returns Map<替换事件 seq, 被遮住的旧 seq 数组>。
 */
function foldOriginalSurface(events) {
  const surface = [];
  const position = new Map();
  const shadows = new Map();
  /** 把新表面节点放进数组并维护索引（顺序变化时整体重建）。 */
  const rebuild = () => {
    position.clear();
    for (let index = 0; index < surface.length; index += 1) position.set(surface[index], index);
  };
  for (const event of events) {
    if (!isSurfaceEvent(event)) continue;
    const op = event.surfaceOp;
    if (op === 'append') {
      surface.push(event.seq);
      position.set(event.seq, surface.length - 1);
      continue;
    }
    if (op === null || typeof op !== 'object' || op.op !== 'replace') {
      throw new TurnRewriteError('invalid-log', `事件 ${event.seq} 的 surfaceOp 非法`);
    }
    const start = position.get(op.startSeq);
    const end = position.get(op.endSeq);
    if (start === undefined || end === undefined || end < start) {
      throw new TurnRewriteError('invalid-log', `事件 ${event.seq} 的替换区间不在当前表面上`);
    }
    shadows.set(event.seq, surface.slice(start, end + 1));
    surface.splice(start, end - start + 1, event.seq);
    rebuild();
  }
  return shadows;
}

/**
 * 计算替换事件在删掉部分事件后真正需要遮住的旧事件集合。
 *
 * 若原区间里包含一个被丢弃的替换事件，它当初遮住的节点会重新回到表面，
 * 因此要递归展开，直到只剩仍然存活的事件。
 * @param shadowed - 替换事件原本遮住的旧 seq 列表。
 * @param shadows - 全部替换事件的原始遮挡表。
 * @param removed - 已决定删除的事件 seq 集合。
 * @returns 仍然存活、需要被遮住的旧 seq 列表。
 */
function survivingTargets(shadowed, shadows, removed) {
  const result = new Set();
  const stack = [...shadowed];
  while (stack.length > 0) {
    const seq = stack.pop();
    if (removed.has(seq)) {
      const nested = shadows.get(seq);
      if (nested !== undefined) for (const item of nested) stack.push(item);
      continue;
    }
    result.add(seq);
  }
  return [...result];
}

/** 压缩摘要或裁剪事件是否引用了将被删掉的事件。 */
function rangeIntersectsRemoved(event, removed) {
  const data = event.data;
  if (data === null || typeof data !== 'object') return false;
  if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.some((seq) => removed.has(seq))) return true;
  const range = data.shadowedRange;
  return range !== null && typeof range === 'object'
    && (removed.has(range.start) || removed.has(range.end));
}

/** 事件数据里是否有 tool-addition 内容块（决定 headerSeq 缺失时能否只删字段）。 */
function hasToolAddition(event) {
  const content = event?.data?.message?.content;
  return Array.isArray(content) && content.some((block) => block?.type === 'tool-addition');
}

/** 是否在目标回合里丢弃该事件。 */
function shouldDropInsideTurn(event) {
  if (event.type.startsWith('plugin:')) return false;
  if (KEEP_IN_TURN.has(event.type)) return false;
  return true;
}

/** 找到指定回合的开始、结束下标。 */
function findTurnRange(events, turnNumber) {
  let start = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === 'turn/start' && event.data?.turn === turnNumber) {
      if (start !== -1) throw new TurnRewriteError('invalid-log', `回合 ${turnNumber} 有重复的 turn/start`);
      start = index;
    }
  }
  if (start === -1) throw new TurnRewriteError('missing', `找不到回合 ${turnNumber}`);
  let end = -1;
  for (let index = start + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === 'turn/end' && event.data?.turn === turnNumber) {
      end = index;
      break;
    }
  }
  if (end === -1) throw new TurnRewriteError('open', `回合 ${turnNumber} 还没有结束`);
  return { start, end };
}

/**
 * 从事件表构建压缩组索引（start/summary/end 加上对应的 checkpoint 替换）。
 * @param events - 原始事件表。
 * @returns Map<compactionId, seq[]>。
 */
function buildCompactionGroups(events) {
  const groups = new Map();
  const add = (id, seq) => {
    if (typeof id !== 'string' || id === '') return;
    let list = groups.get(id);
    if (list === undefined) {
      list = [];
      groups.set(id, list);
    }
    list.push(seq);
  };
  for (const event of events) {
    if (event.type === 'compaction/start' || event.type === 'compaction/summary' || event.type === 'compaction/end') {
      add(event.data?.compactionId, event.seq);
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint') {
      add(event.data.source.compactionId, event.seq);
    }
  }
  return groups;
}

/** 把旧 seq 数组按映射过滤/重编号；删除的引用直接丢掉。 */
function remapSeqList(list, removed, oldToNew) {
  if (!Array.isArray(list)) return list;
  const out = [];
  for (const seq of list) {
    if (removed.has(seq)) continue;
    const next = oldToNew.get(seq);
    if (next !== undefined) out.push(next);
  }
  return out;
}

/**
 * 给一个存活事件生成新对象：重编号并修正其数据里所有已知的 seq 引用。
 * 事件未改动的字段直接共享原始 JSON 对象，避免整张表深拷贝造成内存峰值。
 * @param event - 旧事件。
 * @param context - 映射、删除集合、回合号、替换区间等。
 * @returns 新事件对象。
 */
function rebuildEvent(event, context) {
  const { removed, oldToNew, targetTurn, replaceSpans, deletedUserMessageIds } = context;
  let data = event.data;
  const cloneData = () => (data !== null && typeof data === 'object' && !Array.isArray(data) ? { ...data } : data);

  /* 后面回合的回合号统一前移一位；目标回合号本身不再存在于存活事件里。 */
  if (data !== null && typeof data === 'object' && !Array.isArray(data)
    && typeof data.turn === 'number' && data.turn > targetTurn) {
    data = { ...data, turn: data.turn - 1 };
  }

  switch (event.type) {
    case 'session/title': {
      if (Array.isArray(data?.messageSeqs)) {
        data = { ...cloneData(), messageSeqs: remapSeqList(data.messageSeqs, removed, oldToNew) };
      }
      break;
    }
    case 'session/title-llm-request': {
      if (Array.isArray(data?.messageSeqs)) {
        data = { ...cloneData(), messageSeqs: remapSeqList(data.messageSeqs, removed, oldToNew) };
      }
      break;
    }
    case 'developer/message': {
      if (data !== null && typeof data === 'object' && data.headerSeq !== undefined) {
        if (removed.has(data.headerSeq)) {
          const next = { ...data };
          delete next.headerSeq;
          data = next;
        } else {
          data = { ...data, headerSeq: oldToNew.get(data.headerSeq) };
        }
      }
      break;
    }
    case 'command/done': {
      if (data !== null && typeof data === 'object' && data.sourceEventSeq !== undefined) {
        if (removed.has(data.sourceEventSeq)) {
          const next = { ...data };
          delete next.sourceEventSeq;
          data = next;
        } else {
          data = { ...data, sourceEventSeq: oldToNew.get(data.sourceEventSeq) };
        }
      }
      break;
    }
    case 'compaction/summary':
    case 'compaction/prune': {
      const range = data.shadowedRange;
      const mappedRange = range === null || typeof range !== 'object'
        ? range
        : { ...range, start: oldToNew.get(range.start), end: oldToNew.get(range.end) };
      data = {
        ...cloneData(),
        ...(Array.isArray(data.shadowedSeqs) ? { shadowedSeqs: remapSeqList(data.shadowedSeqs, removed, oldToNew) } : {}),
        ...(mappedRange === undefined ? {} : { shadowedRange: mappedRange }),
      };
      break;
    }
    case 'image/offload': {
      if (Array.isArray(data?.targets)) {
        data = {
          ...cloneData(),
          targets: data.targets
            .filter((target) => !removed.has(target.seq))
            .map((target) => ({ ...target, seq: oldToNew.get(target.seq) })),
        };
      }
      break;
    }
    case 'session-log-deepseek/delivery-accepted': {
      if (data !== null && typeof data === 'object' && data.throughSeq !== undefined) {
        data = { ...data, throughSeq: oldToNew.get(data.throughSeq) };
      }
      break;
    }
    case 'plugin:translator/result': {
      if (data !== null && typeof data === 'object' && data.requestSeq !== undefined) {
        data = { ...data, requestSeq: oldToNew.get(data.requestSeq) };
      }
      break;
    }
    case 'agent/inbox/spliced': {
      /* 保留 splice 让收件箱状态一致；清空被删提问的正文，避免日志/界面残留。 */
      if (Array.isArray(data?.inserted) && deletedUserMessageIds.size > 0
        && data.inserted.some((message) => deletedUserMessageIds.has(message?.id))) {
        data = {
          ...cloneData(),
          inserted: data.inserted.map((message) => (
            deletedUserMessageIds.has(message?.id) ? { ...message, content: [] } : message
          )),
        };
      }
      break;
    }
    default:
      break;
  }

  const rebuilt = {
    type: event.type,
    seq: oldToNew.get(event.seq),
    time: event.time,
    data,
  };
  if (event.ignorable === true) rebuilt.ignorable = true;

  if (isSurfaceEvent(event)) {
    if (event.surfaceOp === 'append') {
      rebuilt.surfaceOp = 'append';
      if (Array.isArray(event.sourceEventSeqs)) {
        const sources = remapSeqList(event.sourceEventSeqs, removed, oldToNew);
        if (sources.length > 0) rebuilt.sourceEventSeqs = sources;
      }
    } else if (event.surfaceOp !== null && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const span = replaceSpans.get(event.seq);
      if (span === undefined || span.length === 0) {
        throw new TurnRewriteError('invalid-rewrite', `替换事件 ${event.seq} 在改写后已没有可替换节点`);
      }
      rebuilt.surfaceOp = {
        op: 'replace',
        startSeq: oldToNew.get(span[0]),
        endSeq: oldToNew.get(span[span.length - 1]),
      };
      if (event.type !== 'assistant/message') rebuilt.sourceEventSeqs = span.map((seq) => oldToNew.get(seq));
    }
  }
  return rebuilt;
}

/**
 * 删除指定回合，返回一份新的连续事件表。
 *
 * 调用方须保证该回合已经结束（`turn/end` 已落盘）；会话运行中请先停止并等待。
 * 本函数只做纯计算，不读写磁盘。
 *
 * @param events - 原始事件表（seq 连续，从 0 开始）。
 * @param turnNumber - 要删除的回合号（从 1 开始）。
 * @returns `{ events, removedCount, turn, title, inheritedEventCount }`。
 * @throws {TurnRewriteError} reason 为 `missing` / `open` / `invalid-log` 等。
 */
export function removeTurnFromEvents(events, turnNumber) {
  if (!Number.isInteger(turnNumber) || turnNumber < 1) throw new TurnRewriteError('invalid');
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.seq !== index) {
      throw new TurnRewriteError('invalid-log', `事件 seq 不连续：位置 ${index} 是 ${String(events[index]?.seq)}`);
    }
  }
  const { start, end } = findTurnRange(events, turnNumber);
  const shadows = foldOriginalSurface(events);
  const compactionGroups = buildCompactionGroups(events);
  const removed = new Set();

  /* 1. 回合内事件：对话内容全删，会话状态白名单保留；任何 turn 字段等于目标回合的幸存事件也删掉。 */
  for (let index = start; index <= end; index += 1) {
    const event = events[index];
    if (shouldDropInsideTurn(event)) removed.add(event.seq);
  }
  for (const event of events) {
    if (turnOf(event) === turnNumber) removed.add(event.seq);
  }

  /* 被删的人类提问消息 id：用于清空收件箱插入快照里的重复正文。 */
  const deletedUserMessageIds = new Set();
  for (let index = start; index <= end; index += 1) {
    const event = events[index];
    if (event.type === 'user/message' && event.data?.source?.kind === 'user' && typeof event.data.id === 'string') {
      deletedUserMessageIds.add(event.data.id);
    }
  }

  /*
   * 迭代删除直到稳定：
   *   - 压缩组任一成员被删，或摘要覆盖了被删事件 → 整组删除；
   *   - 裁剪事件覆盖被删事件 → 删除；
   *   - 开发者消息失去 headerSeq 且带 tool-addition → 删除整条消息；
   *   - 标题/标题请求/图片卸载/投递标记失去引用 → 删除或过滤；
   *   - 替换型 surface 事件在重放后找不到可替换节点 → 删除该替换。
   * 每轮至少删一个事件，事件数有限，必然收敛。
   */
  let changed = true;
  while (changed) {
    changed = false;

    for (const [id, seqs] of compactionGroups) {
      if (seqs.every((seq) => removed.has(seq))) continue;
      let affected = seqs.some((seq) => removed.has(seq));
      if (!affected) {
        for (const seq of seqs) {
          const event = events[seq];
          if (event.type === 'compaction/summary' && rangeIntersectsRemoved(event, removed)) {
            affected = true;
            break;
          }
        }
      }
      if (!affected) continue;
      for (const seq of seqs) {
        if (!removed.has(seq)) {
          removed.add(seq);
          changed = true;
        }
      }
    }

    for (const event of events) {
      if (removed.has(event.seq)) continue;
      if (event.type === 'compaction/prune' && rangeIntersectsRemoved(event, removed)) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'developer/message' && event.data?.headerSeq !== undefined
        && removed.has(event.data.headerSeq) && hasToolAddition(event)) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'session/title-llm-request'
        && Array.isArray(event.data?.messageSeqs)
        && event.data.messageSeqs.some((seq) => removed.has(seq))) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'session/title'
        && Array.isArray(event.data?.messageSeqs)
        && event.data.source?.kind !== 'user'
        && event.data.messageSeqs.every((seq) => removed.has(seq))) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'image/offload'
        && Array.isArray(event.data?.targets)
        && event.data.targets.length > 0
        && event.data.targets.every((target) => removed.has(target.seq))) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'session-log-deepseek/delivery-accepted'
        && removed.has(event.data?.throughSeq)) {
        removed.add(event.seq);
        changed = true;
      } else if (event.type === 'plugin:translator/result'
        && removed.has(event.data?.requestSeq)) {
        removed.add(event.seq);
        changed = true;
      }
    }

    /* 在「存活事件」上重放表面，判断哪些替换事件已经没有可替换的节点。 */
    const surface = [];
    const present = new Set();
    for (const event of events) {
      if (removed.has(event.seq) || !isSurfaceEvent(event)) continue;
      if (event.surfaceOp === 'append') {
        surface.push(event.seq);
        present.add(event.seq);
        continue;
      }
      const targets = survivingTargets(shadows.get(event.seq) ?? [], shadows, removed)
        .filter((seq) => present.has(seq));
      if (targets.length === 0) {
        removed.add(event.seq);
        changed = true;
        continue;
      }
      const positions = targets.map((seq) => surface.indexOf(seq)).sort((left, right) => left - right);
      const first = positions[0];
      const last = positions[positions.length - 1];
      const replaced = surface.slice(first, last + 1);
      for (const seq of replaced) present.delete(seq);
      surface.splice(first, last - first + 1, event.seq);
      present.add(event.seq);
    }
  }

  const survivors = events.filter((event) => !removed.has(event.seq));
  const oldToNew = new Map(survivors.map((event, index) => [event.seq, index]));

  /* 最终重放一次，得到每个替换事件在新表面上的精确区间。 */
  const finalSurface = [];
  const finalPresent = new Set();
  const replaceSpans = new Map();
  for (const event of survivors) {
    if (!isSurfaceEvent(event)) continue;
    if (event.surfaceOp === 'append') {
      finalSurface.push(event.seq);
      finalPresent.add(event.seq);
      continue;
    }
    const targets = survivingTargets(shadows.get(event.seq) ?? [], shadows, removed)
      .filter((seq) => finalPresent.has(seq));
    if (targets.length === 0) throw new TurnRewriteError('invalid-rewrite', `替换事件 ${event.seq} 找不到可替换节点`);
    const positions = targets.map((seq) => finalSurface.indexOf(seq)).sort((left, right) => left - right);
    const first = positions[0];
    const last = positions[positions.length - 1];
    const span = finalSurface.slice(first, last + 1);
    replaceSpans.set(event.seq, span);
    for (const seq of span) finalPresent.delete(seq);
    finalSurface.splice(first, last - first + 1, event.seq);
    finalPresent.add(event.seq);
  }

  const context = { removed, oldToNew, targetTurn: turnNumber, replaceSpans, deletedUserMessageIds };
  const rewritten = survivors.map((event) => rebuildEvent(event, context));

  /*
   * 标题保底：若原来最新标题事件因引用被删消息而被去掉，追加一条用户标题事件，
   * 让会话名保持不变（用户标题的 messageSeqs 必须为空）。
   */
  const originalTitles = events.filter((event) => event.type === 'session/title');
  const lastTitle = originalTitles.at(-1);
  if (lastTitle !== undefined && typeof lastTitle.data?.title === 'string' && lastTitle.data.title !== '') {
    const lastSurvivingTitle = rewritten.filter((event) => event.type === 'session/title').at(-1);
    if (lastSurvivingTitle === undefined || lastSurvivingTitle.data?.title !== lastTitle.data.title) {
      rewritten.push({
        type: 'session/title',
        seq: rewritten.length,
        time: lastTitle.time,
        data: { title: lastTitle.data.title, messageSeqs: [], source: { kind: 'user' } },
      });
    }
  }

  /* 重新推导 seeded 会话的继承切分：它由 inherited end-seed 标记的位置决定。 */
  const inheritedMarker = rewritten.find((event) => event.type === 'session/end-seed' && event.data?.inherited === true);
  const inheritedEventCount = inheritedMarker === undefined ? 0 : inheritedMarker.seq;
  const isSeeded = events.some((event) => event.type === 'session/end-seed' && event.data?.inherited === true);
  if (isSeeded && inheritedMarker === undefined) {
    throw new TurnRewriteError('invalid-rewrite', '分叉会话丢失了继承结束标记');
  }
  if (!isSeeded && inheritedMarker !== undefined) {
    throw new TurnRewriteError('invalid-rewrite', '非分叉会话出现了继承结束标记');
  }

  return {
    events: rewritten,
    removedCount: removed.size,
    turn: turnNumber,
    title: lastTitle?.data?.title,
    inheritedEventCount,
    isSeeded,
  };
}

export const __test = { KEEP_IN_TURN };
