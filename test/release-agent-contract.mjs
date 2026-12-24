/**
 * 删除/重置调用核心 releaseAgent 的契约测试。
 *
 * 验证两件事：
 *   1. 删除会话在删除日志前调用 `agentLoop.releaseAgent`，并且参数不要求空闲；
 *   2. 重置会话在移走日志前也调用 releaseAgent，然后才能安全重建同 id。
 *
 * 跑法：`node test/release-agent-contract.mjs`
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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

function createContext(services) {
  const provided = new Map();
  return {
    provide: (name, value) => provided.set(name, value),
    get: (name) => services[name],
    logger: { warn() {}, info() {} },
    provided,
  };
}

const root = await mkdtemp(join(tmpdir(), 'dsh-session-release-'));
const home = await mkdtemp(join(tmpdir(), 'dsh-session-release-home-'));
process.env.DSH_HOME = home;
const project = '--tmp-project--';

async function seed(sessionId) {
  const directory = join(root, project, sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'log');
  return directory;
}

/* ── 删除：先释放 Agent，再删日志 ─────────────────────────────── */
{
  const id = 'session-11111111-1111-1111-1111-111111111111';
  const dir = await seed(id);
  const released = [];
  const agents = new Map([[id, {
    id,
    status: 'idle',
    whenIdle: () => Promise.resolve(),
  }]]);
  const ctx = createContext({
    sessionPersistence: { root },
    agents: { get: (entryId) => agents.get(entryId) },
    agentLoop: {
      releaseAgent: async (entryId, options) => {
        released.push({ id: entryId, options, logExists: await exists(dir) });
        agents.delete(entryId);
        return { released: true };
      },
    },
    workspaceRegistry: {
      list: () => [],
      archiveSession: () => Promise.resolve(),
      unarchiveSession: () => Promise.resolve(),
      unpinSession: () => Promise.resolve(),
    },
  });
  apply(ctx);
  const service = ctx.provided.get(SERVICE_KEY);
  const result = await service.delete({ sessionId: id });
  check('删除会话成功', result.deleted === true, JSON.stringify(result));
  check('删除前调用 releaseAgent', released.length === 1 && released[0].id === id, JSON.stringify(released));
  check('释放时日志目录仍存在（先释放再 rm）', released[0]?.logExists === true);
  check('删除路径不要求空闲（已先 guard 等过 whenIdle）',
    released[0]?.options?.requireIdle === false,
    JSON.stringify(released[0]?.options));
  check('删除后日志目录确实消失', !(await exists(dir)));
}

/* ── 重置：释放旧 Agent 后重建同 id ────────────────────────────── */
{
  const id = 'session-22222222-2222-2222-2222-222222222222';
  const dir = await seed(id);
  const released = [];
  const oldAgent = {
    id,
    status: 'idle',
    whenIdle: () => Promise.resolve(),
    session: { header: { cwd: '/tmp/proj', agentPreset: 'standard' } },
  };
  const oldSession = { header: { cwd: '/tmp/proj', agentPreset: 'standard' } };
  const newSession = {
    header: { cwd: '/tmp/proj', agentPreset: 'standard' },
    append: () => ({ type: 'turn/start', data: { turn: 1 } }),
  };
  const agentsStore = new Map([[id, oldAgent]]);
  const sessionsStore = new Map([[id, oldSession]]);
  const created = [];
  const tracker = { writers: new Map(), pending: new Map() };
  const ctx = createContext({
    sessionPersistence: { root, tracker },
    agents: { get: (entryId) => agentsStore.get(entryId), store: agentsStore },
    sessions: { get: (entryId) => sessionsStore.get(entryId), store: sessionsStore },
    agentLoop: {
      releaseAgent: async (entryId, options) => {
        released.push({ id: entryId, options, logExists: await exists(dir) });
        agentsStore.delete(entryId);
        sessionsStore.delete(entryId);
        return { released: true };
      },
    },
    workspaceRegistry: {
      archiveSession: () => Promise.resolve(),
      unarchiveSession: () => Promise.resolve(),
      unpinSession: () => Promise.resolve(),
    },
    sessionController: {
      create: (request) => {
        created.push(request);
        sessionsStore.set(request.sessionId, newSession);
        agentsStore.set(request.sessionId, {
          id: request.sessionId,
          status: 'idle',
          phase: { kind: 'idle', lastTurn: 0 },
          session: newSession,
        });
        return Promise.resolve({ sessionId: request.sessionId });
      },
      rename: (request) => Promise.resolve({ title: request.title, seq: 1 }),
    },
  });
  apply(ctx);
  const service = ctx.provided.get(SERVICE_KEY);
  const result = await service.reset({ sessionId: id });
  check('重置会话成功', result.reset === true, JSON.stringify(result));
  check('重置前调用 releaseAgent', released.length === 1 && released[0].id === id, JSON.stringify(released));
  check('释放时日志目录仍存在（先释放，再移走日志）', released[0]?.logExists === true);
  check('重置后用同 id 重建', created.length === 1 && created[0].sessionId === id && sessionsStore.get(id) === newSession);
  check('重置成功清理了旧日志目录', !(await exists(dir)));
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

if (failures.length > 0) {
  console.log('\n' + failures.length + ' check(s) failed');
  process.exit(1);
}
console.log('\nall checks passed');
