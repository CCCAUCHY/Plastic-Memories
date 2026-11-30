/**
 * PM · 用 DSH 自己的消息投影读取任意日志前缀。
 *
 * 和捕获器同一管线：session 日志前缀 → DSH surface/投影 → deriveMessages()。
 * 不经过 replaySurface / unitOfSeq / UI cell 排序。
 *
 * @module dsh-plugin-plastic-memories-h0/messages
 */

import { logicalGenerations, lockedSeqs } from './engine.js';
import { classifyMessage, selectUnits } from './units.js';
import { callIdOf, derivedMessage, resultCallIdOf } from './coords.js';

/**
 * 任意切点的单元行：retrospect 的 self 与历史都只调这一个函数，只有 cut 不同。
 * @param {object} session
 * @param {number|undefined} cut - 折叠 seq < cut 的日志前缀；undefined 表示全量。
 * @param {{locks?: boolean, selectors?: (string|number)}} [options]
 * @returns {{window: object, entries: Array<object>}}
 */
export function rowsAt(session, cut, options = {}) {
  const entries = messagesWithSeqs(session, cut);
  const rows = compactMessages(session, entries, options.locks === false ? { locks: false } : {});
  return { window: windowRows(rows, options.selectors), entries };
}

/**
 * 承载某次工具调用的 assistant 消息 seq（不含）。
 *
 * 与「最后一条 assistant」不同：这里锚定**这一次调用**，
 * 提交边界写下的替代节点 seq 会更大，用「最后一条 assistant」会连带裁掉它们。
 *
 * @param {object} session - 目标会话。
 * @param {string} [callId] - 本次调用的 id。
 * @returns {number|undefined} 该 assistant 消息的 seq。
 */
export function cutoffForCall(session, callId) {
  if (typeof callId !== 'string') return undefined;
  // PTC 下 callId 是 subCallId（call_x:ptc:1），承载消息里的 tool-call 记的是 rootCallId。
  const cut = callId.indexOf(':ptc:');
  const owner = cut === -1 ? callId : callId.slice(0, cut);
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'assistant/message') continue;
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    if (content.some((block) => block?.type === 'tool-call' && (callIdOf(block) === callId || callIdOf(block) === owner))) return event.seq;
  }
  return undefined;
}

export function messagesWithSeqs(session, before) {
  let view = session;
  if (Number.isSafeInteger(before)) {
    const events = session.snapshotEvents().filter((event) => Number.isSafeInteger(event.seq) && event.seq < before);
    if (events.length === 0) return [];
    view = session.constructor.create(session.id, events, session.header, 0, session.surfaceManager?.projections);
  }
  const out = [];
  for (const seq of view.surface.nodes) {
    const message = derivedMessage(view, view.eventAt(seq));
    if (message !== undefined && message !== null) out.push({ seq, message });
  }
  return out;
}

function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  // reasoning 的文本也是 assistant 消息内容的一部分；不能只看 type==='text'，
  // 否则只有思考 + tool-call 的 assistant 单元会显示为空。
  return content
    .filter((block) => typeof block?.text === 'string' && block.text.length > 0)
    .map((block) => block.text)
    .join(String.fromCharCode(10));
}

function callsOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
    .map((block) => ({ id: callIdOf(block), name: block.name }));
}

/**
 * 把消息条目合并成“一个单元一行”的模型可过滤视图。
 *
 * 单元 = 一条 assistant 消息 + 紧随其后的全部 tool 消息；其余消息各自成单元。
 * tool 的文本并入 assistant 行，role 仍标成 assistant —— 模型不需要知道
 * “工具结果单独一行”，它看到的是一个完整的步骤。
 *
 * @param {object} session - 目标会话。
 * @param {Array<{seq:number,message:object}>} entries - 按工作面顺序的消息条目。
 * @param {{locks?: boolean}} [options] - locks=false 时不标注安全区。
 * @returns {Array<object>} [{n,unit,role,type,text,calls?,locked?,seqs}]
 */
export function compactMessages(session, entries, options = {}) {
  const rows = [];
  let current;
  let openCallIds = new Set();
  for (const entry of entries) {
    const message = entry.message;
    const calls = callsOf(message);
    const role = String(message?.role ?? 'unknown');
    const isTool = role === 'tool';
    const callId = resultCallIdOf(message);
    // 只有 callId 明确属于当前 assistant 的未闭合调用，才算同一单元。
    // 不能因为 currentCallIds 恰好为空就把一个孤儿工具结果并进文本 assistant。
    const continuation = isTool && current !== undefined && callId !== undefined && openCallIds.has(callId);
    if (!continuation) {
      current = {
        n: rows.length,
        unit: rows.length,
        role,
        type: classifyMessage(message).type,
        text: '',
        seqs: [],
      };
      rows.push(current);
      openCallIds = new Set(calls.map((call) => call.id).filter((id) => typeof id === 'string'));
    } else {
      openCallIds.delete(callId);
    }
    const text = textOf(message);
    if (text.length > 0) current.text = current.text.length === 0 ? text : current.text + String.fromCharCode(10) + text;
    current.seqs.push(entry.seq);
    if (calls.length > 0) {
      if (!Array.isArray(current.calls)) current.calls = [];
      for (const call of calls) current.calls.push(call.name);
    }
    if (typeof message?.id === 'string' && current.id === undefined) current.id = message.id;
    if (isTool) current.role = 'assistant';
  }
  if (options.locks !== false) {
    const locks = lockedSeqs(session);
    for (const row of rows) if (row.seqs.some((seq) => locks.has(seq))) row.locked = true;
  }
  return rows;
}

/**
 * 按单元选择器裁窗口：行保持原编号，只丢掉未选中的。
 * @param {Array<object>} rows - compactMessages 的结果（一行一单元）。
 * @param {string|number|undefined} selector - 单值选择器；undefined 表示不裁。
 * @returns {{rows: Array<object>, total: number, selected: number[]|undefined}}
 */
export function windowRows(rows, selector) {
  if (selector === undefined || selector === null) return { rows, total: rows.length, selected: undefined };
  const unitCount = rows.length === 0 ? 0 : rows[rows.length - 1].unit + 1;
  const span = Array.from({ length: unitCount }, (_, index) => ({ n: index }));
  const selected = selectUnits(span, [selector]);
  const picked = new Set(selected);
  return { rows: rows.filter((row) => picked.has(row.unit)), total: rows.length, selected };
}

