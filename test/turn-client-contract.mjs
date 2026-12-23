/**
 * 离线契约测试：`client.turn.js` 中删除本轮按钮的目标选择与确认框的文案/动作。
 *
 * 不启动浏览器：用最小的 React 桩直接调用组件函数，检查
 *   - 轮次栏选中了第 2 轮时按钮提示变成「删除所选轮次（第 2 次对话）」；
 *   - 点击后传给 Host 的请求带 turn=2（日志回合号）、selected=true；
 *   - 没选中/主对话/没有轮次桥时退化到最新一轮；
 *   - 确认框在选中轮次下显示对应文案，确认时调用动作函数；
 *   - 同一扇确认框的重置文案没有被改坏。
 *
 *   node test/turn-client-contract.mjs
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log('ok   ' + label);
    return;
  }
  failures.push(label);
  console.log('FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children };
  },
  useState(initial) {
    return [initial, () => {}];
  },
  useEffect() {},
  useCallback(fn) {
    return fn;
  },
  useRef(initial) {
    return { current: initial };
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot();
  },
};

/* 载入浏览器代码块：只捕获 factory，再自己传 React 桩。 */
const here = new URL('.', import.meta.url);
let definition;
const previousWindow = globalThis.window;
globalThis.window = { __ModuleLoader__: { load: (value) => { definition = value; } } };
try {
  await import(pathToFileURL(join(here.pathname, '..', 'client.turn.js')).href);
} finally {
  globalThis.window = previousWindow;
}
if (definition === undefined) throw new Error('client.turn.js 没有向 __ModuleLoader__ 注册');
const turnModule = definition.factory((id) => {
  if (id === 'react') return ReactStub;
  throw new Error('unexpected require: ' + id);
});

const CSS = {
  resetBtn: 'resetBtn', overlay: 'overlay', mask: 'mask', dialog: 'dialog',
  title: 'title', desc: 'desc', note: 'note', error: 'error', footer: 'footer',
  button: 'button', buttonDanger: 'buttonDanger',
};
const { TurnDeleteButton, TurnActionDialog } = turnModule.createTurnActions({
  css: CSS,
  TrashIcon: () => ({ type: 'icon', props: {}, children: [] }),
});
const t = (key, params) => {
  if (params === undefined) return key;
  return key + ' ' + Object.entries(params).map(([name, value]) => name + '=' + String(value)).join(' ');
};
const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node !== null && typeof node === 'object') return (node.children ?? []).map(textOf).join('');
  return '';
};
const walk = (node, visit) => {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  visit(node);
  walk(node.children ?? [], visit);
};

/* ---------- 选中第 2 轮 ---------- */
{
  const bridge = {
    isPane: () => true,
    getSelected: () => 2,
    get: () => ({ items: [{ turn: 1, prompt: 'Q1' }, { turn: 2, prompt: 'Q2' }] }),
    subscribe: () => () => {},
  };
  globalThis.window = { __dshTurnRailBridge: bridge };
  const requests = [];
  const element = TurnDeleteButton({ sessionId: 's1', openTurnDelete: (request) => requests.push(request), t });
  check('选中卡片时按钮提示显示第几次对话', String(element.props.title).includes('turnDelete.selectedButton') && String(element.props.title).includes('n=2'), element.props.title);
  element.props.onClick();
  check('点击后请求携带选中卡片的回合号与序号',
    requests.length === 1 && requests[0].turn === 2 && requests[0].ordinal === 2
    && requests[0].selected === true && requests[0].prompt === 'Q2' && requests[0].total === 2,
    JSON.stringify(requests[0]));
}

/* ---------- 没有选中时删最新一轮 ---------- */
{
  const bridge = {
    isPane: () => true,
    getSelected: () => undefined,
    get: () => ({ items: [{ turn: 1, prompt: 'Q1' }, { turn: 2, prompt: 'Q2' }] }),
    subscribe: () => () => {},
  };
  globalThis.window = { __dshTurnRailBridge: bridge };
  const requests = [];
  const element = TurnDeleteButton({ sessionId: 's1', openTurnDelete: (request) => requests.push(request), t });
  check('未选中时按钮保持「删除本轮对话」提示', element.props.title === 'turnDelete.button', element.props.title);
  element.props.onClick();
  check('未选中时请求最新一轮且 selected=false',
    requests.length === 1 && requests[0].turn === 2 && requests[0].selected === false && requests[0].ordinal === 2,
    JSON.stringify(requests[0]));
}

/* ---------- 选中轮次暂时不在 items 里，仍必须删该轮 ---------- */
{
  const bridge = {
    isPane: () => true,
    getSelected: () => 7,
    get: () => ({ items: [] }),
    subscribe: () => () => {},
  };
  globalThis.window = { __dshTurnRailBridge: bridge };
  const requests = [];
  const element = TurnDeleteButton({ sessionId: 's1', openTurnDelete: (request) => requests.push(request), t });
  check('选中轮次不在清单时按钮提示仍未「所选轮次」', element.props.title === 'turnDelete.selectedButtonNoIndex', element.props.title);
  element.props.onClick();
  check('即使清单为空也把选中的回合号传给 Host',
    requests.length === 1 && requests[0].turn === 7 && requests[0].selected === true && requests[0].ordinal === undefined,
    JSON.stringify(requests[0]));
}

/* ---------- 主对话（isPane=false）即使有旧选择也删最新轮 ---------- */
{
  const bridge = {
    isPane: () => false,
    getSelected: () => 1,
    get: () => ({ items: [{ turn: 1, prompt: 'Q1' }, { turn: 2, prompt: 'Q2' }] }),
    subscribe: () => () => {},
  };
  globalThis.window = { __dshTurnRailBridge: bridge };
  const requests = [];
  const element = TurnDeleteButton({ sessionId: 's1', openTurnDelete: (request) => requests.push(request), t });
  element.props.onClick();
  check('主对话不采用平铺窗格的旧选择（省略 turn，由 Host 删最新）', requests[0]?.selected === false && requests[0]?.turn === undefined, JSON.stringify(requests[0]));
}

/* ---------- 没有轮次桥（未装平铺插件） ---------- */
{
  globalThis.window = {};
  const requests = [];
  const element = TurnDeleteButton({ sessionId: 's1', openTurnDelete: (request) => requests.push(request), t });
  element.props.onClick();
  check('没有轮次桥时省略 turn，由 Host 删最新一轮',
    requests.length === 1 && requests[0].turn === undefined && requests[0].selected === false, JSON.stringify(requests[0]));
}

/* ---------- 确认框：选中轮次的文案与确认动作 ---------- */
{
  let reloads = 0;
  globalThis.window = { location: { reload: () => { reloads += 1; } } };
  let snapshot = {
    kind: 'deleteTurn', sessionId: 's1', turn: 2, ordinal: 2, total: 2, selected: true, prompt: 'Q2',
  };
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    set: (value) => { snapshot = value; },
  };
  const calls = [];
  const runTurnAction = (request, stopActivity) => {
    calls.push({ request, stopActivity });
    return Promise.resolve({ ok: true, reload: false });
  };
  const tree = TurnActionDialog({ turnActionStore: store, runTurnAction, t });
  const headings = [];
  const buttons = [];
  walk(tree, (node) => {
    if (node.type === 'h2') headings.push(textOf(node));
    if (node.type === 'button') buttons.push(node);
  });
  const allText = textOf(tree);
  check('选中轮次的确认框标题是「删除所选轮次」', headings.some((text) => text === 'turnDelete.title.selected'), headings.join('|'));
  check('选中轮次的确认框描述带序号与提问摘要',
    allText.includes('turnDelete.desc.selected') && allText.includes('n=2') && allText.includes('prompt=Q2'), allText);
  const danger = buttons.find((node) => String(node.props.className).includes('buttonDanger'));
  check('确认框有破坏性确认按钮', danger !== undefined);
  danger.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  check('确认动作收到请求与 stopActivity=false',
    calls.length === 1 && calls[0].request.turn === 2 && calls[0].request.kind === 'deleteTurn' && calls[0].stopActivity === false,
    JSON.stringify(calls[0]));
  check('成功后清空待确认请求', snapshot === null);
  check('动作入口返回 reload=false 时不重载整页', reloads === 0, String(reloads));
}

/* ---------- 确认框：重置文案仍正确 ---------- */
{
  let reloads = 0;
  globalThis.window = { location: { reload: () => { reloads += 1; } } };
  let snapshot = { kind: 'reset', sessionId: 's1', displayTitle: '测试会话' };
  const store = { subscribe: () => () => {}, getSnapshot: () => snapshot, set: (value) => { snapshot = value; } };
  const calls = [];
  const tree = TurnActionDialog({ turnActionStore: store, runTurnAction: (request, stopActivity) => { calls.push({ request, stopActivity }); return Promise.resolve({ ok: true, reload: true }); }, t });
  const allText = textOf(tree);
  check('重置确认框仍显示重置标题和说明',
    allText.includes('reset.title') && allText.includes('reset.desc') && allText.includes('title=测试会话'),
    allText);
  const danger = (() => {
    let found;
    walk(tree, (node) => {
      if (node.type === 'button' && String(node.props.className).includes('buttonDanger')) found = node;
    });
    return found;
  })();
  danger.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  check('重置确认按钮调用同一个动作入口', calls.length === 1 && calls[0].request.kind === 'reset' && calls[0].stopActivity === false);
  check('重置动作返回 reload=true 时仍重载整页', reloads === 1, String(reloads));
}

globalThis.window = previousWindow;
if (failures.length > 0) {
  console.error('\n' + String(failures.length) + ' check(s) failed');
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
