/**
 * PM · 语法 → surfaceOp 独立差分测试。
 *
 * 本文件刻意不 import units.js / unitops.js：单元切分和选择器解析在这里用
 * 独立实现重写一遍，然后与真实 flush 写出的 surfaceOp 逐条比对。
 * 这样可以抓到“实现和规格一起错”的情况。
 */
import { makeCounter, seeded, openStep, toolCall } from './testkit.mjs';
import { Context, SessionStore, SystemPrompt, ToolRuntime, appendPluginRecord } from './host.mjs';
import { apply } from './index.js';
import { flush, installPrivateRecordAppender, logicalGenerationForCall, appendSafetyRecord } from './engine.js';
import { verifyPmSemantics } from './verify.js';
import { shapeOf, unitRangesOf } from './oracle.mjs';

const { ok, done } = makeCounter('translatetest');
const quiet = { warn() {}, info() {}, error() {} };
const NL = String.fromCharCode(10);
installPrivateRecordAppender(appendPluginRecord);

/** 独立单元切分：不 import units.js。 */
function oracleUnits(session) {
  const nodes = [...session.surface.nodes];
  const units = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index]);
    if (event === undefined) continue;
    // 空 developer 在 DSH 中派生为 null，不是模型消息，也不占 unit。
    if (event.type === 'developer/message' && session.deriveEventMessage(event) === null) continue;
    const seqs = [nodes[index]];
    if (event.type === 'assistant/message') {
      let cursor = index + 1;
      while (cursor < nodes.length) {
        const next = session.eventAt(nodes[cursor]);
        if (next?.type !== 'tool/result') break;
        seqs.push(nodes[cursor]);
        cursor += 1;
      }
      index = cursor - 1;
    }
    units.push({ n: units.length, seqs });
  }
  return units;
}

/** 独立选择器解析：只用于生成合法用例；非法用例另测。 */
function oracleSelector(text) {
  const raw = String(text).trim().replace(/:$/, '').trim();
  if (/^this$/iu.test(raw)) return 'this';
  const one = /^(?:unit\s*)?(\d+)$/iu.exec(raw);
  if (one !== null) return [Number(one[1]), Number(one[1])];
  const span = /^(?:unit\s*)?(\d+)\s*(?:to|through|til|-|–)\s*(?:unit\s*)?(\d+)$/iu.exec(raw);
  if (span !== null) return [Number(span[1]), Number(span[2])];
  throw new Error('oracle selector: ' + JSON.stringify(text));
}

function fresh(id) {
  const ctx = new Context();
  new SessionStore(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  apply(ctx, {});
  const session = seeded(ctx, id);
  openStep(session, 1, 1);
  return { ctx, session };
}

function callSeqOf(session, callId) {
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'assistant/message') continue;
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    if (content.some((block) => block?.type === 'tool-call' && (block.id === callId || block.callId === callId))) return event.seq;
  }
  return undefined;
}

/**
 * 跑一个用例：真实 flush vs 独立 oracle。
 * @returns {{result:object, spec:object, actual:Array, diffs:string[], audit:string[]}}
 */
function runCase(id, ops) {
  const { session } = fresh(id);
  const callId = id + '-call';
  toolCall(session, { turn: 1, step: 1 }, callId, { ops });
  const units = oracleUnits(session);
  const thisSeq = callSeqOf(session, callId);
  const preMessages = session.deriveMessages();
  const spec = [];
  const specError = [];
  const seen = [];
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    let range;
    try {
      const parsed = oracleSelector(op.positions);
      if (parsed === 'this') {
        const unit = units.find((entry) => entry.seqs.includes(thisSeq));
        if (unit === undefined) throw new Error('this not found');
        range = [unit.n, unit.n];
      } else {
        range = parsed;
      }
    } catch (error) {
      specError.push('#' + index + ':' + error.message);
      continue;
    }
    const [a, b] = range;
    if (a > b) { specError.push('#' + index + ':reversed'); continue; }
    if (a >= units.length || b >= units.length) { specError.push('#' + index + ':out-of-range'); continue; }
    const seqs = units.slice(a, b + 1).flatMap((unit) => unit.seqs);
    if (seen.some((other) => seqs.some((seq) => other.includes(seq)))) { specError.push('#' + index + ':overlap'); continue; }
    seen.push(seqs);
    spec.push({ a, b, seqs, text: typeof op.new_text === 'string' ? op.new_text : '' });
  }
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const actual = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  const diffs = [];
  if (specError.length > 0) {
    if (actual.length > 0) diffs.push('oracle 报错 ' + specError.join(',') + '，实际仍写 ' + String(actual.length));
  } else {
    if (actual.length !== spec.length) diffs.push('事件数不符：oracle ' + String(spec.length) + '，实际 ' + String(actual.length));
    for (let index = 0; index < Math.min(actual.length, spec.length); index += 1) {
      const event = actual[index];
      const want = spec[index];
      if (event.surfaceOp.startSeq !== want.seqs[0] || event.surfaceOp.endSeq !== want.seqs[want.seqs.length - 1]) {
        diffs.push('#' + index + ' 区间不符');
      }
      if (JSON.stringify(event.sourceEventSeqs) !== JSON.stringify(want.seqs)) diffs.push('#' + index + ' sourceEventSeqs 不符');
      const text = String(event.data?.message?.content?.[0]?.text ?? '');
      if (text !== want.text) diffs.push('#' + index + ' 文本不符');
      if (want.text.length === 0 && (event.data?.message?.content ?? []).length !== 0) diffs.push('#' + index + ' 空文本不是空 content');
    }
    if (actual.length === spec.length) {
      const wants = spec
        .slice()
        .sort((left, right) => left.a - right.a)
        .map((entry) => ({ positions: entry.a === entry.b ? entry.a : entry.a, new_text: entry.text }));
      // oracle.expectedMessages 需要按区间合并；用 numeric positions 逐段调用并手工拼接更直接。
      const expected = applyOracleMessages(preMessages, spec);
      const got = shapeOf(session.deriveMessages());
      if (JSON.stringify(got) !== JSON.stringify(shapeOf(expected))) diffs.push('结果消息与 oracle 不一致');
    }
  }
  const audit = verifyPmSemantics(session.snapshotEvents());
  return { result, spec, actual, diffs, audit, session };
}

/** 直接在消息数组上按单元区间替换，独立于 oracle.mjs 的 selector 解析。 */
function applyOracleMessages(messages, spec) {
  const ranges = unitRangesOf(messages);
  const edits = spec.slice().sort((left, right) => left.a - right.a);
  const out = [];
  let cursor = 0;
  for (const edit of edits) {
    const start = ranges[edit.a][0];
    const end = ranges[edit.b][1];
    for (; cursor < start; cursor += 1) out.push(messages[cursor]);
    if (edit.text.length > 0) out.push({ role: 'developer', content: [{ type: 'text', text: edit.text }] });
    cursor = end + 1;
  }
  for (; cursor < messages.length; cursor += 1) out.push(messages[cursor]);
  return out;
}

function expectClean(label, ops) {
  const result = runCase('t-' + label.replace(/[^a-z0-9]+/giu, '-'), ops);
  ok(result.diffs.length === 0, label + '：surfaceOp 与独立 oracle 一致', JSON.stringify(result.diffs).slice(0, 240));
  ok(result.audit.length === 0, label + '：通过独立审计', JSON.stringify(result.audit.slice(0, 2)));
  ok(result.result.applied === 1 && result.result.skipped === 0, label + '：flush 报告成功', JSON.stringify(result.result));
  return result;
}

console.log(NL + '① 所有别名必须落到同一段');
{
  const base = expectClean('unit 2 to 4', [{ positions: 'unit 2 to 4', new_text: '⟨RANGE⟩' }]);
  const range = base.spec[0].seqs;
  for (const alias of ['2 to 4', 'unit 2 through 4', 'unit 2 til 4', 'unit 2 - 4', 'unit 2–4']) {
    const result = expectClean(alias, [{ positions: alias, new_text: '⟨RANGE⟩' }]);
    ok(JSON.stringify(result.spec[0]?.seqs) === JSON.stringify(range), alias + '：与 unit 2 to 4 同段');
  }
}

console.log(NL + '② 单元素 / 区间 / 隐藏 / 文本');
expectClean('numeric single', [{ positions: 2, new_text: '⟨N⟩' }]);
expectClean('unit single', [{ positions: 'unit 2', new_text: '⟨U⟩' }]);
expectClean('range', [{ positions: 'unit 1 to 3', new_text: '⟨R⟩' }]);
expectClean('hide range', [{ positions: 'unit 2 to 3' }]);
expectClean('text with newlines', [{ positions: 'unit 2', new_text: 'line1\nline2\n' }]);
expectClean('whitespace text is not a hole', [{ positions: 'unit 2', new_text: '   ' }]);

console.log(NL + '③ this 必须覆盖整个单元（含 tool/result）');
{
  const result = expectClean('this', [{ positions: 'this', new_text: '⟨THIS⟩' }]);
  const rep = result.actual[0];
  const unit = oracleUnits(result.session).find((entry) => entry.seqs.includes(rep.surfaceOp.startSeq));
  ok(rep.sourceEventSeqs.length >= 2, 'this 覆盖 assistant + 至少一个 tool result', JSON.stringify(rep.sourceEventSeqs));
  ok(rep.surfaceOp.endSeq === rep.sourceEventSeqs.at(-1), 'this 的终点是单元最后一个 seq');
  void unit;
}

console.log(NL + '④ 多 op：顺序、区间、互不重叠');
{
  const result = expectClean('multi', [
    { positions: 'unit 1', new_text: '⟨A⟩' },
    { positions: 'unit 3 to 4', new_text: '⟨B⟩' },
    { positions: 'unit 6' },
  ]);
  ok(result.actual.length === 3 && result.result.explicit === 3, '三条 op → 三条 surfaceOp');
  ok(result.actual.map((event) => event.data.message.content[0]?.text ?? '').join('|') === '⟨A⟩|⟨B⟩|', '文本顺序与 op 顺序一致');
}

console.log(NL + '⑤ overlap / 越界 / 系统提示 / 安全区');
{
  const duplicate = runCase('t-dup', [{ positions: 'unit 2', new_text: 'A' }, { positions: 'unit 2', new_text: 'B' }]);
  ok(duplicate.actual.length === 0 && duplicate.result.skipped === 1, '完全相同的区间被拒绝，不静默去重');
  const partial = runCase('t-partial', [{ positions: 'unit 2 to 4', new_text: 'A' }, { positions: 'unit 3', new_text: 'B' }]);
  ok(partial.actual.length === 0 && partial.result.skipped === 1, '部分重叠被拒绝');
  const oor = runCase('t-oor', [{ positions: 'unit 999', new_text: 'X' }]);
  ok(oor.actual.length === 0 && oor.result.skipped === 1, '越界被拒绝');
  const sys = runCase('t-sys', [{ positions: 'unit 0', new_text: 'X' }]);
  ok(sys.actual.length === 0 && sys.result.skipped === 1, '系统提示被拒绝');
  // 在调用之后加锁：调用期看不到，边界上必须拒绝。
  {
    const { session } = fresh('t-lock-boundary');
    const units = oracleUnits(session);
    toolCall(session, { turn: 1, step: 1 }, 'lb', { ops: [{ positions: 'unit 2', new_text: 'X' }] });
    session.append('plugin:plastic-memories/locks', { op: 'lock', seqs: [units[2].seqs[0]] });
    const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
    const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
    ok(result.applied === 0 && result.skipped === 1 && reps.length === 0, '调用后才加锁：边界拒绝且不写 replace', JSON.stringify(result));
  }
}

console.log(NL + '⑥ 空 developer 洞不占 unit');
{
  const { session } = fresh('t-hole');
  // 先隐藏 unit 1，制造一个空 developer 洞。
  toolCall(session, { turn: 1, step: 1 }, 'h1', { ops: [{ positions: 'unit 1' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const afterHide = oracleUnits(session);
  const target = afterHide[2];
  toolCall(session, { turn: 1, step: 1 }, 'h2', { ops: [{ positions: 'unit 2', new_text: '⟨AFTER⟩' }] });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const rep = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined).at(-1);
  ok(result.applied === 1 && rep !== undefined, '洞之后的 unit 仍可正常选中');
  ok(rep.surfaceOp.startSeq === target.seqs[0], 'unit 2 指向洞之后的第一个可见单元', JSON.stringify({ rep: rep?.surfaceOp, target: target?.seqs }));
}

console.log(NL + '⑦ PTC：arguments 是 JSON 字符串也要认');
{
  const ctx = new Context();
  new SessionStore(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  apply(ctx, {});
  const session = seeded(ctx, 't-ptc');
  openStep(session, 1, 1);
  const root = 'root-ptc';
  const sub = root + ':ptc:1';
  const args = { ops: [{ positions: 'unit 2', new_text: '⟨PTC⟩' }] };
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'am-ptc', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: root, name: 'run_code', arguments: '{}' }] },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('tool/ptc-dispatch-start', { rootCallId: root, parentCallId: root, subCallId: sub, name: 'plasticize', arguments: JSON.stringify(args) });
  session.append('tool/ptc-dispatch', { rootCallId: root, parentCallId: root, subCallId: sub, name: 'plasticize', arguments: JSON.stringify(args), isError: false, content: [{ type: 'text', text: 'ok' }] });
  session.append('tool/result', {
    turn: 1, step: 1,
    message: { id: 'tr-ptc', role: 'tool', toolCallId: root, content: [{ type: 'text', text: 'ok' }], isError: false, source: { kind: 'tool', callId: root } },
  }, { surfaceOp: 'append' });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 1 && reps.length === 1 && reps[0].data.message.content[0].text === '⟨PTC⟩', 'PTC 字符串参数被解析并落地', JSON.stringify(result));
}

console.log(NL + '⑨ 单元表必须与 retrospect 的可见消息同源');
{
  const { session } = fresh('t-units-empty');
  const { currentUnits } = await import('./units.js');
  const before = currentUnits(session).length;
  session.append('developer/message', { message: { role: 'developer', content: [] } }, { surfaceOp: 'append' });
  ok(currentUnits(session).length === before, '空 developer 不占 unit');
  session.append('assistant/message', { message: { role: 'assistant', content: [] } }, { surfaceOp: 'append' });
  ok(currentUnits(session).length === before, '空 assistant 不占 unit');
  session.append('system/message', { message: { role: 'system', content: [] } }, { surfaceOp: 'append' });
  ok(currentUnits(session).length === before, '空 system 不占 unit');
  const orphan = session.append('tool/result', { message: { role: 'tool', toolCallId: 'nobody', content: [{ type: 'text', text: 'orphan' }] } }, { surfaceOp: 'append' }).seq;
  ok(currentUnits(session).length === before + 1, '孤儿 tool/result 单独成一个 unit');
  ok(currentUnits(session).at(-1).seqs.includes(orphan), '孤儿结果没有被前一个 assistant 吞并');
}

console.log(NL + '⑩ assistant 只吞并属于自己 callId 的 tool/result');
{
  const { session } = fresh('t-units-pair');
  const { currentUnits } = await import('./units.js');
  const before = currentUnits(session).length;
  session.append('assistant/message', {
    turn: 2, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-A', name: 'bash', arguments: '{}' }] },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('tool/result', {
    turn: 2, step: 1,
    message: { role: 'tool', toolCallId: 'call-B', content: [{ type: 'text', text: 'wrong result' }] },
  }, { surfaceOp: 'append' });
  const units = currentUnits(session);
  ok(units.length === before + 2, '不匹配的 tool/result 另起一个 unit', JSON.stringify({ before, after: units.length }));
  ok(units.at(-1).seqs.length === 1, '孤儿结果没有和 assistant 合并');
}

console.log(NL + '⑪ 跨空 developer 洞的区间必须包含洞');
{
  const { session } = fresh('t-cross-hole');
  const { currentUnits } = await import('./units.js');
  // 先隐藏 unit 3，制造一个洞；然后选择跨洞的 unit 2 to 3。
  toolCall(session, { turn: 1, step: 1 }, 'hole-1', { ops: [{ positions: 'unit 3' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const holeSeq = session.snapshotEvents().find((event) => event.type === 'developer/message' && event.data?.message?.content?.length === 0)?.seq;
  const units = currentUnits(session);
  ok(holeSeq !== undefined && units.length >= 4, '洞已生成', JSON.stringify({ holeSeq, units: units.length }));
  const before = session.seq;
  toolCall(session, { turn: 1, step: 1 }, 'hole-2', { ops: [{ positions: 'unit 2 to 3', new_text: '⟨CROSS⟩' }] });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const rep = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined).at(-1);
  ok(result.applied === 1 && rep !== undefined, '跨洞区间可以落地', JSON.stringify(result));
  ok(rep.sourceEventSeqs.includes(holeSeq), 'sourceEventSeqs 包含中间的洞', JSON.stringify(rep?.sourceEventSeqs));
  void before;
}

console.log(NL + '⑫ lock_this 空文本要被拒绝');
{
  const { session } = fresh('t-lock-empty');
  const { currentUnits } = await import('./units.js');
  void currentUnits;
  toolCall(session, { turn: 1, step: 1 }, 'le-1', { ops: [{ positions: 'unit 1', new_text: '', lock_this: true }] });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(result.applied === 0 && result.skipped === 1, 'lock_this + 空文本被拒绝', JSON.stringify(result));
}

console.log(NL + '⑬ 替换节点之后的区间不能端点反转');
{
  const { session } = fresh('t-reverse');
  toolCall(session, { turn: 1, step: 1 }, 'rev-1', { ops: [{ positions: 'unit 2', new_text: '⟨FIRST⟩' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  toolCall(session, { turn: 1, step: 2 }, 'rev-2', { ops: [{ positions: 'unit 2 to 3', new_text: '⟨SECOND⟩' }] });
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  const rep = reps.at(-1);
  const nodes = [...session.surface.nodes];
  ok(result.applied === 1 && rep !== undefined, '第二次替换落地', JSON.stringify(result));
  ok(nodes.indexOf(rep.surfaceOp.startSeq) <= nodes.indexOf(rep.surfaceOp.endSeq), 'startSeq 在 endSeq 之前（按工作面顺序）', JSON.stringify({ start: rep.surfaceOp.startSeq, end: rep.surfaceOp.endSeq }));
  ok(rep.sourceEventSeqs[0] === rep.surfaceOp.startSeq && rep.sourceEventSeqs.at(-1) === rep.surfaceOp.endSeq, 'sourceEventSeqs 首尾与 surfaceOp 一致');
}

console.log(NL + '⑭ turn-stopping 已 step/end：surface 必须延后，不能写进关闭的 step');
{
  const { session } = fresh('t-turnstop');
  toolCall(session, { turn: 1, step: 1 }, 'ts-1', { ops: [{ positions: 'unit 2', new_text: '⟨TS⟩' }] });
  session.append('step/end', { turn: 1, step: 1 });
  const deferred = flush(session, { openStep: undefined }, quiet);
  const devBefore = session.snapshotEvents().find((event) => event.type === 'developer/message' && event.data?.message?.source?.kind === 'pm-surface');
  ok(deferred.applied === 0 && devBefore === undefined, 'step 关闭时没有任何 developer/surface 写入', JSON.stringify(deferred));
  session.append('step/start', { turn: 1, step: 2 });
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  const dev = session.snapshotEvents().find((event) => event.type === 'developer/message' && event.data?.message?.source?.kind === 'pm-surface');
  ok(result.applied === 1 && dev !== undefined, '下一个打开的 step 才落地', JSON.stringify(result));
  ok(dev.data.turn === 1 && dev.data.step === 2, 'developer 事件落在当前打开的 step', JSON.stringify({ turn: dev?.data?.turn, step: dev?.data?.step }));
  const events = JSON.parse(JSON.stringify(session.snapshotEvents())).filter((event) => event.type !== 'session');
  const mirrorCtx = new Context();
  new SessionStore(mirrorCtx);
  let mirrorError;
  try { mirrorCtx.sessions.create('t-turnstop-mirror', { seed: events }); } catch (error) { mirrorError = String(error?.message ?? error); }
  ok(mirrorError === undefined, '延后写出的日志可以重新加载', mirrorError);
}

console.log(NL + '⑮ 工具回执的逻辑世代不能把“稍后会被拒绝”的声明算进去');
{
  const { session } = fresh('t-logical');
  const units = (await import('./units.js')).currentUnits(session);
  appendSafetyRecord(session, { op: 'lock', seqs: [units[2].seqs[0]], comment: 'test' });
  toolCall(session, { turn: 1, step: 1 }, 'lg-a', { ops: [{ positions: 'unit 2', new_text: 'A' }] });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  toolCall(session, { turn: 1, step: 2 }, 'lg-b', { ops: [{ positions: 'unit 3', new_text: 'B' }] });
  const predicted = logicalGenerationForCall(session, 'lg-b');
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  const logicalEvent = session.snapshotEvents().find((event) => event.type === 'plugin:plastic-memories/logical' && event.data?.callId === 'lg-b');
  ok(predicted === 0, '前序安全区声明被跳过，回执逻辑世代 = 0', String(predicted));
  ok(result.applied === 1 && result.skipped === 1 && logicalEvent?.data?.logical === 0, '边界上 b 落地且 logical = 0', JSON.stringify({ result, logical: logicalEvent?.data?.logical }));
}

console.log(NL + '⑯ 两条声明冲突时只拒绝冲突的那条');
{
  const { session } = fresh('t-batch-conflict');
  toolCall(session, { turn: 1, step: 1 }, 'bc-a', { ops: [{ positions: 'unit 2', new_text: '⟨A⟩' }] });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  toolCall(session, { turn: 1, step: 2 }, 'bc-b', { ops: [{ positions: 'unit 2', new_text: '⟨B⟩' }] });
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  const logical = session.snapshotEvents().filter((event) => event.type === 'plugin:plastic-memories/logical').map((event) => event.data.callId);
  ok(result.applied === 1 && result.skipped === 1 && reps.length === 1, '合法声明落地、冲突声明被拒', JSON.stringify(result));
  ok(reps[0].data.message.content[0].text === '⟨A⟩', '先到的声明保留');
  ok(logical.length === 1 && logical[0] === 'bc-a', '只为合法声明写 logical', JSON.stringify(logical));
  ok(session.snapshotEvents().some((event) => event.type === 'plugin:plastic-memories/reject' && event.data.callId === 'bc-b'), '冲突声明留下 reject');
}

console.log(NL + '⑧ 随机差分（120 例）');
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let randomPass = 0;
const randomFails = [];
for (let index = 0; index < 120; index += 1) {
  const random = rng(9000 + index);
  const probe = fresh('probe-' + index);
  const total = oracleUnits(probe.session).length;
  const picks = [];
  const attempts = 1 + Math.floor(random() * 3);
  for (let attempt = 0; attempt < attempts * 8 && picks.length < attempts; attempt += 1) {
    const a = 1 + Math.floor(random() * Math.max(1, total - 2));
    const b = Math.min(total - 1, a + Math.floor(random() * 3));
    if (picks.some(([lo, hi]) => !(b < lo || a > hi))) continue;
    picks.push([a, b]);
  }
  if (picks.length === 0) picks.push([1, 1]);
  picks.sort((left, right) => left[0] - right[0]);
  const ops = picks.map(([a, b], i) => ({
    positions: a === b ? 'unit ' + String(a) : 'unit ' + String(a) + ' to ' + String(b),
    new_text: random() < 0.35 ? '' : '⟨R' + String(index) + '-' + String(i) + '⟩',
  }));
  const result = runCase('rand-' + index, ops);
  if (result.diffs.length === 0 && result.audit.length === 0) randomPass += 1;
  else randomFails.push({ index, ops, diffs: result.diffs.slice(0, 2), audit: result.audit.slice(0, 1), result: result.result });
}
ok(randomPass === 120, '随机 120 例全部与独立 oracle 一致：' + String(randomPass) + '/120', JSON.stringify(randomFails.slice(0, 2)).slice(0, 500));

done();
