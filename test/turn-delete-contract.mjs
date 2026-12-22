/**
 * 离线契约测试：Host 侧「删除一轮对话」的安全替换与回滚流程。
 *
 * 用临时目录和假服务驱动真实的 `deleteTurn` 方法，不碰 `$DSH_HOME`。覆盖：
 *   - 成功后：旧日志挪走/备份清理、投影缓存删除、新日志写入、同 id 恢复；
 *   - 运行中拒绝与「停止并删除」；归档/置顶状态恢复；
 *   - 未指定 turn 时删最新一轮；
 *   - 失败回滚：旧日志、缓存、内存条目、归档/置顶状态全部放回；
 *   - 缺失回合、invalid、子代理会话的拒绝路径。
 *
 *   node test/turn-delete-contract.mjs
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SERVICE_KEY, apply } from '../index.js';

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log('ok   ' + label);
    return;
  }
  failures.push(label);
  console.log('FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}
async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 一个两轮的合成日志（足够让改写器与 Host 流程工作，不依赖 DSH 校验器）。 */
function makeEvents() {
  const events = [];
  const push = (type, data, extra = {}) => {
    const event = { type, seq: events.length, time: 1000 + events.length, data: { ...data }, ...extra };
    events.push(event);
    return event.seq;
  };
  push('permission/preset', { preset: 'full-access' });
  for (let turn = 1; turn <= 2; turn += 1) {
    push('turn/start', { turn });
    push('step/start', { turn, step: 1 });
    push('user/message', {
      id: 'u' + String(turn),
      role: 'user',
      content: [{ type: 'text', text: '第 ' + String(turn) + ' 轮提问' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    push('assistant/message', {
      turn,
      step: 1,
      message: {
        id: 'a' + String(turn),
        role: 'assistant',
        content: [{ type: 'text', text: '第 ' + String(turn) + ' 轮回答' }],
        source: { kind: 'model' },
      },
      stream: [],
    }, { surfaceOp: 'append' });
    push('step/end', { turn, step: 1 });
    push('turn/end', { turn, reason: { kind: 'completed' } });
  }
  return events;
}

/**
 * 建一套假 Host。每个场景独立目录与会话状态，行为参数可覆盖。
 * @param options - `{ status?, origin?, resolveError?, pinned?, archived?, omitHeader? }`。
 */
async function setup(options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-turn-delete-'));
  const root = join(base, 'sessions');
  const home = join(base, 'home');
  process.env.DSH_HOME = home;
  const sessionId = 'session-11111111-1111-4111-8111-111111111111';
  const project = '--tmp-project--';
  const directory = join(root, project, sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'OLDLOG');
  const cache = join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json');
  await mkdir(join(cache, '..'), { recursive: true });
  await writeFile(cache, '{"old":true}');

  /** 事件调用顺序记录，用来验证「先关写句柄、后创建新日志、再恢复」。 */
  const calls = [];
  const events = makeEvents();
  let resolveResult = options.resolveError === true
    ? { error: new Error('resolve failed') }
    : { agent: { id: sessionId } };

  const header = {
    version: 4,
    id: sessionId,
    createdAt: 1,
    cwd: '/tmp/proj',
    isSeeded: false,
    delegationDepth: 0,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
  };
  const oldAgent = {
    id: sessionId,
    status: options.status ?? 'idle',
    session: { header },
    whenIdle: () => Promise.resolve(),
  };
  if (options.omitHeader === true) delete oldAgent.session.header;
  const oldSession = { header, id: sessionId };
  const agents = { store: new Map([[sessionId, oldAgent]]), get: (id) => agents.store.get(id) };
  const sessions = {
    store: new Map(options.omitHeader === true ? [] : [[sessionId, oldSession]]),
    get: (id) => sessions.store.get(id),
  };
  const archived = new Set(options.archived === true ? [sessionId] : []);
  const pinned = new Set(options.pinned === true ? [sessionId] : []);
  const registry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archiveSession: async (id, opts) => {
      calls.push('archive:' + id + ':' + String(opts?.stopActivity === true));
      if (opts?.stopActivity === true) oldAgent.status = 'idle';
      archived.add(id);
      pinned.delete(id);
    },
    unarchiveSession: async (id) => {
      calls.push('unarchive:' + id);
      archived.delete(id);
    },
    pinSession: async (id) => {
      calls.push('pin:' + id);
      pinned.add(id);
    },
  };
  /* 真实实现用数组暴露这两个字段；每次读取前同步成当前 Set 的内容。 */
  Object.defineProperty(registry, 'archivedSessionIds', {
    get: () => [...archived],
    configurable: true,
  });
  Object.defineProperty(registry, 'pinnedSessionIds', {
    get: () => [...pinned],
    configurable: true,
  });

  const writers = new Map([[sessionId, {
    close: async () => {
      calls.push('writer.close');
    },
  }]]);
  const appended = [];
  const persistence = {
    root,
    tracker: { writers },
    create: async (meta, createOptions) => {
      calls.push('create:' + meta.id + ':v' + String(meta.version) + ':inh' + String(createOptions?.inheritedEventCount));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'NEWLOG');
      return {
        append: async (batch) => {
          calls.push('append:' + String(batch.length));
          appended.push(...batch);
        },
        close: async () => {
          calls.push('handle.close');
        },
      };
    },
  };

  let inspected = 0;
  const controller = {
    inspect: async (id) => {
      calls.push('inspect:' + id);
      inspected += 1;
      return {
        meta: { ...header, ...(options.omitHeader === true ? { origin: 'x' } : {}) },
        inheritedEventCount: 0,
        events: structuredClone(events),
      };
    },
    resolveAgent: async (id) => {
      calls.push('resolve:' + id);
      return resolveResult;
    },
  };
  const services = {
    sessionController: controller,
    sessionPersistence: persistence,
    agents,
    sessions,
    workspaceRegistry: registry,
  };
  const ctx = {
    get: (name) => services[name],
    provide: (name, value) => {
      ctx.provided.set(name, value);
    },
    provided: new Map(),
  };
  apply(ctx);
  const service = ctx.provided.get(SERVICE_KEY);
  return {
    base, root, home, sessionId, directory, cache, calls, events, service, header,
    agents, sessions, registry, archived, pinned, persistence, writers, appended,
    get inspected() { return inspected; },
    setResolveError(value) {
      resolveResult = value ? { error: new Error('resolve failed') } : { agent: { id: sessionId } };
    },
    async cleanup() {
      await rm(base, { recursive: true, force: true });
    },
  };
}

try {
  /* ---------- 成功删除第一轮 ---------- */
  {
    const h = await setup({ pinned: true });
    const out = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 1 });
    check('成功删除返回 deleted=true', out.deleted === true && out.turn === 1, JSON.stringify(out));
    check('先关旧写句柄、再创建新日志、写入后恢复 Agent',
      h.calls.indexOf('writer.close') < h.calls.findIndex((call) => call.startsWith('create:'))
      && h.calls.findIndex((call) => call.startsWith('create:')) < h.calls.findIndex((call) => call.startsWith('append:'))
      && h.calls.findIndex((call) => call.startsWith('append:')) < h.calls.findIndex((call) => call.startsWith('resolve:')));
    check('新日志由同一个 session id/cwd、未 seeded 写入', h.calls.some((call) => call.startsWith('create:' + h.sessionId + ':v4:inh0')));
    check('新日志里第一轮消失、第二轮前移为第 1 轮',
      !h.appended.some((event) => event.type === 'user/message' && event.data.id === 'u1')
      && h.appended.some((event) => event.type === 'user/message' && event.data.id === 'u2' && event.data.source?.kind === 'user')
      && h.appended.some((event) => event.type === 'turn/start' && event.data.turn === 1));
    check('旧日志目录已换成新日志', (await readFile(join(h.directory, 'session.v4.jsonl.zstd'), 'utf8')) === 'NEWLOG');
    check('投影缓存被清掉', (await exists(h.cache)) === false);
    const backupEntries = await readdir(join(h.home, 'storages', 'session-turn-backups')).catch(() => []);
    check('成功后才清掉备份（备份目录没有该会话的残留）', backupEntries.every((name) => !name.startsWith(h.sessionId)), backupEntries.join(','));
    check('归档守卫已解除并恢复置顶', h.archived.has(h.sessionId) === false && h.pinned.has(h.sessionId) === true,
      'archived=' + [...h.archived].join(',') + ' pinned=' + [...h.pinned].join(','));
    await h.cleanup();
  }

  /* ---------- 未指定 turn 时删最新一轮 ---------- */
  {
    const h = await setup();
    const out = await h.service.deleteTurn({ sessionId: h.sessionId });
    check('未指定 turn 删除最新一轮', out.deleted === true && out.turn === 2, JSON.stringify(out));
    check('删最新一轮后第一轮保留', h.appended.some((event) => event.type === 'user/message' && event.data.id === 'u1')
      && !h.appended.some((event) => event.type === 'user/message' && event.data.id === 'u2'));
    await h.cleanup();
  }

  /* ---------- 运行中：拒绝 / 停止并删除 ---------- */
  {
    const h = await setup({ status: 'running' });
    const refused = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 1 });
    check('运行中不带 stopActivity 被拒绝', refused.deleted === false && refused.reason === 'running', JSON.stringify(refused));
    check('拒绝时没有碰日志与缓存', (await exists(h.directory)) && (await exists(h.cache)) && h.calls.length === 0);
    const stopped = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 1, stopActivity: true });
    check('停止并删除后成功', stopped.deleted === true, JSON.stringify(stopped));
    check('归档时带 stopActivity=true', h.calls.some((call) => call === 'archive:' + h.sessionId + ':true'));
    await h.cleanup();
  }

  /* ---------- 失败回滚 ---------- */
  {
    const h = await setup({ pinned: true, resolveError: true });
    const out = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 1 });
    check('恢复失败返回失败原因', out.deleted === false && out.reason === 'rewrite-failed' && String(out.message).includes('resolve failed'), JSON.stringify(out));
    check('旧日志被放回原位', (await readFile(join(h.directory, 'session.v4.jsonl.zstd'), 'utf8')) === 'OLDLOG');
    check('投影缓存被放回', (await readFile(h.cache, 'utf8')) === '{"old":true}');
    check('内存中的旧 Agent 与旧 Session 条目被放回', h.agents.store.get(h.sessionId) !== undefined && h.sessions.store.get(h.sessionId) !== undefined);
    check('归档/置顶状态恢复', h.archived.has(h.sessionId) === false && h.pinned.has(h.sessionId) === true,
      'archived=' + [...h.archived].join(',') + ' pinned=' + [...h.pinned].join(','));
    await h.cleanup();
  }

  /* ---------- 拒绝路径 ---------- */
  {
    const h = await setup();
    const missing = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 99 });
    check('不存在的回合报 missing', missing.deleted === false && missing.reason === 'missing', JSON.stringify(missing));
    const invalid = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 0 });
    check('无效回合号报 invalid', invalid.deleted === false && invalid.reason === 'invalid');
    const invalidSession = await h.service.deleteTurn({ sessionId: '' });
    check('无效会话 id 报 invalid', invalidSession.deleted === false && invalidSession.reason === 'invalid');
    await h.cleanup();
  }
  {
    const h = await setup({ origin: 'subagent' });
    const refused = await h.service.deleteTurn({ sessionId: h.sessionId, turn: 1 });
    check('子代理会话被拒绝', refused.deleted === false && refused.reason === 'subagent', JSON.stringify(refused));
    check('子代理会话拒绝时没有归档或改日志', h.calls.length === 0 && (await readFile(join(h.directory, 'session.v4.jsonl.zstd'), 'utf8')) === 'OLDLOG');
    await h.cleanup();
  }
} catch (error) {
  failures.push('unexpected: ' + String(error));
  console.error(error);
}

if (failures.length > 0) {
  console.error('\n' + String(failures.length) + ' check(s) failed');
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
