/**
 * PM · PTC 呈现路径回归。
 *
 * PTC 模式下模型通过 run_code 调用工具，日志里没有内层 tool-call 块；
 * 声明只在 tool/ptc-dispatch-start 里。测试必须用这个形态，不能用 native 冒充。
 */
import { makeCounter, seeded, openStep, textOf } from './testkit.mjs';
import { Context, SessionStore, SystemPrompt, ToolRuntime } from './host.mjs';
import { apply } from './index.js';
import { flush, pendingReport, installPrivateRecordAppender } from './engine.js';
import { appendPluginRecord } from './host.mjs';

const { ok, done } = makeCounter('ptctest');
const quiet = { warn() {}, info() {}, error() {} };
const NL = String.fromCharCode(10);
installPrivateRecordAppender(appendPluginRecord);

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

/** 注入一条 PTC 内层调用。argumentsText 可以是对象或 JSON 字符串。 */
function ptcCall(session, at, root, args, options = {}) {
  const sub = root + ':ptc:1';
  session.append('assistant/message', {
    turn: at.turn,
    step: at.step,
    message: {
      id: 'am-' + root,
      role: 'assistant',
      source: { kind: 'model', provider: 'q', model: 'd' },
      content: [{ type: 'tool-call', id: root, name: 'run_code', arguments: '{}' }],
    },
    stream: [],
  }, { surfaceOp: 'append' });
  const raw = typeof args === 'string' ? args : JSON.stringify(args);
  session.append('tool/ptc-dispatch-start', { rootCallId: root, parentCallId: root, subCallId: sub, name: options.name ?? 'plasticize', arguments: options.rawArguments ?? args });
  if (options.finish === false) return { sub, resultSeq: undefined };
  session.append('tool/ptc-dispatch', {
    rootCallId: root,
    parentCallId: root,
    subCallId: sub,
    name: options.name ?? 'plasticize',
    arguments: args,
    isError: options.isError === true,
    content: [{ type: 'text', text: options.resultText ?? 'ok' }],
  });
  const resultSeq = session.append('tool/result', {
    turn: at.turn,
    step: at.step,
    message: {
      id: 'tr-' + root,
      role: 'tool',
      toolCallId: root,
      content: [{ type: 'text', text: options.resultText ?? 'ok' }],
      isError: options.isError === true,
      source: { kind: 'tool', callId: root },
    },
  }, { surfaceOp: 'append' }).seq;
  void raw;
  return { sub, resultSeq };
}

console.log(NL + '① PTC 对象参数：认得出、写得对');
{
  const { session } = fresh('ptc-obj');
  const { resultSeq } = ptcCall(session, { turn: 1, step: 1 }, 'root-1', { ops: [{ positions: 'this', new_text: '⟨PTC⟩' }] });
  ok(pendingReport(session).length === 1 && pendingReport(session)[0].via === 'ptc', '认出 PTC 声明', JSON.stringify(pendingReport(session)));
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 1 && reps.length === 1, '落地一条 replace', JSON.stringify(result));
  ok(reps[0].sourceEventSeqs.at(-1) === resultSeq, 'this 覆盖到工具结果', JSON.stringify(reps[0].sourceEventSeqs));
  ok(textOf(session).includes('⟨PTC⟩'), '替代文本进入上下文');
  const seqBefore = session.seq;
  const again = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(session.seq === seqBefore && again.applied === 0, '第二次 flush 幂等');
}

console.log(NL + '② PTC 字符串参数：也必须解析');
{
  const { session } = fresh('ptc-str');
  ptcCall(session, { turn: 1, step: 1 }, 'root-2', JSON.stringify({ ops: [{ positions: 'unit 2', new_text: '⟨STR⟩' }] }));
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 1 && reps.length === 1 && reps[0].data.message.content[0].text === '⟨STR⟩', '字符串 arguments 被解析', JSON.stringify(result));
}

console.log(NL + '③ 工具执行期 this 组还不完整：登记不报错，边界补齐后落地');
{
  const { ctx, session } = fresh('ptc-incomplete');
  const root = 'root-3';
  const sub = root + ':ptc:1';
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'am-3', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: root, name: 'run_code', arguments: '{}' }] },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('tool/ptc-dispatch-start', { rootCallId: root, parentCallId: root, subCallId: sub, name: 'plasticize', arguments: { ops: [{ positions: 'this', new_text: '⟨SELF⟩' }] } });
  let error;
  let receipt;
  try {
    receipt = await ctx.tools.get('plasticize').execute(
      { ops: [{ positions: 'this', new_text: '⟨SELF⟩' }] },
      { agent: { session }, callId: sub, name: 'plasticize', arguments: { ops: [{ positions: 'this', new_text: '⟨SELF⟩' }] } },
    );
  } catch (caught) { error = caught; }
  ok(error === undefined && receipt.text.includes('Registered'), '执行期不因 this 不完整而报错', String(error?.message ?? ''));
  const resultSeq = session.append('tool/result', {
    turn: 1, step: 1,
    message: { id: 'tr-3', role: 'tool', toolCallId: root, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: root } },
  }, { surfaceOp: 'append' }).seq;
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const rep = session.snapshotEvents().find((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 1 && rep !== undefined, '边界上落地');
  ok(rep.surfaceOp.endSeq === resultSeq, 'this 的后边界 = 新落地的 tool result', JSON.stringify(rep?.surfaceOp));
}

console.log(NL + '④ PTC 失败：永不落地，也不重试');
{
  const { session } = fresh('ptc-fail');
  ptcCall(session, { turn: 1, step: 1 }, 'root-4', { ops: [{ positions: 'this', new_text: '⟨NO⟩' }] }, { isError: true, resultText: 'Error: 故意失败' });
  const result = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const reps = session.snapshotEvents().filter((event) => event.surfaceOp?.op === 'replace' && event.data?.message?.source?.note === undefined);
  ok(result.applied === 0 && reps.length === 0, '失败调用不写投影', JSON.stringify(result));
  ok(pendingReport(session).length === 0, '失败声明已了结');
  const before = session.seq;
  const second = flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  ok(session.seq === before && second.applied === 0 && second.skipped === 0, '第二次边界不动作');
}

console.log(NL + '⑤ 重建后工作面一致');
{
  const { session } = fresh('ptc-replay');
  ptcCall(session, { turn: 1, step: 1 }, 'root-5', { ops: [{ positions: 'unit 2', new_text: '⟨R⟩' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const events = JSON.parse(JSON.stringify(session.snapshotEvents())).filter((event) => event.type !== 'session');
  const ctx2 = new Context();
  new SessionStore(ctx2);
  const mirror = ctx2.sessions.create('ptc-replay-mirror', { seed: events });
  ok(JSON.stringify([...mirror.surface.nodes]) === JSON.stringify([...session.surface.nodes]), '重放后 surface 逐条一致');
  ok(mirror.surface.replaceGeneration === session.surface.replaceGeneration, '重放后物理世代一致');
}

done();
