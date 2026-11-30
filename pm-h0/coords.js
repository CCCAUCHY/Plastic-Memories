/**
 * PM · 坐标层。
 *
 * 工作面（Surface）的**唯一**访问入口。engine / 工具层都不该再自己遍历
 * §session.surface.nodes§ 或自己判事件类型 —— 那些散落的遍历曾是 bug 的温床
 * （两处 §SURFACE_TYPES§ 定义、三种 §callId§ 读法、七处重复遍历）。
 *
 * 三件事：
 * 1. **归一化**：宿主的消息形态（§id§ vs §callId§、§arguments§ 是 JSON 字符串）只在这里处理一次；
 * 2. **定位**：把「调用 id / 文本 / 相对位置」解析成工作面下标；
 * 3. **快照**：带世代号的工作面清单，供查询与预览共用。
 *
 * @module dsh-plugin-plastic-memories-h0/coords
 */

/** 能产生模型可见消息的事件类型（= 工作面上的节点）。**全插件只有这一份定义。** */
export const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);

// ─────────────────────────────────────────────────────────────────────────────
// 1. 归一化：宿主消息形态只在这里读一次
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 取 tool-call 块的调用 id。
 *
 * 实时会话里它在 §id§ 上（§dsh-llm/lib/types/types.d.ts:85-92§ 的 §ToolCallId§），
 * 离线/规范化形态可能在 §callId§ 上 —— 两种都认。
 * @param {unknown} block - 内容块。
 * @returns {string|undefined} 调用 id。
 */
export function callIdOf(block) {
  if (block === null || typeof block !== 'object') return undefined;
  const id = block.callId ?? block.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * 取 tool/result 所应答的调用 id。
 * @param {unknown} message - tool/result 事件里的消息。
 * @returns {string|undefined} 调用 id。
 */
export function resultCallIdOf(message) {
  if (message === null || typeof message !== 'object') return undefined;
  const id = message.toolCallId ?? message.source?.callId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * 把 tool-call 块的 §arguments§ 归一化成对象。
 *
 * 实时会话里它是**模型产出的原始 JSON 字符串**（§types.d.ts:90-91§），不是对象。
 * @param {unknown} raw - 原始值。
 * @returns {object} 参数对象；解析失败给空对象（交给逐条校验告警）。
 */
export function parseCallArgs(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 把 PTC 嵌套调用的 id 拆成 {ownerCallId, selfCallId}。
 * 形如 §<rootCallId>:ptc:N§；native 调用两者相同。
 * @param {string} callId - exec.callId。
 * @returns {{ownerCallId: string, selfCallId: string}} 拆分结果。
 */
export function splitCallId(callId) {
  const cut = typeof callId === 'string' ? callId.indexOf(':ptc:') : -1;
  return cut === -1
    ? { ownerCallId: callId, selfCallId: callId }
    : { ownerCallId: callId.slice(0, cut), selfCallId: callId };
}

/** 事件类型 → 派生角色。 */
export function roleOfEvent(event) {
  switch (event.type) {
    case 'user/message': return 'user';
    case 'developer/message': return 'developer';
    case 'assistant/message': return 'assistant';
    case 'tool/result': return 'tool';
    case 'system/message': return 'system';
    default: return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 消息文本
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 取一条事件的派生消息；失败或非工作面类型时返回 §undefined§。
 * @param {object} session - 目标会话。
 * @param {object} event - 会话事件。
 * @returns {object|undefined} 派生消息。
 */
export function derivedMessage(session, event) {
  if (event === undefined || !SURFACE_TYPES.has(event.type)) return undefined;
  try {
    return session.deriveEventMessage(event) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * 取一条消息的纯文本（含工具调用的摘要形式）。
 * 这是 §text_start§ / §text_end§ 的匹配对象。
 * @param {object|undefined} message - 派生消息。
 * @returns {string} 可匹配文本。
 */
export function messageText(message) {
  if (message === undefined || message === null || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue;
    if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text);
    else if (block.type === 'tool-call') parts.push('[tool-call ' + String(block.name) + ' ' + String(block.arguments ?? '') + ']');
  }
  return parts.join(String.fromCharCode(10));
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 工作面快照与定位
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 取当前工作面的节点 seq 列表（副本）。
 * @param {object} session - 目标会话。
 * @returns {number[]} 节点 seq。
 */
export function surfaceNodes(session) {
  return [...session.surface.nodes];
}

/**
 * 把一个 surfaceOp 事件叠加到节点 seq 列表上（纯函数，原地修改传入数组）。
 *
 * 这是全插件唯一的一份 surface fold，safetyZoneState / retrospect 回放 /
 * 测试都复用它，避免“每个模块自己猜一遍 DSH 的 append/replace 语义”。
 *
 * @param {number[]} nodes - 当前工作面 seq 列表（会被修改）。
 * @param {object} event - 会话事件。
 */
export function applySurfaceEvent(nodes, event) {
  const op = event?.surfaceOp;
  if (op === 'append' || op?.op === 'append') {
    if (SURFACE_TYPES.has(event.type)) nodes.push(event.seq);
    return;
  }
  if (op === null || typeof op !== 'object' || op.op !== 'replace') return;
  let start = nodes.indexOf(op.startSeq);
  let end = nodes.indexOf(op.endSeq);
  if (start < 0 || end < start) {
    // 防御：旧日志可能只有 sourceEventSeqs。端点找不到时按引用段折叠；
    // 仍然找不到就退化成追加，宁可少一代记录也不写坏整份状态。
    const refs = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
    start = nodes.indexOf(refs[0]);
    end = start < 0 ? -1 : start + refs.length - 1;
  }
  if (start >= 0 && end >= start) nodes.splice(start, end - start + 1, event.seq);
  else nodes.push(event.seq);
}

/**
 * 找出承载某个调用 id 的那条 assistant 消息，返回它的下标与全部同组调用。
 *
 * 实时（native）调用的 id 就在消息里；PTC 嵌套调用要传它的 §rootCallId§。
 * @param {object} session - 目标会话。
 * @param {string} ownerCallId - 承载消息的调用 id。
 * @returns {{index: number, seq: number, turn: number|undefined, step: number|undefined, calls: Array<{callId: string, name: string}>}|undefined}} 承载信息。
 */
export function indexOfCall(session, ownerCallId) {
  const nodes = surfaceNodes(session);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const event = session.eventAt(nodes[i]);
    if (event === undefined || event.type !== 'assistant/message') continue;
    const content = event.data.message.content;
    if (!Array.isArray(content)) continue;
    const calls = content.filter((b) => b !== null && typeof b === 'object' && b.type === 'tool-call');
    if (!calls.some((c) => callIdOf(c) === ownerCallId)) continue;
    return {
      index: i,
      seq: nodes[i],
      turn: event.data.turn,
      step: event.data.step,
      calls: calls.map((c) => ({ callId: callIdOf(c), name: String(c.name) })),
    };
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 本步整组（this 的语义）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 求「本步整组」在工作面上的下标区间。
 *
 * **msg_* = 0 的真正含义**：不是「当前这条消息」，而是**到这一步彻底结束为止** ——
 * 包含承载调用的那条 assistant 消息**以及它的全部工具结果**。
 *
 * 为什么必须有这个概念：工具在自己的 execute 里运行时，**它自己的 tool/result 还没落地**。
 * 「本步整组」的后边界此刻不存在，所以含 0 的范围**只能在提交边界上解析** ——
 * 这就是所有投影都必须延迟的根本原因。
 *
 * 若当场就把自己替换掉，随后落地的 tool/result 会失去它的调用消息，
 * 读侧以 does not match an open turn and step 拒绝整份日志（已实测）。
 *
 * @param {object} session - 目标会话。
 * @param {string} ownerCallId - 承载调用的调用 id（PTC 下传 rootCallId）。
 * @returns {{startIndex: number, endIndex: number, complete: boolean}|undefined}} 区间。
 */
export function stepGroup(session, ownerCallId) {
  const found = indexOfCall(session, ownerCallId);
  if (found === undefined) return undefined;
  const nodes = surfaceNodes(session);
  const want = new Set(found.calls.map((c) => c.callId));
  let last = found.index;
  for (let i = found.index + 1; i < nodes.length && want.size > 0; i++) {
    const event = session.eventAt(nodes[i]);
    if (event === undefined || event.type !== 'tool/result') break;
    const callId = resultCallIdOf(event.data.message);
    if (callId === undefined || !want.has(callId)) break;
    want.delete(callId);
    last = i;
  }
  return { startIndex: found.index, endIndex: last, complete: want.size === 0 };
}