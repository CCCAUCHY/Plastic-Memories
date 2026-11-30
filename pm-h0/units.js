/**
 * PM · units —— 当前世代的单元序列。
 *
 * 单元 = 系统/用户/developer 单条消息，或「assistant 消息 + 紧随其后的
 * 全部 tool/result」。世代内序号从 0 起：0 是系统提示词，1 是第一条消息。
 *
 * @module dsh-plugin-plastic-memories-h0/units
 */

import { callIdOf, derivedMessage, messageText, resultCallIdOf, roleOfEvent, surfaceNodes } from './coords.js';

const AUTO_OTHER = new Set([
  'runtime-context', 'time-context', 'permission', 'workspace', 'sandbox',
  'approval', 'environment', 'dsh-runtime', 'session', 'goal', 'schedule',
]);

function sourceOf(event) {
  return event?.type === 'user/message' ? event.data?.source : event.data?.message?.source;
}

function isToolResult(event) {
  return event?.type === 'tool/result';
}

function resultInfo(event) {
  const message = event?.data?.message;
  return {
    seq: event.seq,
    text: messageText(message),
    isError: message?.isError === true,
    toolCallId: message?.toolCallId ?? message?.source?.callId,
  };
}

/** 分类：普通角色，或自动注入类型 agent/skill/other。 */
export function classifyMessage(message) {
  const source = message?.source;
  if (source?.kind === 'agent-instructions') return { type: 'agent', autoInjected: true, autoRefresh: true };
  if (source?.kind === 'skill-catalog') return { type: 'skill', autoInjected: true, autoRefresh: true };
  const calls = Array.isArray(message?.content) ? message.content.filter((block) => block?.type === 'tool-call') : [];
  if (calls.some((call) => call.name === 'skill')) return { type: 'skill', autoInjected: false, autoRefresh: false };
  if (AUTO_OTHER.has(source?.kind)) return { type: 'other', autoInjected: true, autoRefresh: source?.kind === 'runtime-context' };
  const role = typeof message?.role === 'string' ? message.role : 'unknown';
  return { type: role, autoInjected: false, autoRefresh: false };
}

export function unitKindOf(event, message) {
  const kind = classifyMessage(message);
  if (kind.type !== 'unknown') return kind;
  return { type: roleOfEvent(event) ?? String(event?.type ?? 'unknown'), autoInjected: false, autoRefresh: false };
}

function textOfUnit(raw) {
  return raw.map((item) => item.text).filter((text) => text.length > 0).join(String.fromCharCode(10));
}

/**
 * 当前世代单元。
 * @param {object} session - 目标会话。
 * @param {{locks?: Set<number>}} [options] - 安全区底层 seq 集合。
 * @returns {Array<object>} 单元数组。
 */
export function currentUnits(session, options = {}) {
  const nodes = surfaceNodes(session);
  const locks = options.locks instanceof Set ? options.locks : new Set();
  const units = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index];
    const event = session.eventAt(seq);
    if (event === undefined) continue;
    // DSH 对空 content 的 system/developer/assistant 都返回 null：它们不是模型
    // 可见消息，只是 surface 上的空洞。空洞不占 unit 编号，否则 retrospect
    // 与 plasticize 的 unit 会一起漂移。
    const message = derivedMessage(session, event);
    if (message === undefined) continue;
    if (event.type === 'assistant/message') {
      const unitEvents = [{ seq, event }];
      // 只吞并**属于这条 assistant 的** tool/result；孤儿结果或属于别的调用的
      // 结果必须单独成单元，和 messages.js 的分组规则保持一致。
      const pending = new Set(
        (Array.isArray(message.content) ? message.content : [])
          .filter((block) => block?.type === 'tool-call')
          .map((block) => callIdOf(block))
          .filter((id) => typeof id === 'string'),
      );
      let cursor = index + 1;
      while (cursor < nodes.length && pending.size > 0) {
        const next = session.eventAt(nodes[cursor]);
        if (!isToolResult(next)) break;
        const callId = resultCallIdOf(next.data?.message);
        if (typeof callId !== 'string' || !pending.has(callId)) break;
        pending.delete(callId);
        unitEvents.push({ seq: nodes[cursor], event: next });
        cursor += 1;
      }
      index = cursor - 1;
      units.push(makeUnit(session, unitEvents, locks));
      continue;
    }
    if (isToolResult(event)) {
      // 孤儿工具结果（理论上是非法节点）：单独成一个单元，不吞掉后续。
      units.push(makeUnit(session, [{ seq, event }], locks));
      continue;
    }
    units.push(makeUnit(session, [{ seq, event }], locks));
  }
  return units.map((unit, n) => ({ ...unit, n }));
}

function makeUnit(session, items, locks) {
  const first = items[0];
  const message = derivedMessage(session, first.event);
  const kind = unitKindOf(first.event, message);
  const raw = items.map(({ seq, event }) => {
    const itemMessage = derivedMessage(session, event);
    return { seq, event, message: itemMessage, text: messageText(itemMessage) };
  });
  const results = items.filter(({ event }) => isToolResult(event)).map(({ event }) => resultInfo(event));
  const calls = Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'tool-call').map((block) => ({ id: callIdOf(block), name: String(block.name ?? 'tool') }))
    : [];
  const seqs = items.map(({ seq }) => seq);
  return {
    seq: first.seq,
    seqs,
    start: seqs[0],
    end: seqs[seqs.length - 1],
    role: String(message?.role ?? roleOfEvent(first.event) ?? 'unknown'),
    type: kind.type,
    autoInjected: kind.autoInjected,
    autoRefresh: kind.autoRefresh === true,
    locked: seqs.some((seq) => locks.has(seq)),
    safety: seqs.some((seq) => locks.has(seq)),
    text: textOfUnit(raw),
    calls,
    results,
    resultText: results.map((result) => result.text).join(String.fromCharCode(10)),
    raw,
  };
}

/** 区间连接词：to / through / til / 短横线。 */
const UNIT_RANGE_SEP = '(?:to|through|til|-|–)';

/**
 * 单元选择器的**唯一权威语法**（非捕获，供外部拼接正则）。
 *
 *   - `unit 17` / `17`           单个单元
 *   - `unit 17 to 28`             闭区间（含两端）
 *
 * 允许尾随冒号（`unit 17:`），用于与后面的替代文本分隔；`this` 由上层解析。
 */
export const UNIT_SELECTOR_SOURCE = 'this|unit\\s*\\d+(?:\\s*' + UNIT_RANGE_SEP + '\\s*(?:unit\\s*)?\\d+)?|\\d+(?:\\s*' + UNIT_RANGE_SEP + '\\s*\\d+)?';

const SELECTOR_ONE = new RegExp('^(?:unit\\s*)?(\\d+)$', 'iu');
const SELECTOR_SPAN = new RegExp('^(?:unit\\s*)?(\\d+)\\s*' + UNIT_RANGE_SEP + '\\s*(?:unit\\s*)?(\\d+)$', 'iu');

/** 是否是 `this` 选择器（具体单元号由 unitops 解析）。 */
export function isThisSelector(raw) {
  return typeof raw === 'string' && /^this$/iu.test(raw.trim().replace(/[:：]$/, '').trim());
}

/**
 * 解析单元选择器为**端点**，不展开区间。
 *
 * 单独提供端点是必要的：模型可能写 `unit 0 to 100000000`，先展开再检查越界
 * 会直接分配一个巨大的数组。调用方应当先检查端点是否落在当前单元表内，
 * 再决定是否展开。
 *
 * @param {unknown} raw - 选择器。
 * @returns {{start: number, end: number}} 单元序号端点（含）。
 */
export function parseUnitSpan(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return { start: raw, end: raw };
  }
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/[:：]$/, '').trim();
    if (isThisSelector(text)) {
      throw new Error('"this" 需要由调用方解析成具体单元号，不能直接求值');
    }
    const span = SELECTOR_SPAN.exec(text);
    if (span !== null) {
      const start = Number(span[1]);
      const end = Number(span[2]);
      if (start > end) throw new Error('unit range start must not exceed its end: ' + text);
      return { start, end };
    }
    const one = SELECTOR_ONE.exec(text);
    if (one !== null) return { start: Number(one[1]), end: Number(one[1]) };
  }
  throw new Error('unit selector must look like "unit 17" or "unit 17 to 28" (got ' + JSON.stringify(raw) + ')');
}

/**
 * 解析单元选择器并展开成序号数组。
 *
 * @param {unknown} raw - 选择器。
 * @param {{max?: number}} [options] - 允许展开的最大单元数（防御超大区间）。
 * @returns {number[]} 单元序号（升序，含两端）。
 */
export function parseUnitRange(raw, options = {}) {
  const { start, end } = parseUnitSpan(raw);
  const max = Number.isSafeInteger(options.max) && options.max > 0 ? options.max : 100000;
  if (end - start + 1 > max) {
    throw new Error('unit range is too large: ' + String(start) + ' to ' + String(end) + ' exceeds ' + String(max) + ' units');
  }
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/** 把一组单值选择器展开成升序单元号（`this` 由调用方先转换）。 */
export function selectUnits(units, selectors) {
  const chosen = new Set();
  for (const selector of selectors) {
    const { start, end } = parseUnitSpan(selector);
    if (start < 0 || end >= units.length) {
      throw new Error('unit ' + (start < 0 ? start : end) + ' is out of range (current generation has ' + units.length + ' units)');
    }
    for (let n = start; n <= end; n += 1) chosen.add(n);
  }
  return [...chosen].sort((a, b) => a - b);
}
