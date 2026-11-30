/**
 * PM · retrospect / 逻辑世代 / letter / 安全区测试。
 */
import { makeCounter, seeded, openStep, toolCall, textOf, fixture } from './testkit.mjs';
import { Context, SessionStore, SystemPrompt, ToolRuntime } from './host.mjs';
import { apply } from './index.js';
import { flush, appendSafetyRecord } from './engine.js';
import { replayCompactedSafety } from './safetyreplay.js';
import { retrospect } from './retrospect.js';
import { currentUnits } from './units.js';

const { ok, done } = makeCounter('retrospecttest');
const quiet = { warn() {}, info() {}, error() {} };
const NL = String.fromCharCode(10);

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
function parse(session, args) {
  try { return { data: JSON.parse(retrospect(session, args)) }; } catch (error) { return { error: String(error?.message ?? error) }; }
}

console.log(NL + '⑦ 四个真实夹具：currentUnits 与 retrospect.units 同源');
{
  for (const name of ['subagent-95230f54.jsonl', 'session-native-multicall.jsonl', 'session-ptc-minimal.jsonl', 'session-ptc-stabilized.jsonl']) {
    const ctx = new Context();
    new SessionStore(ctx);
    new SystemPrompt(ctx, {});
    new ToolRuntime(ctx);
    apply(ctx, {});
    const session = ctx.sessions.create('parity-' + name, { seed: fixture(name) });
    const units = currentUnits(session).length;
    const data = parse(session, { generation: 'self' }).data;
    ok(data.units === units, name + '：units = ' + String(units), JSON.stringify({ retrospect: data.units, currentUnits: units }));
  }
}

console.log(NL + '① self 的基本形状');
{
  const { session } = fresh('rt-self');
  const data = parse(session, { generation: 'self' }).data;
  ok(Number.isSafeInteger(data.logical) && Number.isSafeInteger(data.units), 'logical / units 是整数', JSON.stringify({ logical: data.logical, units: data.units }));
  ok(data.messages.length === data.units, 'messages 一行一单元，行数 = units', JSON.stringify({ rows: data.messages.length, units: data.units }));
  ok(data.messages[0].unit === 0 && data.messages[0].role === 'system', 'unit 0 = system');
  ok(data.messages.every((row, index) => row.unit === index), 'unit 从 0 连续递增');
  ok(data.messages.every((row) => row.n === undefined && row.seq === undefined && row.type === undefined), '不泄露内部 n/seq/type');
  ok(data.messages.some((row) => row.calls !== undefined), 'assistant 行带 calls');
}

console.log(NL + '② messages_position / head / tail');
{
  const { session } = fresh('rt-window');
  const full = parse(session, { generation: 'self' }).data;
  const one = parse(session, { generation: 'self', messagesPosition: 'unit 1' }).data;
  ok(one.messages.length === 1 && one.messages[0].unit === 1, '只返回命中的单元');
  ok(one.units === full.units, 'units 仍是总数');
  const none = parse(session, { generation: 'self', messagesPosition: 'none' }).data;
  ok(none.messages === undefined && none.units === full.units, 'none 不返回 messages，但 units 仍在');
  const clipped = parse(session, { generation: 'self', head: 10, tail: 5 }).data;
  const longest = clipped.messages.reduce((max, row) => row.text.length > max ? row.text : max, '');
  ok(longest.length <= 18 && longest.includes('……'), 'head/tail 按字符裁剪', String(longest.length));
  ok((parse(session, { generation: 'self', messagesPosition: 'this' }).error ?? '').includes('this'), 'messages_position 拒绝 this');
  ok((parse(session, { generation: 'self', messagesPosition: 'unit 999' }).error ?? '').includes('out of range'), 'messages_position 越界');
  ok((parse(session, { generation: 99 }).error ?? '').includes('future'), '未来世代报错');
}

console.log(NL + '③ 安全区只在当前世代标记');
{
  const { session } = fresh('rt-lock');
  const target = currentUnits(session)[1];
  appendSafetyRecord(session, { op: 'lock', seqs: [target.seq], comment: 'test' });
  const self = parse(session, { generation: 'self' }).data;
  ok(self.messages.some((row) => row.unit === target.n && row.locked === true), 'self 标出 locked');
  // 先写一次（选未锁定的 unit 2），让 generation 0 成为历史（否则 0 就是 self）。
  toolCall(session, { turn: 1, step: 1 }, 'lock-p', { ops: [{ positions: 'unit 2', new_text: 'X' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const history = parse(session, { generation: 0 }).data;
  ok(history.messages.every((row) => row.locked === undefined), '历史世代不返回 locked');
}

console.log(NL + '④ letter：单元号 / letters_position / 自动隐藏');
{
  const { session } = fresh('rt-letter');
  toolCall(session, { turn: 1, step: 1 }, 'l-1', { text: '给未来的便条' }, { name: 'letter' });
  const letterUnit = currentUnits(session).find((unit) => unit.calls.some((call) => call.name === 'letter'));
  const data = parse(session, { generation: 'self' }).data;
  ok(Array.isArray(data.letters) && data.letters.length === 1, 'self 返回 letter', JSON.stringify(data.letters));
  ok(data.letters[0].text === '给未来的便条', 'letter 文本正确');
  ok(data.letters[0].index === letterUnit.n, 'letter index 是单元号，不是消息行号', JSON.stringify({ got: data.letters[0].index, want: letterUnit.n }));
  const filtered = parse(session, { generation: 'self', lettersPosition: 'unit ' + letterUnit.n }).data;
  ok(filtered.letters?.length === 1, 'letters_position 命中单元保留');
  const wrong = parse(session, { generation: 'self', lettersPosition: 'unit 1' }).data;
  ok(wrong.letters === undefined, 'letters_position 指到别的单元时不返回 letter');
  const none = parse(session, { generation: 'self', lettersPosition: 'none' }).data;
  ok(none.letters === undefined, 'letters_position:none 不返回 letters');
  // 下一次成功 plasticize 自动隐藏 letter 单元；之后只能通过历史世代读。
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  toolCall(session, { turn: 1, step: 2 }, 'p-1', { ops: [{ positions: 'unit 1', new_text: 'X' }] });
  const result = flush(session, { openStep: { turn: 1, step: 2 } }, quiet);
  ok(result.auto >= 1, 'letter 单元被自动隐藏', JSON.stringify(result));
  ok(!currentUnits(session).some((unit) => unit.calls.some((call) => call.name === 'letter')), '当前世代看不到 letter 单元');
}

console.log(NL + '⑤ 历史世代 = 写入前模型看到的上下文');
{
  const { session } = fresh('rt-history');
  const before = parse(session, { generation: 'self' }).data;
  toolCall(session, { turn: 1, step: 1 }, 'p-h', { ops: [{ positions: 'unit 1', new_text: '⟨AFTER⟩' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const after = parse(session, { generation: 'self' }).data;
  ok(after.logical === before.logical + 1, 'self 逻辑世代 +1', JSON.stringify({ before: before.logical, after: after.logical }));
  const past = parse(session, { generation: 'self - 1' }).data;
  ok(past.logical === before.logical && past.units === before.units, 'self-1 回到写入前');
  ok(!past.messages.some((row) => row.text.includes('⟨AFTER⟩')), '历史世代不含新替代文本');
  ok(textOf(session).includes('⟨AFTER⟩'), '当前上下文含新替代文本');
}

console.log(NL + '⑥ 空 developer 洞让 units 减少');
{
  const { session } = fresh('rt-hole');
  const before = parse(session, { generation: 'self' }).data.units;
  toolCall(session, { turn: 1, step: 1 }, 'p-hole', { ops: [{ positions: 'unit 1 to 2' }] });
  flush(session, { openStep: { turn: 1, step: 1 } }, quiet);
  const after = parse(session, { generation: 'self' }).data.units;
  ok(after === before - 1, '隐藏两个单元、写入一个空洞 → units 少 1', JSON.stringify({ before, after }));
  ok(parse(session, { generation: 'self' }).data.messages.every((row, index) => row.unit === index), '洞之后 unit 仍连续');
}

console.log(NL + '⑧ 压缩后安全区重放仍能工作');
{
  const { session } = fresh('rt-replay');
  const nodes = [...session.surface.nodes];
  appendSafetyRecord(session, { op: 'lock', seqs: [nodes[1]], comment: 'test' });
  const cid = 'rt-compaction';
  session.append('compaction/start', { compactionId: cid, turn: 1 });
  session.append('compaction/summary', { compactionId: cid, summary: [{ type: 'text', text: 'S' }], shadowedRange: { start: nodes[1], end: nodes[2] }, shadowedSeqs: [nodes[1], nodes[2]], shadowedTokenCount: 1 });
  session.append('user/message', { content: [{ type: 'text', text: 'SUMMARY' }], source: { kind: 'compact-checkpoint', compactionId: cid } }, { surfaceOp: { op: 'replace', startSeq: nodes[1], endSeq: nodes[2] }, sourceEventSeqs: [nodes[1], nodes[2]] });
  session.append('compaction/end', { compactionId: cid, turn: 1 });
  const replayed = replayCompactedSafety(session, { turn: 1, step: 1 });
  ok(replayed === 1 && currentUnits(session).some((unit) => unit.text.includes('condensed summary appears earlier')), '压缩后安全区重放注入', String(replayed));
}

done();
