/**
 * PM · retrospect —— 只读查询逻辑世代（历史或当前 self）的上下文。
 *
 * 历史世代回放到其 execute 调用及 tool result 为止；当前 self 直接返回
 * 当前 surface。返回结构化 JSON（PTC 友好），不提供预览模式。
 *
 * 被该世代隐藏掉的原文属于上一代，不在本工具的输出里。
 *
 * @module dsh-plugin-plastic-memories-h0/retrospect
 */

import { currentUnits } from './units.js';
import { logicalGenerations } from './engine.js';
import { logicalBoundaries } from './boundaries.js';
import { rowsAt, cutoffForCall, windowRows } from './messages.js';

/** 工具结果事件的文本（用于读取 execute 结果里的逻辑世代 marker）。 */
function eventText(event) {
  const message = event?.data?.message ?? event?.data;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks.map((block) => (block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text : '')).join(String.fromCharCode(10));
}

/**
 * 归一化 generation 参数：绝对逻辑世代号，或 "self - N" 偏移。
 * 当前世代 self 不可查询（它的上下文就是模型当前看到的内容）。
 */
function normalizeGeneration(value, self) {
  let target;
  let current = false;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    target = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (/^self$/iu.test(text)) {
      target = self;
      current = true;
    } else if (/^\d+$/.test(text)) {
      target = Number(text);
    } else {
      const match = /^self\s*-\s*(\d+)$/iu.exec(text);
      if (match === null) throw new Error('generation must be an absolute logical generation number (e.g. 3), "self", or "self - N" (e.g. "self - 1")');
      const offset = Number(match[1]);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('N in "self - N" must be a non-negative integer');
      target = self - offset;
      if (offset === 0) current = true;
    }
  } else {
    throw new Error('generation must be an integer, "self", or a "self - N" string');
  }
  if (!Number.isSafeInteger(target) || target < 0) throw new Error('generation is out of range: the target must be >= 0');
  if (target > self) throw new Error('generation is in the future: the current generation is ' + String(self));
  if (target === self) current = true;
  return { target, current };
}

/**
 * 查询**一个历史逻辑世代**的上下文（结构化 JSON）。
 *
 * 只接受历史世代（< self）；当前世代不上报（它就是当前上下文）。
 * PTC 程序可以按需多次调用，只取需要的那一代。
 * @param {object} session - 目标会话。
 * @param {{generation: (number|string)}} args - generation 为绝对世代号或 "self - N"。
 * @returns {string} JSON 文本。
 */
export function retrospect(session, args) {
  const value = args?.generation;
  if (value === undefined) throw new Error('retrospect requires generation (a logical generation number, "self", or "self - N")');
  return retrospectGeneration(session, value, {
    head: args?.head,
    tail: args?.tail,
    messagesPosition: args?.messagesPosition,
    lettersPosition: args?.lettersPosition,
    callId: args?.callId,
  });
}

/**
 * 按逻辑世代号返回该世代隐藏掉的全部原文（结构化 JSON）。
 *
 * PTC 模式下调用方可以在程序里直接 JSON.parse 并过滤，不需要工具端做文本搜索。
 * @param {object} session - 目标会话。
 * @param {number} generation - 逻辑世代号（0 起，与 self - k 标签里的「逻辑」一致）。
 * @returns {string} JSON 文本。
 */
export function retrospectGeneration(session, generation, options = {}) {
  const head = Number.isSafeInteger(options.head) && options.head > 0 ? options.head : 0;
  const tail = Number.isSafeInteger(options.tail) && options.tail > 0 ? options.tail : 0;
  const messagesPosition = options.messagesPosition;
  const lettersPosition = options.lettersPosition;
  const callId = options.callId;
  const events = session.snapshotEvents();
  const info = logicalGenerations(session);
  const self = info.total;
  const normalized = normalizeGeneration(generation, self);
  const target = normalized.target;
  const isCurrent = normalized.current;
  const logical = isCurrent ? self : target;

  // 统一：self 与历史只差一个切点，折叠与取行都是同一套。
  //   self      切点 = 承载本次调用的 assistant 消息
  //   历史世代  切点 = 冻结该世代的事件（execute 声明 / 压缩 checkpoint）
  let cut;
  if (isCurrent) {
    cut = cutoffForCall(session, callId);
  } else {
    const execute = info.executes.find((entry) => entry.logical === target);
    const boundary = logicalBoundaries(events).boundaries.find((entry) => entry.logical === target);
    cut = execute?.seq ?? boundary?.seq;
    if (!Number.isSafeInteger(cut)) {
      throw new Error('no context found for logical generation ' + String(target) + ' (no write recorded for that generation)');
    }
  }
  const { window } = rowsAt(session, cut, { locks: isCurrent });

  // messages_position：
  //   undefined → 全量；'none' → 不要 messages；选择器 → 只留命中的单元。
  const messagesOff = messagesPosition === 'none';
  const scoped = messagesOff || messagesPosition === undefined
    ? window.rows
    : windowRows(window.rows, messagesPosition).rows;
  // letters_position 是**独立**的窗口，不能复用 messages_position 的结果：
  // 两者可以分别指定，例如 messages_position:none + letters_position:unit 5。
  const lettersScoped = lettersPosition === undefined || lettersPosition === 'none'
    ? window.rows
    : windowRows(window.rows, lettersPosition).rows;

  let letters = lettersOfGeneration(session, events, isCurrent ? logical : target, info, [], logical);
  if (lettersPosition === 'none') letters = [];
  else if (lettersPosition !== undefined) {
    // letter.index 是单元号（不是消息行下标）。
    const keep = new Set(lettersScoped.map((row) => row.unit));
    letters = letters.filter((letter) => keep.has(letter.index));
  }

  // units = 这一代的总单元数（不是编号列表）。
  const out = { logical, units: window.rows.length };
  if (!messagesOff) {
    out.messages = scoped.map((row) => {
      const shaped = {
        unit: row.unit,
        // tool 结果与它的 assistant 同属一个单元，按 assistant 标注即可。
        role: row.role === 'tool' ? 'assistant' : row.role,
        text: head + tail > 0 ? clipText(row.text, head, tail) : row.text,
      };
      if (row.calls !== undefined) shaped.calls = row.calls;
      if (row.locked === true) shaped.locked = true;
      return shaped;
    });
  }
  if (letters.length > 0) out.letters = letters;
  return JSON.stringify(out);
}

/** 文本裁剪：保留头 head 与尾 tail，中间用 …… 省略。 */
function clipText(text, head, tail) {
  const value = String(text ?? '');
  if (value.length <= head + tail) return value;
  return value.slice(0, head) + '……' + (tail > 0 ? value.slice(-tail) : '');
}

/** 取某个逻辑世代生命周期内输入的全部 letter（按调用顺序，附单元号）。 */
function lettersOfGeneration(session, events, target, info, cutoffs, currentLogical = Number.POSITIVE_INFINITY) {
  const executes = Array.isArray(info.executes) ? info.executes.slice().sort((left, right) => left.seq - right.seq) : [];
  const generationAt = (seq) => {
    // 逻辑世代 N 的上下文截止于 N 的 execute 声明；
    // 两个 execute 声明之间写入的 letter 属于后一个 generation（N 的推理生命周期）。
    if (executes.length > 0) {
      const next = executes.find((entry) => entry.seq > seq);
      return next === undefined ? currentLogical : next.logical;
    }
    let logical = 0;
    for (const cutoff of cutoffs) {
      if (cutoff.seq < seq) logical = cutoff.logical; else break;
    }
    return logical;
  };
  // 先收集所有 letter 调用。native 的真实日志可能同时有 assistant 的 tool-call
  // 块和 tool/call 记账事件；按 callId 去重，不能把同一张便条算两次。
  const calls = new Map();
  for (const event of events) {
    if (event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)) {
      for (const block of event.data.message.content) {
        if (block?.type !== 'tool-call' || block.name !== 'letter') continue;
        const id = block.id ?? block.callId;
        const key = typeof id === 'string' ? id : 'assistant:' + String(event.seq);
        if (!calls.has(key)) calls.set(key, { seq: event.seq, callId: id, raw: block.arguments, time: event.time });
      }
    } else if (event.type === 'tool/call' && event.data?.name === 'letter') {
      const id = event.data.callId;
      if (typeof id === 'string' && !calls.has(id)) calls.set(id, { seq: event.seq, callId: id, raw: event.data.arguments, time: event.time });
    } else if (event.type === 'tool/ptc-dispatch-start' && event.data?.name === 'letter') {
      const id = event.data.subCallId;
      if (typeof id === 'string' && !calls.has(id)) calls.set(id, { seq: event.seq, callId: id, raw: event.data.arguments, time: event.time });
    }
  }
  const out = [];
  for (const call of calls.values()) {
    if (generationAt(call.seq) !== target) continue;
    let parsed = call.raw;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { continue; }
    }
    const text = parsed?.text;
    if (typeof text !== 'string' || text.trim().length === 0) continue;
    out.push({
      index: letterUnitIndex(session, events, call.seq, call.callId),
      text,
      time: Number.isSafeInteger(call.time) ? call.time : null,
    });
  }
  return out;
}

/** 一个 letter 调用落在哪个单元号（用当时的日志前缀重建一次单元表）。 */
function letterUnitIndex(session, events, cutoff, callId) {
  try {
    const prefix = events.filter((event) => event.seq <= cutoff);
    const shadowId = String(session.id) + '-pm-letter-' + String(cutoff);
    const shadow = session.constructor.create(
      shadowId,
      prefix,
      { ...(session.header ?? {}), id: shadowId },
      0,
      session.surfaceManager?.projections,
    );
    const ownerCut = typeof callId === 'string' ? callId.indexOf(':ptc:') : -1;
    const owner = ownerCut === -1 ? callId : callId.slice(0, ownerCut);
    const units = currentUnits(shadow);
    const unit = units.find((entry) => entry.calls.some((call) => call.id === owner));
    return unit === undefined ? Math.max(0, units.length - 1) : unit.n;
  } catch {
    // 诊断信息不能因为一个重建失败就让整个 retrospect 报错。
    return 0;
  }
}
