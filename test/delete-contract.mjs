/**
 * Offline contract test for the Session deletion operation.
 *
 * It drives the Host half against a temporary session root and a fake Context,
 * so the parts that decide what happens to real user data — the running
 * refusal, the archival guard for a live Agent, the directory discovery, the
 * removal, and the cleanup steps — are checked without a running Harness and
 * without touching `$DSH_HOME`.
 *
 *   node test/delete-contract.mjs
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SERVICE_KEY, apply } from '../index.js';

const failures = [];

/** Record one assertion result. */
function check(label, condition, detail) {
  if (condition) {
    console.log('ok   ' + label);
    return;
  }
  failures.push(label);
  console.log('FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

/** Whether a path exists. */
async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A fake Host Context: `provide` captures, `get` reads the given services. */
function createContext(services) {
  const provided = new Map();
  return {
    provide: (name, value) => provided.set(name, value),
    get: (name) => services[name],
    provided,
  };
}

const root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'));
const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-home-'));
process.env.DSH_HOME = home;

const project = '--tmp-project--';
const storedId = 'session-00000000-0000-0000-0000-000000000000';
const idleId = 'session-11111111-1111-1111-1111-111111111111';
const runningId = 'session-22222222-2222-2222-2222-222222222222';
const absentId = 'session-ffffffff-ffff-ffff-ffff-ffffffffffff';

/** Create one Session's directory with a log file in it. */
async function seed(sessionId) {
  const directory = join(root, project, sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'log');
  return directory;
}

try {
  const storedDir = await seed(storedId);
  const idleDir = await seed(idleId);
  const runningDir = await seed(runningId);

  const calls = [];
  /** One fake Agent, as the Host registry would carry it. */
  const agentFor = (sessionId, status) => ({
    id: sessionId,
    status,
    whenIdle: () => {
      calls.push('whenIdle:' + sessionId);
      return Promise.resolve();
    },
  });
  const agents = new Map([
    [idleId, agentFor(idleId, 'idle')],
    [runningId, agentFor(runningId, 'running')],
  ]);
  const workspaces = [storedId, idleId, runningId].map((sessionId) => ({
    title: 'tmp-project',
    sessionIds: [sessionId],
    detachSession: (id) => {
      calls.push('detach:' + id);
      return Promise.resolve();
    },
  }));
  const services = {
    sessionPersistence: { root },
    agents: { get: (id) => agents.get(id) },
    workspaceRegistry: {
      list: () => workspaces,
      archiveSession: (id, options) => {
        calls.push('archive:' + id + ':' + String(options?.stopActivity === true));
        return Promise.resolve();
      },
      unarchiveSession: (id) => {
        calls.push('unarchive:' + id);
        return Promise.resolve();
      },
      unpinSession: (id) => {
        calls.push('unpin:' + id);
        return Promise.resolve();
      },
    },
  };

  const ctx = createContext(services);
  apply(ctx);
  const service = ctx.provided.get(SERVICE_KEY);
  check('apply provides the ' + SERVICE_KEY + ' Service', service !== undefined);

  // The Gateway's source-mode discovery reads exactly these: a live
  // `typertRemote` binding on the Service value, a versioned marker list on its
  // class prototype, and identifier parameter names in the method source.
  const binding = Reflect.get(service, 'typertRemote');
  check('the binding points at the live Service value', binding.service === service);
  check('the binding key and namespace match', binding.serviceKey === SERVICE_KEY && binding.namespace === SERVICE_KEY);
  const markers = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), '@deepseek-ai/dsh-typert-protocol/remote-methods');
  const marker = markers === undefined ? undefined : markers.value;
  /* 现在有三个方法：delete、reset（保留 session id 的清空）与 deleteTurn（删除一轮）。 */
  check('the prototype carries a version 1 marker list',
    marker !== undefined && marker.version === 1 && marker.methods.length === 3,
    marker === undefined ? 'no marker' : String(marker.methods.length));
  check('the marker list names delete, reset and deleteTurn',
    marker !== undefined && marker.methods.map((m) => m.method).sort().join(',') === 'delete,deleteTurn,reset',
    marker === undefined ? 'no marker' : marker.methods.map((m) => m.method).join(','));
  check('the marker exports delete as a direct method', marker.methods[0].method === 'delete' && marker.methods[0].invocation.kind === 'direct');
  const implementation = Object.getPrototypeOf(service)[marker.methods[0].method];
  const source = Function.prototype.toString.call(implementation);
  const parameters = source.slice(source.indexOf('(') + 1, source.indexOf(')')).split(',').map((part) => part.trim()).filter(Boolean);
  check('the method declares exactly the wire parameter "request"', parameters.length === 1 && parameters[0] === 'request');

  const invalid = await service.delete({ sessionId: '' });
  check('an empty id is refused as invalid', invalid.deleted === false && invalid.reason === 'invalid');

  const absent = await service.delete({ sessionId: absentId });
  check('an unknown Session reports missing', absent.deleted === false && absent.reason === 'missing');

  // A running Session: refused first, and only the explicit stopping path is
  // allowed to cancel the turn.
  const refused = await service.delete({ sessionId: runningId });
  check('a running Session is refused without stopActivity', refused.deleted === false && refused.reason === 'running');
  check('the refusal archived nothing', calls.filter((call) => call.startsWith('archive:')).length === 0);
  check('the refused Session keeps its log', await exists(runningDir));

  const stopped = await service.delete({ sessionId: runningId, stopActivity: true });
  check('a running Session is deleted with stopActivity', stopped.deleted === true && stopped.directory === runningDir);
  check('stopping archived the Session with stopActivity', calls.includes('archive:' + runningId + ':true'));
  check('the running Session was awaited to quiescence', calls.includes('whenIdle:' + runningId));
  check('the running Session log is gone', (await exists(runningDir)) === false);
  check('a guarded Session keeps its archival tombstone', !calls.includes('unarchive:' + runningId));

  // A live but idle Session — the common case, because a resumed Agent stays
  // alive for the whole Host run — is deleted, with archival as the wake guard.
  const idle = await service.delete({ sessionId: idleId });
  check('a live idle Session is deleted', idle.deleted === true && idle.guarded === true);
  check('the idle Session was guarded by archival', calls.includes('archive:' + idleId + ':true'));
  check('the idle Session log is gone', (await exists(idleDir)) === false);
  check('the workspace accounting was detached', calls.includes('detach:' + idleId));
  check('pin membership was cleared', calls.includes('unpin:' + idleId));

  // A Session no Agent holds needs no guard, so the archive set is left alone.
  const stored = await service.delete({ sessionId: storedId });
  check('a stored Session is deleted', stored.deleted === true && stored.guarded === false);
  check('an unguarded Session is not archived', !calls.includes('archive:' + storedId + ':true'));
  check('an unguarded Session is unarchived instead', calls.includes('unarchive:' + storedId));
  check('no cleanup step failed', Array.isArray(stored.failures) && stored.failures.length === 0);

  const again = await service.delete({ sessionId: storedId });
  check('a second deletion reports missing', again.deleted === false && again.reason === 'missing');

  /* ── reset：清空内容，但保留同一个 session id ───────────────────── */
  {
    const resetId = 'session-33333333-3333-3333-3333-333333333333';
    const resetDir = await seed(resetId);
    const cacheDir = join(home, 'storages', 'session_projcache', 'sessions');
    await mkdir(cacheDir, { recursive: true });
    const cacheFile = join(cacheDir, resetId + '.json');
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      record: { rows: { title: { ver: 1, seq: 1, val: '旧标题' } } },
    }));

    const createdCalls = [];
    const renamedCalls = [];
    const appended = [];
    let sawClearedStores;
    const oldAgent = {
      id: resetId,
      status: 'idle',
      whenIdle: () => Promise.resolve(),
    };
    const oldSession = {
      header: { cwd: '/tmp/proj', agentPreset: 'standard' },
    };
    const newSession = {
      header: { cwd: '/tmp/proj', agentPreset: 'standard' },
      append: (type, data) => {
        appended.push({ type, data });
        return { type, data };
      },
    };
    const agentsStore = new Map([[resetId, oldAgent]]);
    const sessionsStore = new Map([[resetId, oldSession]]);
    /* 持久化层的写句柄：不关掉它，重建时会报 "already exists"（线上的那次失败）。 */
    const writerCalls = [];
    const tracker = {
      writers: new Map([[resetId, {
        close: async () => {
          writerCalls.push({ closedWhileLogPresent: await exists(resetDir) });
        },
      }]]),
      pending: new Map(),
    };
    const resetCtx = createContext({
      sessionPersistence: { root, tracker },
      agents: { get: (id) => agentsStore.get(id), store: agentsStore },
      sessions: { get: (id) => sessionsStore.get(id), store: sessionsStore },
      workspaceRegistry: {
        archiveSession: () => Promise.resolve(),
        unarchiveSession: () => Promise.resolve(),
      },
      sessionController: {
        create: (req) => {
          createdCalls.push(req);
          /*
           * 模拟真实 Host：create 会把新的 Session / Agent 注册回两张表。
           * 同时记下创建瞬间旧条目是否已经清掉，验证恢复同 id 的前置条件。
           */
          sawClearedStores = {
            agent: agentsStore.has(req.sessionId),
            session: sessionsStore.has(req.sessionId),
          };
          sessionsStore.set(req.sessionId, newSession);
          agentsStore.set(req.sessionId, {
            id: req.sessionId,
            status: 'idle',
            session: newSession,
            /* 真实 AgentLoop 构造时从空日志投影读到 lastTurn=0。 */
            phase: { kind: 'idle', lastTurn: 0 },
          });
          return Promise.resolve({ sessionId: req.sessionId });
        },
        rename: (req) => {
          renamedCalls.push(req);
          return Promise.resolve({ title: req.title, seq: 1 });
        },
      },
    });
    apply(resetCtx);
    const resetService = resetCtx.provided.get(SERVICE_KEY);
    const result = await resetService.reset({ sessionId: resetId });

    check('reset reports success', result.reset === true, JSON.stringify(result));
    check('reset removes the log directory', !(await exists(resetDir)));
    check('reset removes the projection cache', !(await exists(cacheFile)));
    check('reset clears the old live agent before create',
      sawClearedStores?.agent === false, JSON.stringify(sawClearedStores));
    check('reset clears the old live session before create',
      sawClearedStores?.session === false, JSON.stringify(sawClearedStores));
    check('reset registers a new live session under the same id',
      sessionsStore.get(resetId) === newSession && agentsStore.get(resetId)?.session === newSession,
      JSON.stringify([...sessionsStore.keys()]));
    check('reset recreates with the same id',
      createdCalls.length === 1 && createdCalls[0].sessionId === resetId,
      JSON.stringify(createdCalls));
    check('reset recreates in the original cwd', createdCalls[0]?.cwd === '/tmp/proj', createdCalls[0]?.cwd);
    check('reset restores the title',
      renamedCalls.length === 1 && renamedCalls[0].title === '旧标题',
      JSON.stringify(renamedCalls));
    check('reset marks the recreated session nonblank with an empty completed turn',
      appended.length === 2
        && appended[0].type === 'turn/start'
        && appended[0].data?.turn === 1
        && appended[1].type === 'turn/end'
        && appended[1].data?.turn === 1
        && appended[1].data?.reason?.kind === 'completed',
      JSON.stringify(appended));
    check('reset adds no model-visible message while making the session visible',
      !appended.some((event) => event.type === 'user/message' || event.type === 'assistant/message'),
      JSON.stringify(appended));
    check('reset reports that the session is visible',
      result.visible === true, JSON.stringify(result));
    check('reset syncs the live agent turn counter so the next real turn is 2',
      agentsStore.get(resetId)?.phase?.lastTurn === 1,
      JSON.stringify(agentsStore.get(resetId)?.phase));
    check('reset closes the persistence write handle', writerCalls.length === 1, String(writerCalls.length));
    check('the write handle is closed before the log is removed',
      writerCalls[0]?.closedWhileLogPresent === true,
      JSON.stringify(writerCalls));
  }

  /*
   * 活 Agent 不在初始 idle 状态时（比如已被并发唤醒），不补空回合：
   * 否则会往一个已有回合的日志里再塞一个 turn 1，重新制造重复编号。
   */
  {
    const busyId = 'session-44444444-4444-4444-4444-444444444444';
    await seed(busyId);
    const appended = [];
    const busySession = {
      header: { cwd: '/tmp/proj', agentPreset: 'standard' },
      append: (type, data) => {
        appended.push({ type, data });
        return { type, data };
      },
    };
    const busyAgent = {
      id: busyId,
      status: 'running',
      whenIdle: () => Promise.resolve(),
      phase: { kind: 'running', turn: 1, step: 0 },
      session: busySession,
    };
    const busyAgents = new Map([[busyId, busyAgent]]);
    const busySessions = new Map([[busyId, busySession]]);
    const busyCtx = createContext({
      sessionPersistence: { root, tracker: { writers: new Map(), pending: new Map() } },
      agents: { get: (id) => busyAgents.get(id), store: busyAgents },
      sessions: { get: (id) => busySessions.get(id), store: busySessions },
      workspaceRegistry: {
        archiveSession: () => Promise.resolve(),
        unarchiveSession: () => Promise.resolve(),
      },
      sessionController: {
        create: (req) => {
          busySessions.set(req.sessionId, busySession);
          busyAgents.set(req.sessionId, busyAgent);
          return Promise.resolve({ sessionId: req.sessionId });
        },
        rename: () => Promise.resolve({ title: '', seq: 1 }),
      },
    });
    apply(busyCtx);
    const busyService = busyCtx.provided.get(SERVICE_KEY);
    const busyResult = await busyService.reset({ sessionId: busyId });
    check('reset leaves the log alone when the live agent is not in its initial idle state',
      appended.length === 0 && busyResult.visible === false,
      JSON.stringify({ appended, busyResult }));
  }

  /* 重建失败时必须回滚：日志、缓存、内存条目都要放回去，不能把会话删没了。 */
  {
    const failedId = 'session-55555555-5555-5555-5555-555555555555';
    const failedDir = await seed(failedId);
    const cacheDir = join(home, 'storages', 'session_projcache', 'sessions');
    await mkdir(cacheDir, { recursive: true });
    const cacheFile = join(cacheDir, failedId + '.json');
    await writeFile(cacheFile, JSON.stringify({ version: 1, record: { rows: {} } }));

    const agentsStore = new Map([[failedId, { id: failedId, status: 'idle', whenIdle: () => Promise.resolve() }]]);
    const sessionsStore = new Map([[failedId, { header: { cwd: '/tmp/proj' } }]]);
    const failedCtx = createContext({
      sessionPersistence: { root, tracker: { writers: new Map(), pending: new Map() } },
      agents: { get: (id) => agentsStore.get(id), store: agentsStore },
      sessions: { get: (id) => sessionsStore.get(id), store: sessionsStore },
      workspaceRegistry: {
        archiveSession: () => Promise.resolve(),
        unarchiveSession: () => Promise.resolve(),
      },
      sessionController: {
        create: () => Promise.reject(new Error('boom')),
        rename: () => Promise.resolve({ title: '', seq: 1 }),
      },
    });
    apply(failedCtx);
    const failedService = failedCtx.provided.get(SERVICE_KEY);
    const result = await failedService.reset({ sessionId: failedId });

    check('a failed rebuild reports the reason',
      result.reset === false && String(result.reason).includes('boom'),
      JSON.stringify(result));
    check('a failed rebuild restores the log directory', await exists(failedDir));
    check('a failed rebuild restores the projection cache', await exists(cacheFile));
    check('a failed rebuild restores the agent entry', agentsStore.has(failedId));
    check('a failed rebuild restores the session entry', sessionsStore.has(failedId));
  }

  /* 冷会话（不在内存）：cwd 从持久化记录里查，照样能用同一个 id 重建。 */
  {
    const coldId = 'session-44444444-4444-4444-4444-444444444444';
    await seed(coldId);
    const createdCalls = [];
    const coldCtx = createContext({
      sessionPersistence: { root },
      agents: { get: () => undefined, store: new Map() },
      sessions: { get: () => undefined, store: new Map() },
      workspaceRegistry: {
        archiveSession: () => Promise.resolve(),
        unarchiveSession: () => Promise.resolve(),
      },
      sessionQuery: {
        listSessions: () => Promise.resolve([{ header: { id: coldId, cwd: '/tmp/cold', agentPreset: 'standard' } }]),
      },
      sessionController: {
        create: (req) => {
          createdCalls.push(req);
          return Promise.resolve({ sessionId: req.sessionId });
        },
        rename: () => Promise.resolve({ title: '', seq: 1 }),
      },
    });
    apply(coldCtx);
    const coldService = coldCtx.provided.get(SERVICE_KEY);
    const result = await coldService.reset({ sessionId: coldId });
    check('a cold session resets via the persisted header', result.reset === true, JSON.stringify(result));
    check('a cold session keeps its id and cwd',
      createdCalls.length === 1 && createdCalls[0].sessionId === coldId && createdCalls[0].cwd === '/tmp/cold',
      JSON.stringify(createdCalls));
  }
} finally {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error('\n' + String(failures.length) + ' check(s) failed');
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
