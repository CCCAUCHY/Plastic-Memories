/**
 * PM · 提交边界上的投影写入。
 *
 * ## 唯一职责
 *
 * 扫日志里**待办的 plasticize 声明**，在提交边界上把它们写成 surfaceOp。
 *
 * ## 为什么是边界，不是工具执行期
 *
 * this（本步整组）的语义是「到这一步彻底结束为止」—— 包含承载调用的 assistant 消息
 * **以及它的全部工具结果**。工具在自己的 execute 里运行时，它自己的 tool/result 还没落地，
 * 「本步整组」的后边界此刻不存在。当场写会把调用消息替换掉，随后落地的结果变成孤儿，
 * 读侧以 does not match an open turn and step 拒绝整份日志（已实测）。
 *
 * 不含 this 的范围只是「后边界已知」的特例 —— 走同一条路，不另开分支。
 *
 * ## 自动隐藏（用户要求）
 *
 * plasticize **成功落地时**，为新世代顺手隐藏两类噪音：
 *
 *   1. 报错的 PM 工具步骤组（失败调用只会污染下一个世代）
 *   2. 成功的 letter / retrospect 步骤组（内容已经送达，留着只是噪音）
 *
 * 两条都按整个步骤单元处理；当前步骤的 assistant 单元、安全区、显式 op 覆盖的
 * 节点永远不会被自动隐藏。
 *
 * @module dsh-plugin-plastic-memories-h0/engine
 */

import { findOverlap, subtractSeqs } from './overlap.js';
import { createHash } from 'node:crypto';
import { pmSettledCallIds, pmSource } from './markers.js';
import { resolveUnitOps } from './unitops.js';
import { currentUnits } from './units.js';
import { logicalBoundaries } from './boundaries.js';
import {
  applySurfaceEvent,
  callIdOf,
  parseCallArgs,
  resultCallIdOf,
  splitCallId,
  stepGroup,
  surfaceNodes,
} from './coords.js';

/** 会产生新世代的工具名。目前只有一个。 */
export const PM_TOOL = 'plasticize';

/** 所有 PM 工具名（自动隐藏会清理它们的报错单元）。 */
const PM_TOOL_NAMES = new Set(['plasticize', 'retrospect', 'letter']);

/** 被认为是「PM 自己」的工具名集合（自动隐藏只动这些调用组成的步骤组）。 */

// 插件私有记录：DSH 允许 ignorable plugin record（plugin:<name>/<kind>），
// 它是给插件存私有数据的官方扩展点；不进入 surface/上下文。
let injectedPluginRecordAppender;

/** 测试/宿主注入 appendPluginRecord（避免裸包名解析问题）。 */
export function installPrivateRecordAppender(append) {
  injectedPluginRecordAppender = append;
}

/**
 * 是否已经装过私有记录写入器。
 *
 * 测试会先把**与 SessionStore 同源**的 appendPluginRecord 装进来；
 * index.js 在运行时才解析宿主实现，此时不能覆盖已有的注入，
 * 否则两份 dsh-session 实例会撞出 "Receiver must be an instance of class Session"。
 *
 * @returns {boolean}
 */
export function hasPrivateRecordAppender() {
  return typeof injectedPluginRecordAppender === 'function';
}
// ─────────────────────────────────────────────────────────────────────────────
// 每会话派生缓存（不是事实源；重启后由日志重扫重建）
// ─────────────────────────────────────────────────────────────────────────────

/** @type {WeakMap<object, object>} */
const STATES = new WeakMap();

/**
 * 取（必要时建）一个会话的派生缓存。
 * @param {object} session - 目标会话。
 * @returns {object} 缓存。
 */
function stateOf(session) {
  let state = STATES.get(session);
  if (state === undefined) {
    state = {
      scannedThrough: 0,
      declarations: [],
      /** 已落地的投影 callId（幂等键）；随日志增量重建，不另存状态。 */
      appliedCallIds: new Set(),
      /** 工具执行**报错**的 callId —— 这类声明永远不落地（失败不该产生投影）。 */
      failedCallIds: new Set(),
      /** 提交边界上被拒绝的 callId —— 已经给过模型提示，不能每个边界重试。 */
      rejectedCallIds: new Set(),
      warned: new Set(),
      shapeIssues: new Set(),
    };
    STATES.set(session, state);
  }
  return state;
}

/** 报告一次形态异常（绝不静默）。 */
function warnShapeOnce(state, issue, logger) {
  const key = 'shape:' + issue;
  if (state.warned.has(key)) return;
  state.warned.add(key);
  logger?.warn?.('[pm-h0] 消息形态异常（投影可能静默失效）：' + issue);
}

/**
 * 增量扫描日志，收集 plasticize 声明（native 与 PTC 两种呈现都认）。
 *
 * - native：assistant/message 里的 tool-call 块
 * - PTC  ：tool/ptc-dispatch-start 事件（模型通过 run_code 调用，日志里没有 tool-call 块）
 *
 * @param {object} session - 目标会话。
 * @param {object} state - 派生缓存。
 */
function scanNew(session, state) {
  const from = state.scannedThrough;
  const now = session.seq;
  if (from >= now) return;
  for (const event of session.snapshotEvents(from)) {
    // 投影痕迹（幂等键）：PM 自己写下的节点都带 source.kind = 'pm-surface'。
    // user/message 的 source 在 data.source；developer/message 与 tool/result 在 data.message.source。
    const source = event.type === 'user/message' ? event.data?.source : event.data?.message?.source;
    // 一条投影可能了结多条声明（旧日志里的 consumed 兼容字段）：
    // 标记里的 consumed 也要记为已落地，否则声明会在下个边界被重复执行。
    for (const settled of pmSettledCallIds(source)) state.appliedCallIds.add(settled);

    // 已拒绝的声明：提交边界已经写过 reject + 可见提示，不能再当待办重试，
    // 否则一次表面变化会让同一个操作在每个边界反复被拒绝、反复提示。
    if (event.type === 'plugin:plastic-memories/reject' && typeof event.data?.callId === 'string') {
      state.rejectedCallIds.add(event.data.callId);
    }

    // 工具执行失败的痕迹：native 看 tool/result.isError，PTC 看内层 tool/ptc-dispatch.isError。
    // **失败的调用永远不落地** —— 模型已经收到错误，投影不该悄悄生效（实测踩过：
    // 工具回错误、下一次边界却把投影写进去了，模型会以为失败并重试，结果重复投影）。
    if (event.type === 'tool/result' && event.data?.message?.isError === true) {
      const callId = resultCallIdOf(event.data.message);
      if (typeof callId === 'string') state.failedCallIds.add(callId);
    } else if (event.type === 'tool/ptc-dispatch' && event.data?.isError === true) {
      const callId = event.data?.subCallId;
      if (typeof callId === 'string') state.failedCallIds.add(callId);
    }

    if (event.type === 'assistant/message') {
      const content = event.data.message.content;
      if (!Array.isArray(content)) continue;
      for (const call of content) {
        if (call === null || typeof call !== 'object' || call.type !== 'tool-call') continue;
        if (call.name !== PM_TOOL) continue;
        const callId = callIdOf(call);
        if (callId === undefined) {
          state.shapeIssues.add('tool-call 块既没有 callId 也没有 id（keys: ' + Object.keys(call).join(',') + '）');
          continue;
        }
        state.declarations.push({
          callId,
          ownerCallId: callId,
          args: parseCallArgs(call.arguments),
          via: 'native',
          seq: event.seq,
        });
      }
    } else if (event.type === 'tool/ptc-dispatch-start') {
      if (event.data?.name !== PM_TOOL) continue;
      const callId = event.data?.subCallId;
      if (typeof callId !== 'string' || callId.length === 0) {
        state.shapeIssues.add('tool/ptc-dispatch-start 没有 subCallId');
        continue;
      }
      state.declarations.push({
        callId,
        ownerCallId: typeof event.data?.rootCallId === 'string' ? event.data.rootCallId : callId,
        // PTC 的 arguments 在真实日志里通常是对象，但离线工具/不同宿主也可能给
        // JSON 字符串；统一走 parseCallArgs，避免“声明存在但 ops 静默为空”。
        args: parseCallArgs(event.data?.arguments),
        via: 'ptc',
        seq: event.seq,
      });
    }
  }
  state.scannedThrough = now;
}

/**
 * 同一个 run_code program（PTC）或同一条 assistant 消息（native）只允许一条 plasticize：
 * set 和 execute 都算。多条会迫使模型心算两次变换之间的有状态关系，违反可交换原则。
 * @param {object} session - 目标会话。
 * @param {string} currentCallId - 当前 plasticize 的 callId。
 */
export function assertSinglePendingPlasticize(session, currentCallId) {
  const state = stateOf(session);
  scanNew(session, state);
  const current = state.declarations.find((declaration) => declaration.callId === currentCallId);
  if (current === undefined) return;
  const keyOf = (declaration) => declaration.via === 'ptc' ? 'ptc:' + declaration.ownerCallId : 'seq:' + declaration.seq;
  const currentKey = keyOf(current);
  const pending = state.declarations.filter((declaration) =>
    declaration.callId !== currentCallId &&
    !state.appliedCallIds.has(declaration.callId) &&
    !state.failedCallIds.has(declaration.callId) &&
    !state.rejectedCallIds.has(declaration.callId) &&
    keyOf(declaration) === currentKey);
  if (pending.length > 0) {
    throw new Error('only one plasticize call is allowed per run_code program (or per assistant message)');
  }
}

/**
 * 判断一条声明是否已经**了结**（已落地，或执行报错）。
 *
 * 报错的也算「了结」：它不产生投影，也不该在后续每个边界上重试。
 * @param {object} state - 派生缓存。
 * @param {object} declaration - 一条声明。
 * @returns {boolean} 是否已了结。
 */
function isDone(state, declaration) {
  return state.appliedCallIds.has(declaration.callId)
    || state.failedCallIds.has(declaration.callId)
    || state.rejectedCallIds.has(declaration.callId);
}

// ─────────────────────────────────────────────────────────────────────────────
// 自动隐藏：命中含 set/报错 PM 调用的整个步骤组（包括混入的其他工具）
// ─────────────────────────────────────────────────────────────────────────────



/**
 * 收集本轮应当自动隐藏的步骤组。
 *
 * 规则：只在 plasticize 成功落地时一起清理，且只清理排在本次执行之前的：
 *   - 报错的 PM 步骤组（plasticize / retrospect / letter 的失败调用）
 *   - 成功的 letter / retrospect 步骤组（它们的内容已经送达模型，留在上下文里只是噪音）
 *
 * 更晚的失败/letter/retrospect 要等下一次成功执行；当前步骤的 assistant 单元
 * 永不隐藏（tool result 还没被模型消费）。全部节点必须仍在工作面上、不与显式
 * op 重叠、不碰安全区。
 *
 * @param {object} session - 目标会话。
 * @param {number} settledBefore - 本次成功执行的最晚 seq。
 * @param {Set<number>} locks - 安全区 seq。
 * @returns {Array<{shadowed: number[], reason: string, callId: string}>} 目标。
 */
function autoHideTargets(session, settledBefore, locks) {
  const nodes = surfaceNodes(session);
  const visible = new Set(nodes);
  const out = [];
  const seen = new Set();
  // 只保护“仍在工作面上的最新 assistant 单元”；已被替换的消息不需要保护。
  let latestAssistantSeq = -1;
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event?.type === 'assistant/message' && seq > latestAssistantSeq) latestAssistantSeq = seq;
  }
  const canHide = (seqs) => !seqs.includes(latestAssistantSeq);
  const pushGroup = (owner, reason, callId) => {
    const group = stepGroup(session, owner);
    if (group === undefined || group.complete !== true) return;
    const seqs = nodes.slice(group.startIndex, group.endIndex + 1);
    if (seqs.length === 0) return;
    if (!canHide(seqs)) return;
    if (!seqs.every((seq) => visible.has(seq))) return;
    if (locks !== undefined && locks.size > 0 && seqs.some((seq) => locks.has(seq))) return;
    const key = seqs.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ shadowed: seqs, reason, callId });
  };

  const callNames = new Map();
  const roots = new Map();
  const failures = [];
  const successes = [];
  for (const event of session.snapshotEvents()) {
    if (event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)) {
      for (const block of event.data.message.content) {
        if (block?.type !== 'tool-call') continue;
        const id = callIdOf(block);
        if (id !== undefined) callNames.set(id, String(block.name));
      }
    } else if (event.type === 'tool/call') {
      if (typeof event.data?.callId === 'string' && typeof event.data?.name === 'string') callNames.set(event.data.callId, event.data.name);
    } else if (event.type === 'tool/ptc-dispatch-start') {
      if (typeof event.data?.subCallId === 'string') {
        if (typeof event.data?.name === 'string') callNames.set(event.data.subCallId, event.data.name);
        if (typeof event.data?.rootCallId === 'string') roots.set(event.data.subCallId, event.data.rootCallId);
      }
    } else if (event.type === 'tool/result') {
      const callId = resultCallIdOf(event.data?.message ?? {});
      if (typeof callId !== 'string') continue;
      if (event.data?.message?.isError === true) failures.push({ callId, seq: event.seq });
      else if (callNames.get(callId) === 'letter' || callNames.get(callId) === 'retrospect') {
        successes.push({ callId, seq: event.seq, name: callNames.get(callId) });
      }
    } else if (event.type === 'tool/ptc-dispatch') {
      const callId = event.data?.subCallId;
      if (typeof callId !== 'string') continue;
      if (typeof event.data?.name === 'string') callNames.set(callId, event.data.name);
      if (event.data?.isError === true) failures.push({ callId, seq: event.seq });
      else if (callNames.get(callId) === 'letter' || callNames.get(callId) === 'retrospect') {
        successes.push({ callId, seq: event.seq, name: callNames.get(callId) });
      }
    }
  }
  for (const failure of failures) {
    const name = callNames.get(failure.callId);
    if (!PM_TOOL_NAMES.has(name)) continue;
    if (failure.seq > settledBefore) continue;
    const owner = roots.get(failure.callId) ?? splitCallId(failure.callId).ownerCallId;
    pushGroup(owner, 'error', failure.callId);
  }
  for (const success of successes) {
    if (success.seq > settledBefore) continue;
    const owner = roots.get(success.callId) ?? splitCallId(success.callId).ownerCallId;
    pushGroup(owner, success.name, success.callId);
  }
  return out;
}

/**
 * 把一批声明写成 surfaceOp。
 *
 * **所有区间必须针对同一个冻结的工作面解析，然后才写入。**
 *
 * 为什么：模型发出多条声明时，看到的是**同一个**工作面状态（set 不写工作面），
 * 所以它们的偏移量都针对那一刻。若边解析边写，第二条就会按**已收缩**的工作面理解，
 * 偏移错位（实测：-13..-10 从 #1..#4 漂到 #3..#6，最后落到 #0 system 被拒）。
 *
 * @param {object} session - 目标会话。
 * @param {Array<object>} declarations - 本批声明（日志顺序）。
 * @param {object|undefined} open - 当前打开的 step。
 * @param {object} state - 派生缓存。
 * @param {{autoHide?: boolean}} [options] - 开关。
 * @returns {{explicit: number, auto: number, applied: number, failed: Array<object>}} 结果。
 */
/**
 * 安全区回放（纯函数，只读会话日志）。
 * 私有事件按出现顺序叠加：lock 加、unlock 减；最新记录携带**准确消息 seq**。
 * 返回 { locks, stale }：stale = 已不在当前物理世代工作面上的锁（提示用）。
 * @param {object} session - 目标会话。
 * @returns {{locks:Set<number>, stale:number[]}}
 */
export function safetyZoneState(session) {
  const events = session.snapshotEvents();
  const locks = new Set();
  const surface = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (typeof event.type === 'string' && event.type.startsWith('plugin:plastic-memories/locks')) {
      const data = event.data ?? {};
      const legacy = Array.isArray(data.add) ? data.add : !data.op && Array.isArray(data.locks) ? data.locks : undefined;
      let seqs = [];
      let op = 'lock';
      if (legacy !== undefined) {
        seqs = legacy;
      } else {
        op = data.op === 'unlock' ? 'unlock' : 'lock';
        if (Array.isArray(data.seqs)) seqs = data.seqs;
        else if (data.mode === 'all') seqs = [...surface];
        else if (data.mode === 'this') {
          const body = typeof data.body === 'string' ? data.body : undefined;
          for (let next = index + 1; next < events.length; next += 1) {
            const candidate = events[next];
            if (candidate.type !== 'user/message' || candidate.data?.source?.kind !== 'user') continue;
            if (body !== undefined) {
              const raw = (candidate.data?.content ?? []).map((block) => (typeof block?.text === 'string' ? block.text : '')).join('');
              if (raw !== body) continue;
            }
            if (Number.isSafeInteger(candidate.seq)) seqs = [candidate.seq];
            break;
          }
        }
      }
      for (const seq of seqs) {
        if (!Number.isSafeInteger(seq)) continue;
        if (op === 'unlock') locks.delete(seq); else locks.add(seq);
      }
      continue;
    }
    applySurfaceEvent(surface, event);
  }
  const visible = new Set(session.surface.nodes);
  const stale = [...locks].filter((seq) => !visible.has(seq)).sort((left, right) => left - right);
  return { locks, stale };
}

/** 当前安全区（只读快照）。 */
export function lockedSeqs(session) {
  return safetyZoneState(session).locks;
}

/**
 * 用**区间**描述当前安全区（中文用户侧）。
 * @param {object} session - 目标会话。
 * @param {Set<number>} [locks] - 锁定 seq。
 * @returns {string} 区间描述。
 */
export function safetyZoneIntervals(session, locks) {
  return safetyZoneIntervalsImpl(session, locks, false);
}

/**
 * 英文区间描述（模型侧错误）。
 * @param {object} session - 目标会话。
 * @param {Set<number>} [locks] - 锁定 seq。
 * @returns {string} English interval description.
 */
export function safetyZoneIntervalsEn(session, locks) {
  return safetyZoneIntervalsImpl(session, locks, true);
}

function safetyZoneIntervalsImpl(session, locks, en) {
  const set = locks ?? lockedSeqs(session);
  if (set.size === 0) return '';
  const units = currentUnits(session, { locks: set });
  const ranges = [];
  let current;
  for (const unit of units) {
    const hit = unit.seqs.some((seq) => set.has(seq));
    if (!hit) {
      if (current !== undefined) { ranges.push(current); current = undefined; }
      continue;
    }
    const complete = unit.seqs.every((seq) => set.has(seq));
    if (current !== undefined && current.end + 1 === unit.n) {
      current.end = unit.n;
      current.complete = current.complete && complete;
    } else {
      if (current !== undefined) ranges.push(current);
      current = { start: unit.n, end: unit.n, complete };
    }
  }
  if (current !== undefined) ranges.push(current);
  const parts = ranges.map((range) => {
    const label = range.start === range.end
      ? 'unit ' + String(range.start)
      : 'unit ' + String(range.start) + ' to ' + String(range.end);
    return range.complete ? label : label + (en ? ' (partial)' : '（部分）');
  });
  const visible = new Set(session.surface.nodes);
  const stale = [...set].filter((seq) => !visible.has(seq)).sort((left, right) => left - right);
  if (stale.length > 0) {
    parts.push((en ? 'stale lock(s) outside the current surface: ' : '不在当前工作面上的旧锁：') + stale.slice(0, 8).join(',') + (stale.length > 8 ? '…' : ''));
  }
  return parts.join(en ? '; ' : '；');
}

/** 安全区提示（易过时；报错时列表是准确的）。 */
function safetyZoneNote(session, locks) {
  const zones = safetyZoneIntervals(session, locks);
  if (zones.length === 0) return '';
  return ' 当前安全区（区间，易过时；后续操作可能改变它）：' + zones + '。';
}
/** 追加一条安全区私有事件（append-only；官方 plugin record）。 */

/** 一个有效的 turn/step。 */
function isStep(value) {
  return Number.isSafeInteger(value?.turn) && value.turn > 0 && Number.isSafeInteger(value?.step) && value.step > 0;
}

/**
 * 只在调用方明确给出**仍打开**的 step 时才写 surface 事件。
 *
 * turn-stopping 之前 agent-loop 已经 append 了 step/end；伪造“最后一个 step”
 * 会让 developer/message 落进已关闭的 step，重载时报
 * "does not match an open turn and step"。所以这里返回 undefined，由调用方
 * 延后到下一个 agent/request（step 仍打开）再写。
 */
function stepFor(open) {
  return isStep(open) ? { turn: open.turn, step: open.step } : undefined;
}

/** 拒绝原因分类：只有真正不该发生的形态错误才标 internal。 */
function classifyReject(reason) {
  if (/safety zone/u.test(reason)) return 'safety-zone';
  if (/overlap|out of range|system prompt|ops must|op #|unknown field|must be ONE selector/u.test(reason)) return 'rejected';
  return 'internal';
}

/**
 * 把「这次 execute 没生效」写进上下文，模型下一轮才看得见。
 * 工具在调用时只能回「已登记」；真正的写入发生在提交边界，所以失败必须在这里告知。
 */
function appendRejectNotice(session, open, callId, reason, kind = 'safety-zone') {
  const step = stepFor(open);
  if (step === undefined) return; // 没有打开的 step：只保留私有 reject，下一请求再提示
  session.append('developer/message', {
    turn: step.turn,
    step: step.step,
    message: {
      id: 'pm-reject-' + String(callId),
      role: 'developer',
      content: [{ type: 'text', text: (kind === 'internal' ? '[plasticize] INTERNAL ERROR, nothing was written: ' : '[plasticize] NOT applied: ') + reason + '. The surface is unchanged; re-issue the call if it is still needed.' }],
      source: { kind: 'pm-notice', v: 1, callId },
    },
  }, { surfaceOp: 'append' });
}

export function appendSafetyRecord(session, payload) {
  return appendPrivateRecord(session, 'plugin:plastic-memories/locks', payload);
}

function assertNotLocked(session, locks, shadowed) {
  if (locks === undefined || locks.size === 0) return;
  const hit = shadowed.filter((seq) => locks.has(seq));
  if (hit.length > 0) {
    const zones = safetyZoneIntervalsEn(session, new Set(hit));
    throw new Error('operation touches the safety zone: ' + (zones.length > 0 ? zones : hit.slice(0, 8).join(',')) + '; unlock with /plasticize unlock or choose another range');
  }
}
function resolveDeclarationOps(session, ops, here) {
  return resolveUnitOps(session, ops, here);
}


/**
 * 事件的可哈希形态：只取稳定字段（不含 time / 运行时附加物）。
 * 预计算与真正落盘都用它，两边结果必须一致。
 */
function digestible(event) {
  return {
    seq: event.seq,
    type: event.type,
    data: event.data ?? null,
    surfaceOp: event.surfaceOp ?? null,
    sourceEventSeqs: event.sourceEventSeqs ?? null,
  };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

/** 一批事件的 sha256。 */
function hashEventRange(events) {
  const canonical = events.map((event) => stableJson(digestible(event))).join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

function applyDeclarations(session, declarations, open, state, options = {}) {
  // 没有任何打开的 step：整批原样延后，连解析/拒绝都不做。
  // 这样即使某条声明的承载消息已被压缩掉，也不会在 turn-stopping 静默 reject。
  if (open === undefined) {
    return { explicit: 0, auto: 0, applied: 0, failed: [], deferred: declarations };
  }
  const nodes = surfaceNodes(session);
  const locks = lockedSeqs(session);

  // 1) 先把每条声明独立解析成“单元区间 + 工作面 seq”。
  //    一条声明失败不能拖死同批其它声明；失败的要单独记录并在边界上留下 reject。
  const planned = [];
  const failed = [];
  for (const declaration of declarations) {
    try {
      const ops = declaration.args?.ops;
      if (!Array.isArray(ops) || ops.length === 0) throw new Error('ops must be a non-empty array');
      const group = stepGroup(session, declaration.ownerCallId);
      if (group === undefined) throw new Error('could not locate the message carrying this declaration');
      if (!group.complete) throw new Error('this step still has pending tool results; wait for the next boundary');
      const here = { thisSeq: nodes[group.startIndex], thisEndSeq: nodes[group.endIndex] };
      const resolved = resolveUnitOps(session, ops, here);
      for (const span of resolved) assertNotLocked(session, locks, span.shadowed);
      planned.push({ declaration, resolved, group });
    } catch (error) {
      failed.push({ declaration, error });
    }
  }
  if (planned.length === 0) return { explicit: 0, auto: 0, applied: 0, failed, deferred: [] };

  // 2) 所有区间都针对**同一张未改变的工作面**解析。冲突只拒绝冲突的那条
  //    声明，不能把同批其它合法声明一起拖死（旧实现会整批 throw）。
  //    完全相同的两个区间同样算冲突，不做静默去重。
  const keyOf = (entry) => entry.declaration.via === 'ptc'
    ? 'ptc:' + entry.declaration.ownerCallId
    : 'seq:' + entry.declaration.seq;
  const intersects = (left, right) => left.shadowed.some((seq) => right.shadowed.includes(seq));
  const writable = [];
  for (const entry of planned) {
    let error;
    const own = findOverlap(entry.resolved.map((span) => ({ seqs: span.shadowed })));
    if (own !== undefined) {
      error = new Error('op #' + String(own.first) + ' overlaps op #' + String(own.second) + ' in the same declaration');
    }
    if (error === undefined) {
      for (const accepted of writable) {
        if (keyOf(accepted) === keyOf(entry)) {
          error = new Error('only one plasticize call is allowed per run_code program (or per assistant message)');
          break;
        }
        if (accepted.resolved.some((left) => entry.resolved.some((right) => intersects(left, right)))) {
          error = new Error('declaration ' + entry.declaration.callId + ' overlaps declaration ' + accepted.declaration.callId + '; recompute each op or merge them into one op');
          break;
        }
      }
    }
    if (error !== undefined) failed.push({ declaration: entry.declaration, error });
    else writable.push(entry);
  }
  if (writable.length === 0) return { explicit: 0, auto: 0, applied: 0, failed, deferred: [] };
  const deferred = [];

  const explicitClaimed = new Set();
  for (const entry of writable) for (const span of entry.resolved) for (const seq of span.shadowed) explicitClaimed.add(seq);

  // 5) 自动隐藏与显式区间用同一张冻结工作面计算；settledBefore 只取本次
  //    真正会落地的声明，避免把“排在本批之后的新噪音”提前吞掉。
  const settledBefore = Math.max(
    options.appliedExecuteSeq ?? -1,
    ...writable.map((entry) => entry.declaration.seq),
    -1,
  );
  const autoTargets = options.autoHide === true
    ? autoHideTargets(session, settledBefore, locks)
    : [];

  // 6) 计划事件。物理世代逐条 replace 递增；一条 op 恰好对应一条 surfaceOp。
  let physical = session.surface.replaceGeneration;
  const batchFirstPhysical = physical + 1;
  const plan = [];
  let explicit = 0;
  const logicalOf = new Map();
  const appliedExecutes = countLogicalGenerations(session);
  for (let i = 0; i < writable.length; i += 1) {
    const { declaration, resolved } = writable[i];
    logicalOf.set(declaration.callId, appliedExecutes + i);
    for (let k = 0; k < resolved.length; k += 1) {
      const span = resolved[k];
      const rawText = String(span.op.new_text ?? '');
      const isHole = rawText.length === 0;
      const flattened = flatSeqList(span.shadowed);
      const startSeq = flattened[0];
      const endSeq = flattened[flattened.length - 1];
      const refs = surfaceRangeSeqs(session, startSeq, endSeq, flattened);
      physical += 1;
      const source = pmSource({
        op: isHole ? 'hide' : 'stabilize',
        callId: declaration.callId,
        generation: physical,
        refs,
      });
      const mark = { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: refs };
      const messageId = 'pm-surface-' + String(declaration.callId) + '-' + String(k);
      const devMessage = {
        id: messageId,
        role: 'developer',
        content: isHole ? [] : [{ type: 'text', text: rawText }],
        source,
      };
      const index = plan.length;
      plan.push({
        type: 'developer/message',
        data: open !== undefined ? { turn: open.turn, step: open.step, message: devMessage } : { message: devMessage },
        opts: mark,
        seqRefs: [],
      });
      if (span.op.lock_this === true) {
        plan.push({
          type: 'plugin:plastic-memories/locks',
          data: { op: 'lock', seqs: [null], comment: 'tool:plasticize:lock_this' },
          opts: undefined,
          seqRefs: [{ path: ['seqs', 0], index }],
        });
      }
      explicit += 1;
    }
  }

  // 7) 自动隐藏：只扣掉本批显式 op 覆盖的 seq，模型写的操作永远原样保留。
  let auto = 0;
  if (open !== undefined && autoTargets.length > 0) {
    const units = currentUnits(session, { locks });
    const unitOfSeq = (seq) => units.findIndex((unit) => unit.seqs.includes(seq));
    const candidates = [];
    for (const target of autoTargets) {
      for (const segment of subtractSeqs(target.shadowed, explicitClaimed)) {
        const from = unitOfSeq(segment[0]);
        const to = unitOfSeq(segment[segment.length - 1]);
        if (from < 0 || to < 0) continue;
        candidates.push({ from, to, reason: target.reason, callId: target.callId, anchor: segment[0] });
      }
    }
    const autoOps = candidates.map((range) => ({
      positions: range.from === range.to ? 'unit ' + String(range.from) : 'unit ' + String(range.from) + ' to ' + String(range.to),
      new_text: '',
    }));
    const autoSpans = autoOps.length === 0 ? [] : resolveUnitOps(session, autoOps, undefined);
    for (let i = 0; i < autoSpans.length; i += 1) {
      const range = candidates[i];
      const autoSeqs = autoSpans[i].shadowed;
      physical += 1;
      const source = pmSource({
        op: 'hide',
        generation: physical,
        refs: autoSeqs,
        note: 'auto-hide:' + range.reason,
      });
      plan.push({
        type: 'developer/message',
        data: {
          turn: open.turn,
          step: open.step,
          message: {
            id: 'pm-auto-hide-' + String(range.callId) + '-' + String(range.anchor),
            role: 'developer',
            content: [],
            source,
          },
        },
        opts: {
          surfaceOp: { op: 'replace', startSeq: autoSeqs[0], endSeq: autoSeqs[autoSeqs.length - 1] },
          sourceEventSeqs: autoSeqs,
        },
        seqRefs: [],
      });
      auto += 1;
    }
  }

  // 8) 逻辑世代元数据：一次成功的 plasticize = 一个逻辑世代。
  for (const entry of writable) {
    const logical = logicalOf.get(entry.declaration.callId);
    if (logical === undefined) continue;
    plan.push({
      type: 'plugin:plastic-memories/logical',
      data: { logical, physical: batchFirstPhysical, kind: 'execute', callId: entry.declaration.callId },
      opts: undefined,
      seqRefs: [],
    });
  }

  // 9) WAL：commit 先落盘，再写数据，最后写 commit-checkpoint。
  if (plan.length > 0) {
    // session.seq 是“下一个事件将使用的 seq”；commit 占掉下一个，数据从再下一个开始。
    const firstDataSeq = session.seq + 1;
    const seqOf = (index) => firstDataSeq + index;
    const resolveData = (entry) => {
      if (entry.seqRefs.length === 0) return entry.data;
      const copy = JSON.parse(JSON.stringify(entry.data));
      for (const ref of entry.seqRefs) {
        let cursor = copy;
        for (let step = 0; step < ref.path.length - 1; step += 1) cursor = cursor[ref.path[step]];
        cursor[ref.path[ref.path.length - 1]] = seqOf(ref.index);
      }
      return copy;
    };
    const committed = plan.map((entry, index) => ({
      seq: seqOf(index),
      type: entry.type,
      data: resolveData(entry),
      surfaceOp: entry.opts?.surfaceOp,
      sourceEventSeqs: entry.opts?.sourceEventSeqs,
    }));
    appendPrivateRecord(session, 'plugin:plastic-memories/commit', {
      callId: writable[0]?.declaration?.callId,
      from: seqOf(0),
      to: seqOf(plan.length - 1),
      count: plan.length,
      hash: hashEventRange(committed),
    });
    for (let index = 0; index < plan.length; index += 1) {
      const entry = plan[index];
      if (String(entry.type).startsWith('plugin:')) {
        appendPrivateRecord(session, entry.type, resolveData(entry));
        continue;
      }
      session.append(entry.type, resolveData(entry), entry.opts);
    }
    try {
      // upTo = 最后一个数据事件的 seq，不是 checkpoint 自己的 seq。
      appendPrivateRecord(session, 'plugin:plastic-memories/commit-checkpoint', { upTo: seqOf(plan.length - 1) });
    } catch { /* 忽略持久化失败 */ }
  }
  return { explicit, auto, applied: writable.length, failed, deferred };
}

/**
 * Tool-facing safety check: reject operations whose resolved spans touch locked messages.
 * @param {object} session - target session.
 * @param {Array<{shadowed:number[]}>} resolved - resolved spans.
 */
export function assertResolvedUnlocked(session, resolved) {
  const locks = lockedSeqs(session);
  for (const span of resolved) {
    const hit = span.shadowed.filter((seq) => locks.has(seq));
    if (hit.length === 0) continue;
    const zones = safetyZoneIntervalsEn(session, new Set(hit));
    throw new Error('operation touches the safety zone (approximate range: ' + (zones.length > 0 ? zones : hit.slice(0, 8).join(',')) + '). Only the user can unlock it; do not retry this range until the user does.');
  }
}

/**
 * 提交边界：把待办声明写成投影。
 * @param {object} session - 目标会话。
 * @param {{openStep?: {turn: number, step: number}, autoHide?: boolean}} options - 边界参数。
 * @param {object} [logger] - 日志器。
 * @returns {{applied: number, skipped: number, auto: number, generation: number}} 结果。
 */

const DAMAGED = new WeakMap();
/** 已经写过可见损坏提示的 key（与私有 damaged 记录分开，turn-stopping 时延后）。 */
const DAMAGE_NOTICE = new WeakMap();

/** 回溯最后一条 WAL commit / commit checkpoint 的最大事件数。 */
const CHECKPOINT_SCAN_LIMIT = 2000;

/**
 * 校验日志最后一条 WAL commit（或 commit checkpoint）。
 *
 * 无状态设计：每次 flush 都要看，因为崩溃后内存状态没了，无从知道「该不该校验」。
 * commit checkpoint 之前的 WAL commit 不再检查 —— 那是长会话的性能护栏。
 *
 * @param {object} session - 目标会话。
 * @param {object} [logger] - 日志器。
 * @returns {{ok: boolean, reason?: string, commit?: object}} 结果。
 */
function verifyCommitMark(mark, events) {
  const { from, to, count, hash } = mark.data ?? {};
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !Number.isSafeInteger(count)) {
    return { ok: false, reason: 'commit 记录本身不完整', commit: mark };
  }
  const slice = events.filter((event) => event.seq >= from && event.seq <= to);
  if (slice.length !== count || to - from + 1 !== count) {
    return { ok: false, reason: 'commit 覆盖的事件缺失（应为 ' + String(count) + ' 条，实到 ' + String(slice.length) + ' 条）', commit: mark };
  }
  const actual = hashEventRange(slice);
  if (actual !== hash) return { ok: false, reason: 'commit 哈希不符', commit: mark };
  return { ok: true, commit: mark };
}

export function verifyLastCommit(session, logger) {
  const events = session.snapshotEvents();
  let mark;
  // 回溯有上限：长会话里最后一条标记可能很远，扫到上限就按「太旧、不查」处理。
  const floor = Math.max(0, events.length - CHECKPOINT_SCAN_LIMIT);
  for (let index = events.length - 1; index >= floor; index -= 1) {
    const type = events[index].type;
    if (type === 'plugin:plastic-memories/commit' || type === 'plugin:plastic-memories/commit-checkpoint') {
      mark = events[index];
      break;
    }
  }
  if (mark === undefined) return { ok: true };
  if (mark.type === 'plugin:plastic-memories/commit') return verifyCommitMark(mark, events);
  // checkpoint 本身不重复校验，但必须回查它覆盖范围里最后一条 commit；
  // 否则伪造/截断 checkpoint 会让整段未完成批次被当成健康。
  const upTo = Number.isSafeInteger(mark.data?.upTo) ? mark.data.upTo : mark.seq;
  let commit;
  for (let index = events.indexOf(mark) - 1; index >= 0; index -= 1) {
    if (events[index].seq > upTo) continue;
    if (events[index].type === 'plugin:plastic-memories/commit') { commit = events[index]; break; }
  }
  if (commit === undefined) return { ok: true };
  return verifyCommitMark(commit, events);
}

/**
 * 检测到损坏时的处理：报错 + 留一条可见提示（同一段损坏只报一次）。
 */
function reportDamage(session, logger, result, open) {
  const step = stepFor(open);
  const key = 'pm-damage:' + String(result.commit?.seq ?? '?') + ':' + String(result.reason);
  const seen = DAMAGED.get(session) ?? new Set();
  if (!seen.has(key)) {
    seen.add(key);
    DAMAGED.set(session, seen);
    logger?.error?.('[pm-h0] 日志损坏：' + String(result.reason) + '（commit seq ' + String(result.commit?.seq ?? '?') + '）');
    try {
      appendPrivateRecord(session, 'plugin:plastic-memories/damaged', {
        commitSeq: result.commit?.seq,
        reason: result.reason,
      });
    } catch { /* 记录失败不影响主流程 */ }
  }
  // 可见提示必须有打开的 step；turn-stopping 时先只记私有事件，下一次
  // agent/request 会重新检测到同一条 commit 并补提示。
  if (step === undefined) return;
  const noticed = DAMAGE_NOTICE.get(session) ?? new Set();
  if (noticed.has(key)) return;
  noticed.add(key);
  DAMAGE_NOTICE.set(session, noticed);
  try {
    session.append('developer/message', {
      turn: step.turn,
      step: step.step,
      message: {
        id: 'pm-damaged-' + String(result.commit?.seq ?? '0'),
        role: 'developer',
        content: [{ type: 'text', text: '[plasticize] the previous write looks incomplete (' + String(result.reason) + '). Use retrospect(self - 1) to check what actually landed before trusting it.' }],
        source: { kind: 'pm-notice', v: 1 },
      },
    }, { surfaceOp: 'append' });
  } catch { /* 记录失败不影响主流程 */ }
}

const WARNED_STALE = new WeakSet();

export function flush(session, options, logger) {
  // 只有调用方明确给出**仍打开**的 step 才允许写 surface。
  // turn-stopping 时 agent-loop 已经 step/end；伪造 step 会让 developer/message
  // 落进关闭的 step，重载时报 "does not match an open turn and step"。
  const open = stepFor(options?.openStep);
  const autoHide = options?.autoHide !== false;
  // 校验日志尾部：损坏的日志不该长出新的世代（无状态，所以每次都要看）。
  try {
    const health = verifyLastCommit(session, logger);
    if (!health.ok) reportDamage(session, logger, health, open);
  } catch (error) {
    logger?.warn?.('[pm-h0] 日志校验失败（已降级）：' + String(error?.message ?? error));
  }
  const state = stateOf(session);
  scanNew(session, state);
  const zone = safetyZoneState(session);
  if (zone.stale.length > 0 && !WARNED_STALE.has(session)) {
    WARNED_STALE.add(session);
    logger?.warn?.('[pm-h0] 安全区包含不在当前物理世代的消息（seq ' + zone.stale.slice(0, 12).join(',') + (zone.stale.length > 12 ? '…' : '') + '）；可能来自更早的世代。');
  }

  if (state.shapeIssues.size > 0) {
    for (const issue of state.shapeIssues) warnShapeOnce(state, issue, logger);
    state.shapeIssues.clear();
  }

  const todo = [];
  for (const d of state.declarations) {
    if (isDone(state, d)) continue;
    todo.push(d);
  }

  const appliedExecuteSeq = state.declarations
    .filter((d) => state.appliedCallIds.has(d.callId))
    .reduce((max, d) => Math.max(max, d.seq), -1);
  // 没有 plasticize 声明的边界不能触发 auto-hide；否则 retrospect/letter 的
  // tool result 会在模型消费之前被吞掉，模型只能看到调用看不到结果。
  if (todo.length === 0) return { applied: 0, skipped: 0, auto: 0, generation: session.surface.replaceGeneration };

  let applied = 0;
  let explicit = 0;
  let skipped = 0;
  let auto = 0;
  // 一批声明必须**一起解析、一起写**，
  // 否则后一条会按前一条收缩后的工作面理解偏移。
  try {
    const written = applyDeclarations(session, todo, open, state, {
      autoHide,
      appliedExecuteSeq,
    });
    auto = written.auto;
    explicit = written.explicit;
    applied = written.applied;
    skipped = written.failed.length;
    for (const { declaration, error } of written.failed) {
      // 写一条私有事件：否则「被拒绝」和「漏写」在日志里长得一样，
      // 审计器只能瞎猜，模型也无从知道这次 execute 没落地。
      const reason = String(error?.message ?? error);
      // 只有「安全区在调用之后被改动」是预期内的拒绝；
      // 其它原因（越界 / 重叠 / 找不到承载消息）说明工具层与边界不一致，属于插件 bug。
      const kind = classifyReject(reason);
      try {
        appendPrivateRecord(session, 'plugin:plastic-memories/reject', { callId: declaration.callId, message: reason, kind });
        appendRejectNotice(session, open, declaration.callId, reason, kind);
      } catch { /* 记录失败不影响主流程 */ }
      // 拒绝即了结：下个边界不能把同一条声明重新执行，否则表面一变化就会
      // 反复拒绝、反复给模型写提示，甚至在未来某个边界“突然生效”。
      state.rejectedCallIds.add(declaration.callId);
      const key = 'd:' + declaration.callId;
      if (state.warned.has(key)) continue;
      state.warned.add(key);
      const log = kind === 'internal' ? (logger?.error ?? logger?.warn) : logger?.warn;
      log?.call(logger, '[pm-h0] ' + PM_TOOL + ' 投影失败（' + kind + '）：' + reason);
    }
  } catch (error) {
    skipped = todo.length;
    applied = 0;
    for (const declaration of todo) {
      const reason = String(error?.message ?? error);
      const kind = classifyReject(reason);
      try {
        appendPrivateRecord(session, 'plugin:plastic-memories/reject', { callId: declaration.callId, message: reason, kind });
        appendRejectNotice(session, open, declaration.callId, reason, kind);
      } catch { /* 记录失败不影响主流程 */ }
      state.rejectedCallIds.add(declaration.callId);
      const key = 'd:' + declaration.callId;
      if (state.warned.has(key)) continue;
      state.warned.add(key);
      logger?.warn?.('[pm-h0] ' + PM_TOOL + ' 投影失败：' + String(error?.message ?? error));
    }
  }
  return { applied, explicit, skipped, auto, generation: session.surface.replaceGeneration };
}

/**
 * 用户侧命令（slash command）直接执行一次投影。
 *
 * 与工具路径的区别：命令没有「承载步骤」，所以
 *   - 不存在 `this` 的零点（明确拒绝，而不是给个差一截的结果）；
 *   - 不进入待办队列，当场写入（用户就在等回执）；
 *   - 不触发自动隐藏（隐藏的是模型的步骤组，不是用户的命令）。
 * @param {object} session - 目标会话。
 * @param {Array<object>} rawOps - 与工具相同的 ops 结构。
 * @param {object} [logger] - 日志器。
 * @returns {{text: string, generation: number, written: number}} 命令回执。
 */
// ─────────────────────────────────────────────────────────────────────────────
// /plasticize 命令的待落盘操作（唯一的进程内状态；发送用户消息时约化并写入日志）
//
// 设计：lock / unlock / 稳定化(隐藏) 三类操作只要区间互不重叠就是可交换的。
// 因此不需要有序队列：每次命令只做「与已有待落盘区间是否重叠 / 是否符合安全区约束」的校验，
// 然后加入集合；发送消息时统一约化（合并同操作连续区间）再落盘。
// ─────────────────────────────────────────────────────────────────────────────

const PENDING_USER_OPS = new WeakMap();

function pendingOf(session) {
  let list = PENDING_USER_OPS.get(session);
  if (list === undefined) { list = []; PENDING_USER_OPS.set(session, list); }
  return list;
}

/** 尚未落盘的 /plasticize 操作数（不含 prelock 的标记也算一条）。 */
export function pendingUserOperations(session) {
  return (PENDING_USER_OPS.get(session) ?? []).length;
}

/** 清空待落盘操作（/plasticize clear）。 */
export function clearStagedOperations(session) {
  const list = PENDING_USER_OPS.get(session) ?? [];
  PENDING_USER_OPS.delete(session);
  return list.length;
}

/**
 * Flatten a seq list defensively，但**保持工作面顺序**，不能按数字排序。
 *
 * 替换节点的 seq 可能比它后面的原节点大（新事件总是更大的 seq）；
 * 一旦排序，surface 上“前一个替换节点 + 后一个原节点”的区间就会端点反转，
 * host 会报 "start seq ... after end seq ..."，并留下半批 WAL。
 */
function flatSeqList(value) {
  const out = [];
  const seen = new Set();
  const walk = (item) => {
    if (Number.isSafeInteger(item)) {
      if (!seen.has(item)) { seen.add(item); out.push(item); }
      return;
    }
    if (Array.isArray(item)) for (const child of item) walk(child);
  };
  walk(value);
  return out;
}

/** Authoritative surface slice for a replacement range; fallback to resolved seqs. */
function surfaceRangeSeqs(session, startSeq, endSeq, fallback) {
  const nodes = surfaceNodes(session);
  const start = nodes.indexOf(startSeq);
  const end = nodes.indexOf(endSeq);
  if (start >= 0 && end >= start) return nodes.slice(start, end + 1);
  return flatSeqList(fallback);
}

function appendPrivateRecord(session, type, data) {
  if (typeof injectedPluginRecordAppender === 'function') {
    return injectedPluginRecordAppender(session, type, data);
  }
  // 不能退回 session.append：那会写出没有 ignorable 的 plugin 事件，
  // 不认识该类型的宿主会拒绝加载整份日志（v0.50.85 的旧事故）。
  throw new Error('private record appender is not installed; refusing to write an unmarked plugin event');
}

/**
 * 登记一条用户 /plasticize 操作（不写日志）。
 * 三类可交换操作（lock/unlock/稳定化）依靠共享的区间重叠检测做互斥；
 * all 与 prelock 是特殊模式。
 * @param {object} session
 * @param {{kind:'lock'|'unlock'|'project', mode:'range'|'all'|'prelock', interval?:string, newText?:string}} op
 */
export function stageUserOperation(session, op) {
  const kind = op?.kind;
  const mode = op?.mode ?? 'range';
  const comment = typeof op?.comment === 'string' ? op.comment : '';
  if (kind !== 'lock' && kind !== 'unlock' && kind !== 'project') throw new Error('未知操作：' + String(kind));
  const list = pendingOf(session);
  if (mode === 'prelock') {
    if (kind !== 'lock') throw new Error('prelock 只能用于纳入安全区');
    if (list.some((entry) => entry.mode === 'prelock')) throw new Error('已经有一条 prelock 待落盘。');
    list.push({ kind: 'lock', mode: 'prelock', seqs: [], text: '', interval: '', atSeq: session.seq, comment });
    return { pending: list.length, shadowed: [], kind: 'lock', mode };
  }
  if (mode === 'all') {
    if (kind !== 'unlock') throw new Error('lock all 已取消；请逐个指定单元。');
    if (list.length > 0) throw new Error('已有待落盘操作，不能追加 unlock all。');
    list.push({ kind: 'unlock', mode: 'all', seqs: [], text: '', comment });
    return { pending: list.length, shadowed: [], kind: 'unlock', mode };
  }
  if (list.some((entry) => entry.mode === 'all')) throw new Error('已有 all 待落盘，不能再追加区间操作。');
  const selector = typeof op.positions === 'string' || typeof op.positions === 'number'
    ? op.positions
    : op.interval;
  const resolved = resolveUnitOps(
    session,
    [{ positions: selector, new_text: kind === 'project' ? String(op.newText ?? '') : 'x' }],
    undefined,
    { allowSystem: kind !== 'project' },
  );
  const seqs = resolved.flatMap((span) => span.shadowed);
  if (seqs.length === 0) throw new Error('区间解析后是空的');
  const ranges = list.filter((entry) => entry.mode === 'range').map((entry) => ({ seqs: entry.seqs }));
  ranges.push({ seqs });
  const overlap = findOverlap(ranges);
  if (overlap !== undefined && overlap.second === ranges.length - 1) {
    throw new Error('与尚未落盘的 /plasticize 操作区间重叠；三类操作的区间必须互不重叠。');
  }
  const locks = lockedSeqs(session);
  if (kind === 'lock') {
    const units = currentUnits(session, { locks });
    const selected = units.filter((unit) => unit.seqs.some((seq) => seqs.includes(seq)));
    if (selected.length > 64) throw new Error('安全区最多锁定 64 个单元；当前选择 ' + String(selected.length) + ' 个。');
    const auto = selected.find((unit) => unit.autoRefresh === true);
    if (auto !== undefined) throw new Error('自动补充注入的单元不能锁定（unit ' + String(auto.n) + '）。');
    const hit = seqs.filter((seq) => locks.has(seq));
    if (hit.length > 0) throw new Error('lock 区间包含已在安全区内的消息。' + safetyZoneNote(session, locks));
  } else if (kind === 'unlock') {
    const outside = seqs.filter((seq) => !locks.has(seq));
    if (outside.length > 0) throw new Error('unlock 区间包含不在安全区内的消息。' + safetyZoneNote(session, locks));
  } else {
    const hit = seqs.filter((seq) => locks.has(seq));
    if (hit.length > 0) throw new Error('区间命中安全区；请先 /plasticize unlock。' + safetyZoneNote(session, locks));
  }
  const label = typeof op.interval === 'string' && op.interval.length > 0 ? op.interval : String(selector);
  list.push({ kind, mode: 'range', seqs, text: kind === 'project' ? String(op.newText ?? '') : '', interval: label, comment });
  return { pending: list.length, shadowed: seqs, kind, mode };
}

function contiguousSeqs(left, right, position) {
  const leftIndex = position.get(left[left.length - 1]);
  const rightIndex = position.get(right[0]);
  return Number.isSafeInteger(leftIndex) && Number.isSafeInteger(rightIndex) && rightIndex === leftIndex + 1;
}

/**
 * 发送用户消息时：约化并落盘。
 * 安全区记录写**准确消息 seq**；有稳定化/隐藏时写投影并追加逻辑世代私有记录。
 * @returns {Promise<{projections:number, safety:number}>}
 */
export async function flushUserOperations(session, openStep, logger) {
  const list = PENDING_USER_OPS.get(session);
  if (list === undefined || list.length === 0) return { projections: 0, safety: 0 };
  const step = stepFor(openStep);
  // 没有打开的 step 时所有用户命令操作都延后到下一个 request；
  // 不能把 developer/message 写进已关闭的 step。
  if (step === undefined) return { projections: 0, safety: 0 };
  const state = stateOf(session);
  scanNew(session, state);
  const base = countLogicalGenerations(session);
  const locks = lockedSeqs(session);
  const nodes = session.surface.nodes;
  const position = new Map();
  for (let index = 0; index < nodes.length; index += 1) position.set(nodes[index], index);
  const prelock = list.find((entry) => entry.mode === 'prelock');
  const allOp = list.find((entry) => entry.mode === 'all');
  const ranges = list.filter((entry) => entry.mode === 'range');
  let safety = 0;
  let projections = 0;
  if (allOp !== undefined) {
    let seqs;
    if (allOp.kind === 'lock') seqs = nodes.filter((seq) => !locks.has(seq));
    else seqs = nodes.filter((seq) => locks.has(seq));
    if (seqs.length > 0) {
      await appendPrivateRecord(session, 'plugin:plastic-memories/locks', { op: allOp.kind, seqs, comment: allOp.comment ?? '' });
      safety += 1;
    }
  } else {
    const sorted = [...ranges].sort((left, right) => (position.get(left.seqs[0]) ?? 0) - (position.get(right.seqs[0]) ?? 0));
    const groups = [];
    for (const entry of sorted) {
      const key = entry.kind === 'project' ? 'project\u0000' + entry.text : entry.kind;
      const last = groups[groups.length - 1];
      if (last !== undefined && last.key === key && contiguousSeqs(last.seqs, entry.seqs, position)) {
        last.seqs = [...last.seqs, ...entry.seqs];
        if (entry.comment) last.comments.push(entry.comment);
      } else {
        groups.push({ kind: entry.kind, key, seqs: [...entry.seqs], text: entry.text, comments: entry.comment ? [entry.comment] : [] });
      }
    }
    for (const group of groups) {
      if (group.kind !== 'lock' && group.kind !== 'unlock') continue;
      const visible = new Set(nodes);
      const ok = group.kind === 'lock'
        ? group.seqs.every((seq) => visible.has(seq)) && !group.seqs.some((seq) => locks.has(seq))
        : group.seqs.every((seq) => visible.has(seq)) && group.seqs.every((seq) => locks.has(seq));
      if (!ok) { logger?.warn?.('[pm-h0] 待落盘安全区段已失效，跳过'); continue; }
      await appendPrivateRecord(session, 'plugin:plastic-memories/locks', { op: group.kind, seqs: group.seqs, comment: group.comments.join('\n') });
      safety += 1;
    }
    const firstProjectionPhysical = session.surface.replaceGeneration + 1;
    for (const group of groups) {
      if (group.kind !== 'project') continue;
      const visible = new Set(session.surface.nodes);
      if (!group.seqs.every((seq) => visible.has(seq)) || group.seqs.some((seq) => locks.has(seq))) {
        logger?.warn?.('[pm-h0] 待落盘投影段已失效，跳过');
        continue;
      }
      const generation = session.surface.replaceGeneration + 1;
      const isHole = group.text.length === 0;
      const callId = 'pm-user-' + String(session.seq) + '-' + String(projections);
      const source = pmSource({ op: isHole ? 'hide' : 'stabilize', callId, generation, refs: [...group.seqs] });
      const message = { id: 'pm-surface-' + callId, role: 'developer', content: isHole ? [] : [{ type: 'text', text: group.text }], source };
      const mark = { surfaceOp: { op: 'replace', startSeq: group.seqs[0], endSeq: group.seqs[group.seqs.length - 1] }, sourceEventSeqs: [...group.seqs] };
      session.append('developer/message', { turn: step.turn, step: step.step, message }, mark);
      projections += 1;
    }
    if (projections > 0) {
      await appendPrivateRecord(session, 'plugin:plastic-memories/logical', { logical: base, physical: firstProjectionPhysical, kind: 'user-projection', count: projections, comment: groups.filter((group) => group.kind === 'project').flatMap((group) => group.comments).join('\n') });
    }
  }
  // prelock：把「触发本次落盘的那条用户消息」纳入安全区（准确 seq）。
  if (prelock !== undefined) {
    const candidates = session.snapshotEvents().filter((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'user' && event.seq >= prelock.atSeq);
    const target = candidates[candidates.length - 1];
    if (target !== undefined) {
      await appendPrivateRecord(session, 'plugin:plastic-memories/locks', { op: 'lock', seqs: [target.seq], comment: prelock.comment ?? '' });
      safety += 1;
    } else {
      logger?.warn?.('[pm-h0] prelock 没有找到触发落盘的用户消息，保留到下次。');
      PENDING_USER_OPS.set(session, [prelock]);
      return { projections, safety };
    }
  }
  PENDING_USER_OPS.delete(session);
  return { projections, safety };
}

/** 供 pm_status 用的诊断：列出待办声明。 */
export function pendingReport(session) {
  const state = stateOf(session);
  scanNew(session, state);
  return state.declarations
    .filter((d) => !isDone(state, d))
    .map((d) => ({ callId: d.callId, via: d.via, seq: d.seq }));
}
// ─────────────────────────────────────────────────────────────────────────────
// 逻辑世代：一次成功的 execute 操作 = 一个逻辑世代；物理世代可能多个。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 逻辑世代表（只读推导；不改变投影行为）。
 *
 * 物理世代 = 每条 surfaceOp replace（一次 execute 可能写多条）；
 * 逻辑世代 = 一次成功的 plasticize 声明。
 *
 * @param {object} session - 目标会话。
 * @returns {{total:number, executes:Array<{callId:string, logical:number, seq:number}>}}
 */
/**
 * 某次 execute 调用应获得的逻辑世代号（工具结果直接返回它，不需要往前数）。
 * 已落地的 execute 数量 + 本批尚未落地 execute 中的序号。
 * @param {object} session - 目标会话。
 * @param {string} callId - 本次调用 id。
 * @returns {number} 本次 execute 冻结的逻辑世代号（0 起）。
 */
export function logicalGenerationForCall(session, callId) {
  const state = stateOf(session);
  scanNew(session, state);
  const applied = countLogicalGenerations(session);
  const locks = lockedSeqs(session);
  const pending = [];
  for (const declaration of state.declarations) {
    if (state.appliedCallIds.has(declaration.callId)) continue;
    if (state.failedCallIds.has(declaration.callId)) continue;
    if (state.rejectedCallIds.has(declaration.callId)) continue;
    pending.push(declaration);
  }
  // 只数“当前看起来会落地”的前序声明：安全区命中 / 已越界 / 区间非法的
  // 声明在边界上会被拒绝，不能把它们的逻辑号算进来，否则工具回执会比
  // 真正写入的 logical 事件大。
  const before = (declaration) => {
    try {
      const ops = declaration.args?.ops;
      if (!Array.isArray(ops) || ops.length === 0) return false;
      const group = stepGroup(session, declaration.ownerCallId);
      if (group === undefined || group.complete !== true) return false;
      const nodes = surfaceNodes(session);
      const here = { thisSeq: nodes[group.startIndex], thisEndSeq: nodes[group.endIndex] };
      const resolved = resolveUnitOps(session, ops, here);
      return !resolved.some((span) => span.shadowed.some((seq) => locks.has(seq)));
    } catch {
      return false;
    }
  };
  const index = pending.findIndex((declaration) => declaration.callId === callId);
  const limit = index >= 0 ? index : pending.length;
  let ahead = 0;
  for (let i = 0; i < limit; i += 1) if (before(pending[i])) ahead += 1;
  return applied + ahead;
}

export function logicalGenerations(session) {
  const state = stateOf(session);
  scanNew(session, state);
  const applied = state.appliedCallIds;
  const info = logicalBoundaries(session.snapshotEvents());
  const byCall = new Map();
  for (const boundary of info.boundaries) if (boundary.kind === 'execute' && typeof boundary.callId === 'string') byCall.set(boundary.callId, boundary.logical);
  const executes = [];
  for (const declaration of state.declarations) {
    if (!applied.has(declaration.callId)) continue;
    executes.push({ callId: declaration.callId, logical: byCall.get(declaration.callId) ?? -1, seq: declaration.seq });
  }
  const count = countLogicalGenerations(session);
  // current logical generation = number of frozen logical generations.
  // After the first execute freezes generation 0, continued reasoning is generation 1.
  return { total: count, count, executes };
}

/** 已产生的逻辑世代总数（成功的 execute + 用户命令写入的逻辑世代事件）。 */
export function countLogicalGenerations(session) {
  // 统一逻辑边界：PM private events + 成功压缩 checkpoint。
  return logicalBoundaries(session.snapshotEvents()).self;
}