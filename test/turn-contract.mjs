/**
 * 离线契约测试：`turn-rewrite.js` 的纯日志改写逻辑。
 *
 * 用合成事件覆盖几条关键路径：删中间一轮、删最新一轮、删唯一一轮、标题保底、
 * 收件箱快照去正文、跨轮 surface 替换缩区间、压缩组跨越被删轮次时整组丢弃、
 * seeded 会话继承切分重算，以及 missing/open/invalid 三种拒绝。
 *
 *   node test/turn-contract.mjs
 */
import { removeTurnFromEvents } from '../turn-rewrite.js';

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log('ok   ' + label);
    return;
  }
  failures.push(label);
  console.log('FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}
function throwsCode(label, fn, code) {
  try {
    fn();
    check(label, false, '没有抛出');
  } catch (error) {
    check(label, error?.code === code, String(error?.code ?? error));
  }
}

/** 顺序事件工厂：自动写 seq 和 time，支持额外信封字段（surfaceOp 等）。 */
function factory() {
  const events = [];
  const push = (type, data, extra = {}) => {
    const event = { type, seq: events.length, time: 1000 + events.length, data: { ...data }, ...extra };
    events.push(event);
    return event.seq;
  };
  return { events, push };
}

/**
 * 造一份两轮的最小会话：
 * 收件箱插入/认领 splice、用户消息、助手消息、步骤边界、回合边界和标题事件。
 * 删除第一轮时要验证：第一轮内容消失、第二轮回合号前移、标题降级为用户标题、
 * 收件箱插入快照里的旧提问正文被清空。
 */
function twoTurnLog({ withTitle = true } = {}) {
  const { events, push } = factory();
  push('permission/preset', { preset: 'full-access' });
  push('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '第一轮提问' }], source: { kind: 'user' } }],
  });
  push('turn/start', { turn: 1 });
  push('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  push('step/start', { turn: 1, step: 1 });
  const user1 = push('user/message', {
    id: 'u1', role: 'user', content: [{ type: 'text', text: '第一轮提问' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const assistant1 = push('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }], source: { kind: 'model' } },
    stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const titleSeq = withTitle
    ? push('session/title', { title: '保留的标题', messageSeqs: [user1], source: { kind: 'provider', provider: 'test' } })
    : undefined;

  push('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: '第二轮提问' }], source: { kind: 'user' } }],
  });
  push('turn/start', { turn: 2 });
  push('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  push('step/start', { turn: 2, step: 1 });
  const user2 = push('user/message', {
    id: 'u2', role: 'user', content: [{ type: 'text', text: '第二轮提问' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const assistant2 = push('assistant/message', {
    turn: 2, step: 1,
    message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '第二轮回答' }], source: { kind: 'model' } },
    stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 2, step: 1 });
  push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  return { events, user1, assistant1, titleSeq, user2, assistant2 };
}

function assertContiguous(events) {
  return events.every((event, index) => event.seq === index);
}

/* ---------- 删除第一轮 ---------- */
{
  const { events, user1, assistant1, titleSeq } = twoTurnLog();
  const out = removeTurnFromEvents(events, 1);
  check('删除第一轮后 seq 仍连续', assertContiguous(out.events));
  check('第一轮的 turn/start 与 turn/end 被移除',
    !out.events.some((event) => event.type === 'turn/start' && event.data.turn === 1 && event.seq === 2)
    && !out.events.some((event) => event.type === 'turn/end' && event.data.turn === 1 && event.seq === 8));
  check('第一轮的人类提问与助手回答被移除',
    !out.events.some((event) => event.type === 'user/message' && event.data.id === 'u1')
    && !out.events.some((event) => event.type === 'assistant/message' && event.data.message?.id === 'a1'));
  check('第二轮的回合号前移为 1',
    out.events.some((event) => event.type === 'turn/start' && event.data.turn === 1)
    && out.events.some((event) => event.type === 'assistant/message' && event.data.message?.id === 'a2' && event.data.turn === 1));
  check('第二轮提问与回答保留',
    out.events.some((event) => event.type === 'user/message' && event.data.id === 'u2')
    && out.events.some((event) => event.type === 'assistant/message' && event.data.message?.id === 'a2'));
  check('收件箱 splice 仍成对保留（避免旧提问被重新认领）',
    out.events.filter((event) => event.type === 'agent/inbox/spliced').length === 4);
  const scrubbed = out.events
    .filter((event) => event.type === 'agent/inbox/spliced')
    .flatMap((event) => event.data.inserted ?? [])
    .find((message) => message.id === 'u1');
  check('被删提问的正文从收件箱插入快照中清空', scrubbed !== undefined && Array.isArray(scrubbed.content) && scrubbed.content.length === 0);
  const keptU2 = out.events
    .filter((event) => event.type === 'agent/inbox/spliced')
    .flatMap((event) => event.data.inserted ?? [])
    .find((message) => message.id === 'u2');
  check('其它提问的收件箱快照正文不受影响', keptU2 !== undefined && keptU2.content?.[0]?.text === '第二轮提问');
  check('原标题事件因引用被删消息被去掉', !out.events.some((event) => event.seq === titleSeq && event.type === 'session/title'));
  const synthetic = out.events.filter((event) => event.type === 'session/title').at(-1);
  check('追加用户标题事件保留原会话标题',
    synthetic !== undefined && synthetic.data.title === '保留的标题'
    && synthetic.data.source?.kind === 'user' && Array.isArray(synthetic.data.messageSeqs)
    && synthetic.data.messageSeqs.length === 0);
  check('保底标题事件在末尾且 seq 连续', synthetic?.seq === out.events.length - 1);
  check('被删提问与回答的正文不再出现在消息事件里',
    !out.events.some((event) => event.type === 'user/message' && JSON.stringify(event.data).includes('第一轮提问'))
    && !out.events.some((event) => event.type === 'assistant/message' && JSON.stringify(event.data.message).includes('第一轮回答')));
  console.log('    删第一轮：事件 ' + events.length + ' → ' + out.events.length + '（移除 ' + out.removedCount + '）');
}

/* ---------- 删除第二轮（删到没有回合） ---------- */
{
  const { events, user1, titleSeq, user2 } = twoTurnLog();
  const out = removeTurnFromEvents(events, 2);
  check('删除第二轮后没有 turn/start（会话变空但 header/状态保留）',
    !out.events.some((event) => event.type === 'turn/start' && event.data.turn > 1));
  check('第一轮提问保留', out.events.some((event) => event.type === 'user/message' && event.data.id === 'u1'));
  check('第一轮的标题事件保留并重映射引用',
    out.events.some((event) => event.type === 'session/title' && event.data.messageSeqs.length === 1));
  check('第二轮提问被移除', !out.events.some((event) => event.type === 'user/message' && event.data.id === 'u2'));
  check('第二轮插入 splice 的正文被清空',
    out.events.filter((event) => event.type === 'agent/inbox/spliced')
      .flatMap((event) => event.data.inserted ?? [])
      .filter((message) => message.id === 'u2')
      .every((message) => (message.content ?? []).length === 0));
  const titleEvent = out.events.find((event) => event.type === 'session/title');
  check('标题引用被重编号到保留下来的第一轮提问 seq',
    titleEvent !== undefined && titleEvent.data.messageSeqs.length === 1
    && titleEvent.data.messageSeqs[0] === out.events.find((event) => event.type === 'user/message' && event.data.id === 'u1')?.seq);
  console.log('    删第二轮：事件 ' + events.length + ' → ' + out.events.length + '（移除 ' + out.removedCount + '）');
}

/* ---------- surface 替换：部分目标存活时缩区间；全部目标被删时丢替换 ---------- */
{
  const { events, push } = factory();
  push('turn/start', { turn: 1 });
  push('step/start', { turn: 1, step: 1 });
  const u1 = push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Q1' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const a1 = push('assistant/message', {
    turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'A1' }], source: { kind: 'model' } }, stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  push('turn/start', { turn: 2 });
  push('step/start', { turn: 2, step: 1 });
  const u2 = push('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Q2' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const a2 = push('assistant/message', {
    turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'A2' }], source: { kind: 'model' } }, stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 2, step: 1 });
  push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  push('turn/start', { turn: 3 });
  push('step/start', { turn: 3, step: 1 });
  /* 第三轮把前两轮的整段提问/回答替换为一个 clear 标记，测试删掉中间一轮后的区间收缩。 */
  const replaceAll = push('user/message', {
    id: 'marker', role: 'user', content: [{ type: 'text', text: '[cleared]' }], source: { kind: 'user' },
  }, { surfaceOp: { op: 'replace', startSeq: u1, endSeq: a2 }, sourceEventSeqs: [u1, a1, u2, a2] });
  push('step/end', { turn: 3, step: 1 });
  push('turn/end', { turn: 3, reason: { kind: 'completed' } });

  const out = removeTurnFromEvents(events, 2);
  const replacement = out.events.find((event) => event.type === 'user/message' && event.data.id === 'marker');
  const newU1 = out.events.find((event) => event.type === 'user/message' && event.data.id === 'u1');
  const newA1 = out.events.find((event) => event.type === 'assistant/message' && event.data.message?.id === 'a1');
  check('删除中间一轮后替换事件保留', replacement !== undefined);
  check('替换区间缩到仍存活的第一轮节点',
    replacement !== undefined && newU1 !== undefined && newA1 !== undefined
    && replacement.surfaceOp.startSeq === newU1.seq && replacement.surfaceOp.endSeq === newA1.seq);
  check('替换事件的 sourceEventSeqs 也同步缩到存活节点',
    replacement !== undefined && replacement.sourceEventSeqs.length === 2
    && replacement.sourceEventSeqs.includes(newU1.seq) && replacement.sourceEventSeqs.includes(newA1.seq));
  check('删除第三轮时第一轮 surface 保持完整', (() => {
    const other = removeTurnFromEvents(events, 3);
    return other.events.some((event) => event.type === 'user/message' && event.data.id === 'u1')
      && other.events.some((event) => event.type === 'user/message' && event.data.id === 'u2');
  })());

  /* 把两轮都替换掉的部分：删掉被替换的另一轮后，替换事件本身应消失。 */
  const single = factory();
  single.push('turn/start', { turn: 1 });
  single.push('step/start', { turn: 1, step: 1 });
  const s1 = single.push('user/message', { id: 's1', role: 'user', content: [{ type: 'text', text: 'S1' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  single.push('step/end', { turn: 1, step: 1 });
  single.push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  single.push('turn/start', { turn: 2 });
  single.push('step/start', { turn: 2, step: 1 });
  const s2 = single.push('user/message', { id: 's2', role: 'user', content: [{ type: 'text', text: 'S2' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  single.push('user/message', { id: 's3', role: 'user', content: [{ type: 'text', text: 'S3' }], source: { kind: 'user' } },
    { surfaceOp: { op: 'replace', startSeq: s1, endSeq: s1 }, sourceEventSeqs: [s1] });
  single.push('step/end', { turn: 2, step: 1 });
  single.push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  const only = removeTurnFromEvents(single.events, 1);
  check('替换目标全被删时替换事件被移除',
    !only.events.some((event) => event.type === 'user/message' && event.data.id === 's3'));
  check('替换目标全被删后仍保留第二轮自身内容', only.events.some((event) => event.data.id === 's2'));
  void s2;
}

/* ---------- 压缩组跨越被删轮次：整组丢弃 ---------- */
{
  const { events, push } = factory();
  push('turn/start', { turn: 1 });
  push('step/start', { turn: 1, step: 1 });
  const u1 = push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Q1' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const a1 = push('assistant/message', {
    turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'A1' }], source: { kind: 'model' } }, stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  push('turn/start', { turn: 2 });
  push('step/start', { turn: 2, step: 1 });
  const u2 = push('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Q2' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const a2 = push('assistant/message', {
    turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'A2' }], source: { kind: 'model' } }, stream: [],
  }, { surfaceOp: 'append' });
  push('step/end', { turn: 2, step: 1 });
  push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  push('turn/start', { turn: 3 });
  push('step/start', { turn: 3, step: 1 });
  push('compaction/start', { compactionId: 'c1', turn: 3 });
  push('compaction/summary', {
    compactionId: 'c1', turn: 3, shadowedRange: { start: u2, end: a2 }, shadowedSeqs: [u2, a2],
    summary: '摘要', shadowedTokenCount: 1, provider: 'test', model: 'test',
  });
  push('user/message', {
    id: 'checkpoint', role: 'user', content: [{ type: 'text', text: '摘要' }], source: { kind: 'compact-checkpoint', compactionId: 'c1' },
  }, { surfaceOp: { op: 'replace', startSeq: u2, endSeq: a2 }, sourceEventSeqs: [u2, a2] });
  push('compaction/end', { compactionId: 'c1', turn: 3 });
  push('user/message', { id: 'u3', role: 'user', content: [{ type: 'text', text: 'Q3' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  push('step/end', { turn: 3, step: 1 });
  push('turn/end', { turn: 3, reason: { kind: 'completed' } });

  const out = removeTurnFromEvents(events, 2);
  check('覆盖被删轮次的压缩组被整组丢弃',
    !out.events.some((event) => event.type.startsWith('compaction/'))
    && !out.events.some((event) => event.data.id === 'checkpoint'));
  check('压缩组之外的第三轮提问保留', out.events.some((event) => event.data.id === 'u3'));
  check('压缩组丢弃后第一轮仍完整', out.events.some((event) => event.data.id === 'u1'));
  void u1; void a1;
}

/* ---------- seeded 会话：继承切分随删除重算 ---------- */
{
  const { events, push } = factory();
  push('turn/start', { turn: 1 });
  push('step/start', { turn: 1, step: 1 });
  push('user/message', { id: 'p1', role: 'user', content: [{ type: 'text', text: '继承提问' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  push('session/end-seed', { inherited: true });
  push('turn/start', { turn: 2 });
  push('step/start', { turn: 2, step: 1 });
  push('user/message', { id: 'c1', role: 'user', content: [{ type: 'text', text: '子会话提问' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  push('step/end', { turn: 2, step: 1 });
  push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  const out = removeTurnFromEvents(events, 1);
  const marker = out.events.find((event) => event.type === 'session/end-seed' && event.data?.inherited === true);
  check('seeded 会话删除继承段的一轮后标记仍保留', marker !== undefined);
  check('继承切分计数等于新标记位置', out.isSeeded === true && out.inheritedEventCount === marker?.seq);
  const out2 = removeTurnFromEvents(events, 2);
  const marker2 = out2.events.find((event) => event.type === 'session/end-seed' && event.data?.inherited === true);
  check('seeded 会话删除标记之后的一轮后继承计数不变', out2.isSeeded === true && marker2 !== undefined && out2.inheritedEventCount === marker2.seq);
}

/* ---------- 拒绝路径 ---------- */
{
  const { events } = twoTurnLog();
  throwsCode('不存在的回合报 missing', () => removeTurnFromEvents(events, 99), 'missing');
  throwsCode('无效回合号报 invalid', () => removeTurnFromEvents(events, 0), 'invalid');
  const open = factory();
  open.push('turn/start', { turn: 1 });
  open.push('step/start', { turn: 1, step: 1 });
  throwsCode('没有 turn/end 的回合报 open', () => removeTurnFromEvents(open.events, 1), 'open');
}

if (failures.length > 0) {
  console.error('\n' + String(failures.length) + ' check(s) failed');
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
