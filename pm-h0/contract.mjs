/**
 * PM 契约测试：选择器语法、op 归一化、工具参数、命令与基本落盘。
 *
 * 这里只依赖 fixture 和真实 SessionStore；不构造 cookie，也不使用 set 语义。
 */
import { makeCounter, makeStore, seeded, openStep, toolCall, textOf } from './testkit.mjs';
import { apply } from './index.js';
import { parseUnitSpan, parseUnitRange, isThisSelector, currentUnits } from './units.js';
import { normalizeOp, parseOpText, normalizeSelector } from './opshape.js';
import { parsePlasticizeCommand } from './commands.js';
import { flush, lockedSeqs, appendSafetyRecord, verifyLastCommit, stageUserOperation, flushUserOperations, pendingUserOperations } from './engine.js';
import { Context, SessionStore, SystemPrompt, ToolRuntime } from './host.mjs';

const { ok, done } = makeCounter('contract');
const quiet = { warn() {}, info() {}, error() {} };
const NL = String.fromCharCode(10);

function errorOf(fn) {
  try { fn(); return undefined; } catch (error) { return String(error?.message ?? error); }
}
async function asyncErrorOf(fn) {
  try { await fn(); return undefined; } catch (error) { return String(error?.message ?? error); }
}

/** 完整的工具宿主（注册 + 真实 SessionStore）。 */
function fullStore() {
  const ctx = new Context();
  new SessionStore(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  apply(ctx, {});
  return ctx;
}

function fresh(id) {
  const ctx = fullStore();
  const session = seeded(ctx, id);
  openStep(session, 1, 1);
  return { ctx, session };
}

console.log(NL + 'A 选择器语法');

ok(JSON.stringify(parseUnitSpan('unit 17')) === JSON.stringify({ start: 17, end: 17 }), 'unit 17 → {17,17}');
ok(JSON.stringify(parseUnitSpan('unit 17 to 20')) === JSON.stringify({ start: 17, end: 20 }), 'unit 17 to 20 → 闭区间');
for (const [text, expected] of [
  ['unit 17 through 20', { start: 17, end: 20 }],
  ['unit 17 til 20', { start: 17, end: 20 }],
  ['unit 17 - 20', { start: 17, end: 20 }],
  ['unit 17–20', { start: 17, end: 20 }],
  ['17 to 20', { start: 17, end: 20 }],
  ['17', { start: 17, end: 17 }],
  ['unit 17:', { start: 17, end: 17 }],
]) {
  ok(JSON.stringify(parseUnitSpan(text)) === JSON.stringify(expected), '接受 ' + JSON.stringify(text), JSON.stringify(parseUnitSpan(text)));
}
for (const bad of ['[17,28]', '(17,20)', 'unit 20 to 17', '', 'unit', 'unit x', '-1', 'unit -1', 'unit 1 to', 'unit 1 to 2 to 3']) {
  ok(errorOf(() => parseUnitSpan(bad)) !== undefined, '拒绝非法选择器 ' + JSON.stringify(bad), errorOf(() => parseUnitSpan(bad)));
}
ok(errorOf(() => parseUnitRange('0 to 1000000000'))?.includes('too large') === true, '超大区间先拒绝、不分配数组');
ok(JSON.stringify(parseUnitRange('0 to 3')) === '[0,1,2,3]', '正常区间展开');
ok(errorOf(() => parseUnitSpan('this')) !== undefined, 'parseUnitSpan 拒绝 this（由调用方解析）');
ok(isThisSelector('this') && isThisSelector(' this: ') && !isThisSelector('unit 17'), 'isThisSelector 判定');

console.log(NL + 'A2 op 文本');
ok(parseOpText('unit 17 to 28: 摘要').positions === 'unit 17 to 28', '区间选择器');
ok(parseOpText('unit 17: to be continued').new_text === 'to be continued', '冒号后以 to 开头的文本不被误判');
ok(parseOpText('unit 17: a: b').new_text === 'a: b', '文本里的冒号保留');
ok(parseOpText('unit 17：全角冒号').new_text === '全角冒号', '命令接受全角冒号');
ok(parseOpText('unit 17: x  ').new_text === 'x  ', '替代文本的尾随空格保留');
ok(parseOpText('unit 17').new_text === '', '无冒号即纯隐藏');
ok(parseOpText('unit 17:').new_text === '', '空文本即纯隐藏');
ok(parseOpText('this: x').positions === 'this', '工具路径接受 this');
ok(errorOf(() => parseOpText('unit 17 文本'))?.includes('冒号') === true, '缺冒号提示');
ok(errorOf(() => parseOpText('this: x', { allowThis: false }))?.includes('this') === true, 'allowThis:false 拒绝 this');
ok(errorOf(() => parseOpText('')) !== undefined, '空命令文本报错');

console.log(NL + 'A3 normalizeOp');
ok(JSON.stringify(normalizeOp({ positions: 'unit 1' }, 0)) === JSON.stringify({ positions: 'unit 1', new_text: '', lock_this: false }), '默认值');
for (const [label, raw, needle] of [
  ['spans 旧字段', { spans: ['(1,2)'] }, 'unknown field'],
  ['缺 positions', {}, 'positions'],
  ['数组 positions', { positions: [] }, 'ONE selector'],
  ['空字符串 positions', { positions: '' }, 'ONE selector'],
  ['new_text 非字符串', { positions: 'unit 1', new_text: 1 }, 'new_text'],
  ['lock_this 非布尔', { positions: 'unit 1', lock_this: 1 }, 'lock_this'],
  ['types 旧字段', { positions: 'unit 1', types: ['user'] }, 'unknown field'],
]) {
  ok(errorOf(() => normalizeOp(raw, 0))?.includes(needle) === true, '拒绝 ' + label);
}
ok(normalizeSelector(undefined) === undefined && normalizeSelector(3) === 3, 'normalizeSelector 通过');
ok(errorOf(() => normalizeSelector([], 'messages_position')) !== undefined, 'normalizeSelector 拒绝数组');

console.log(NL + 'A4 命令文本');
const cmd = (text) => parsePlasticizeCommand(text, 'zh');
ok(cmd('clear').action === 'clear', 'clear');
ok(cmd('prelock').mode === 'prelock', 'prelock');
ok(cmd('hide unit 3').kind === 'project' && cmd('hide unit 3').newText === '', 'hide');
ok(cmd('lock unit 3 to 7').kind === 'lock', 'lock 区间');
ok(cmd('unlock unit 3').kind === 'unlock', 'unlock');
ok(cmd('unlock all').mode === 'all', 'unlock all');
ok(cmd('unit 17: 新文本').newText === '新文本', '投影命令');
ok(errorOf(() => cmd('lock all')) !== undefined, 'lock all 取消');
ok(errorOf(() => cmd('this: x'))?.includes('this') === true, '命令拒绝 this');
ok(errorOf(() => cmd('unit 17 缺冒号'))?.includes('冒号') === true, '命令缺冒号提示');
for (const sample of ['unit 17: 文本', 'unit 17 to 28: 文本', 'unit 17']) {
  const fromText = parseOpText(sample);
  const fromJson = normalizeOp({ positions: fromText.positions, new_text: fromText.new_text }, 0);
  ok(JSON.stringify(fromText) === JSON.stringify(fromJson), '命令 ≡ 同一个 op：' + sample);
}

console.log(NL + 'B 工具层');
{
  const ctx = fullStore();
  ok(['plasticize', 'retrospect', 'letter'].every((name) => ctx.tools.get(name) !== undefined), '三个工具已注册');
  const session = seeded(ctx, 'contract-tool');
  openStep(session, 1, 1);
  const def = ctx.tools.get('plasticize');
  const call = (args, id) => {
    toolCall(session, { turn: 1, step: 1 }, id, args);
    return def.execute(args, { agent: { session }, callId: id });
  };
  ok((await asyncErrorOf(() => call({}, 'p-none')))?.includes('ops') === true, '缺 ops 被拒绝');
  ok((await asyncErrorOf(() => call({ ops: [] }, 'p-empty')))?.includes('non-empty') === true, '空 ops 被拒绝');
  ok((await asyncErrorOf(() => call({ ops: 'x' }, 'p-type')))?.includes('Invalid tool arguments') === true, 'ops 类型错误');
  const legacy = await asyncErrorOf(() => call({ ops: [{ positions: 'unit 1' }], option: 'set' }, 'p-legacy'));
  ok(legacy?.includes('Invalid tool arguments') === true, '未知顶层 option 被 schema 拒绝', legacy);
  ok((await asyncErrorOf(() => call({ ops: [{ positions: 'unit 0', new_text: 'X' }] }, 'p-sys')))?.includes('系统提示') === true, 'unit 0 只读');
  ok((await asyncErrorOf(() => call({ ops: [{ positions: 'unit 999' }] }, 'p-oor')))?.includes('out of range') === true, '越界');
  const registered = await call({ ops: [{ positions: 'unit 2', new_text: 'X' }] }, 'p-ok');
  ok(registered.text.includes('Registered 1 segment'), '正常登记回执', registered.text.slice(0, 80));
  ok(registered.text.includes('Logical generation'), '回执带逻辑世代');
  const thisCall = await call({ ops: [{ positions: 'this', new_text: 'T' }] }, 'p-this');
  ok(thisCall.text.includes('Registered 1 segment'), 'this 在工具执行期可登记');
}

console.log(NL + 'C3 用户命令：无 open step 时延后，不能写无 turn/step 的事件');
{
  const { session } = fresh('contract-user');
  stageUserOperation(session, { kind: 'project', mode: 'range', positions: 'unit 1', newText: '⟨CMD⟩' });
  ok(pendingUserOperations(session) === 1, '命令已登记');
  const first = await flushUserOperations(session, undefined, quiet);
  ok(first.projections === 0 && pendingUserOperations(session) === 1, '无 step 时延后且保留待办', JSON.stringify({ first, pending: pendingUserOperations(session) }));
  ok(session.snapshotEvents().every((event) => event.type !== 'developer/message' || event.data?.message?.source?.kind !== 'pm-surface'), '无 step 时不写 surface');
  session.append('step/start', { turn: 1, step: 2 });
  const second = await flushUserOperations(session, { turn: 1, step: 2 }, quiet);
  const dev = session.snapshotEvents().find((event) => event.type === 'developer/message' && event.data?.message?.source?.kind === 'pm-surface');
  ok(second.projections === 1 && pendingUserOperations(session) === 0 && dev?.data?.step === 2, '下一个 step 落地', JSON.stringify(second));
  const lockCtx = fresh('contract-user-lock');
  const locked = errorOf(() => stageUserOperation(lockCtx.session, { kind: 'lock', mode: 'range', positions: 'unit 0' }));
  ok(locked === undefined, 'lock unit 0 不被当作“重塑系统提示”', String(locked));
}

console.log(NL + 'C2 损坏提示也必须写合法 turn/step');
{
  const { session } = fresh('contract-damage');
  const from = session.seq + 1;
  session.append('plugin:plastic-memories/commit', { callId: 'broken', from, to: from, count: 1, hash: 'deadbeef' });
  session.append('plugin:plastic-memories/locks', { op: 'lock', seqs: [], comment: 'test' });
  const first = flush(session, { openStep: undefined }, quiet);
  ok(first.applied === 0 && session.snapshotEvents().some((event) => event.type === 'plugin:plastic-memories/damaged'), '无 step 时只写私有 damaged 记录', JSON.stringify(first));
  ok(session.snapshotEvents().every((event) => event.type !== 'developer/message' || event.data?.message?.source?.kind !== 'pm-notice'), '无 step 时不写可见提示');
  session.append('step/start', { turn: 1, step: 2 });
  const second = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  const notice = session.snapshotEvents().find((event) => event.type === 'developer/message' && event.data?.message?.source?.kind === 'pm-notice');
  ok(second.applied === 0 && notice !== undefined, '下一个打开的 step 补可见提示', JSON.stringify(second));
  ok(notice.data.turn === 1 && notice.data.step === 2, '损坏提示落在打开的 step', JSON.stringify({ turn: notice?.data?.turn, step: notice?.data?.step }));
  const events = JSON.parse(JSON.stringify(session.snapshotEvents())).filter((event) => event.type !== 'session');
  const ctx2 = makeStore();
  let reloadError;
  try { ctx2.sessions.create('contract-damage-mirror', { seed: events }); } catch (error) { reloadError = String(error?.message ?? error); }
  ok(reloadError === undefined, '损坏日志加提示后仍可重新加载', reloadError);
}

console.log(NL + 'C 行为层');
{
  const { session } = fresh('contract-behavior');
  const before = currentUnits(session);
  const target = before[1];
  const args = { ops: [{ positions: 'unit 1', new_text: '⟨REPLACED⟩' }] };
  toolCall(session, { turn: 1, step: 1 }, 'b-1', args);
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(result.applied === 1 && result.skipped === 0, '落地 1 条', JSON.stringify(result));
  const replaces = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace');
  const explicit = replaces.filter((event) => event.data?.message?.source?.note === undefined);
  ok(explicit.length === 1, '只写一条显式 replace', String(explicit.length));
  const rep = explicit[0];
  ok(rep.surfaceOp.startSeq === target.seq && rep.surfaceOp.endSeq === target.seqs[target.seqs.length - 1], '区间端点 = 目标单元首尾 seq', JSON.stringify({ rep: rep.surfaceOp, target: target.seqs }));
  ok(JSON.stringify(rep.sourceEventSeqs) === JSON.stringify(target.seqs), 'sourceEventSeqs = 目标单元全部 seq');
  ok(rep.data.message.content[0]?.text === '⟨REPLACED⟩', '替代文本正确');
  ok(textOf(session).includes('⟨REPLACED⟩'), '替代文本进入工作面');
  ok(session.snapshotEvents().some((event) => event.type === 'plugin:plastic-memories/commit'), '写 WAL commit');
  const checkpoint = session.snapshotEvents().find((event) => event.type === 'plugin:plastic-memories/commit-checkpoint');
  const commit = session.snapshotEvents().find((event) => event.type === 'plugin:plastic-memories/commit');
  ok(checkpoint !== undefined && checkpoint.data.upTo === commit.data.to, 'checkpoint.upTo = 最后一个数据事件 seq', JSON.stringify({ upTo: checkpoint?.data?.upTo, to: commit?.data?.to }));
  const withoutCheckpoint = session.snapshotEvents().filter((event) => event.type !== 'plugin:plastic-memories/commit-checkpoint');
  const health = verifyLastCommit({ snapshotEvents: () => withoutCheckpoint }, quiet);
  ok(health.ok === true, '去掉 checkpoint 后 commit 哈希仍然可校验（seq 偏移正确）', JSON.stringify(health));
  const events = JSON.parse(JSON.stringify(session.snapshotEvents())).filter((event) => event.type !== 'session');
  const mirror = makeStore().sessions.create('contract-behavior-mirror', { seed: events });
  ok(JSON.stringify([...mirror.surface.nodes]) === JSON.stringify([...session.surface.nodes]), '重放后工作面一致');
}

{
  const { session } = fresh('contract-hide');
  const target = currentUnits(session)[1];
  toolCall(session, { turn: 1, step: 1 }, 'h-1', { ops: [{ positions: 'unit 1' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const rep = session.snapshotEvents().find((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(Array.isArray(rep?.data?.message?.content) && rep.data.message.content.length === 0, '空文本写成空 content');
  ok(!currentUnits(session).some((unit) => unit.seqs.includes(target.seq)), '被隐藏单元不再出现在单元表');
}

{
  const { session } = fresh('contract-multi');
  const args = { ops: [{ positions: 'unit 1', new_text: 'A' }, { positions: 'unit 3', new_text: 'B' }] };
  toolCall(session, { turn: 1, step: 1 }, 'm-1', args);
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 1 && result.explicit === 2, '两条 op 写两条 surfaceOp', JSON.stringify(result));
  ok(reps.length === 2 && reps[0].data.message.content[0].text === 'A' && reps[1].data.message.content[0].text === 'B', '按 op 顺序写');
}

{
  const { session } = fresh('contract-overlap');
  const args = { ops: [{ positions: 'unit 1', new_text: 'A' }, { positions: 'unit 1', new_text: 'B' }] };
  toolCall(session, { turn: 1, step: 1 }, 'o-1', args);
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(result.applied === 0 && result.skipped === 1, '完全相同的两个 op 被拒绝，不静默去重', JSON.stringify(result));
  ok(session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined).length === 0, '不写显式 replace');
  const rejects = session.snapshotEvents().filter((event) => event.type === 'plugin:plastic-memories/reject');
  ok(rejects.length === 1, '写一条 reject');
  const notice = session.deriveMessages().at(-1);
  ok(String(notice?.content?.[0]?.text ?? '').includes('NOT applied'), '留下可见提示', String(notice?.content?.[0]?.text ?? '').slice(0, 60));
  const second = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(second.applied === 0 && second.skipped === 0 && session.snapshotEvents().filter((event) => event.type === 'plugin:plastic-memories/reject').length === 1, '拒绝后不重复重试');
}

{
  const { session } = fresh('contract-lock');
  const target = currentUnits(session)[1];
  appendSafetyRecord(session, { op: 'lock', seqs: [target.seq], comment: 'contract' });
  toolCall(session, { turn: 1, step: 1 }, 'l-1', { ops: [{ positions: 'unit 1', new_text: 'X' }] });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(result.applied === 0 && result.skipped === 1, '边界上命中安全区被拒绝');
  ok(lockedSeqs(session).has(target.seq), '锁仍在');
}

{
  const { session } = fresh('contract-lock-this');
  const target = currentUnits(session)[1];
  toolCall(session, { turn: 1, step: 1 }, 'lt-1', { ops: [{ positions: 'unit 1', new_text: 'LOCKED', lock_this: true }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const rep = session.snapshotEvents().find((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(rep !== undefined && lockedSeqs(session).has(rep.seq), 'lock_this 锁定替代节点本身');
  ok(!lockedSeqs(session).has(target.seq), '不锁定原节点');
}

{
  const { session } = fresh('contract-autohide');
  toolCall(session, { turn: 1, step: 1 }, 'r-1', { generation: 'self' }, { name: 'retrospect', resultText: '{}' });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  toolCall(session, { turn: 1, step: 2 }, 'ah-1', { ops: [{ positions: 'unit 1', new_text: 'X' }] });
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  ok(result.auto >= 1, '成功的 retrospect 单元被自动隐藏', JSON.stringify(result));
  ok(!currentUnits(session).some((unit) => unit.calls.some((call) => call.name === 'retrospect')), '自动隐藏后 retrospect 不在单元表');
}

done();
