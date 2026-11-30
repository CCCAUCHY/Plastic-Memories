/**
 * PM · 单元序号寻址。
 *
 * plasticize 的 ops[].positions：当前世代单元序号（0 起），支持
 * "unit 3"、"unit 3 to 7"、"this"。
 *
 * 这里是“语法 → 单元区间 → 工作面 seq”的唯一解析点。所有入口
 * （工具、命令、自动隐藏）都必须经过它，避免出现第二套偏移算法。
 *
 * @module dsh-plugin-plastic-memories-h0/unitops
 */

import { currentUnits, isThisSelector, parseUnitSpan } from './units.js';
import { surfaceNodes } from './coords.js';
import { findOverlap } from './overlap.js';
import { normalizeOp } from './opshape.js';

/** 找出 this 指向的单元：承载本次声明的那条 assistant 单元。 */
function unitForHere(units, here) {
  if (here === undefined || here === null) return undefined;
  const seqs = [here.thisSeq, here.thisEndSeq].filter(Number.isSafeInteger);
  return units.find((unit) => seqs.some((seq) => unit.seqs.includes(seq)));
}

/**
 * 解析 positions 形式的 ops。
 *
 * 返回的每个 span 形如 { op, shadowed, selected }：
 *   - shadowed 是工作面 seq（按 surface 顺序，包含单元之间不占编号的空洞）；
 *   - selected 是命中的单元号区间 {start,end}，供错误信息与测试对账。
 *
 * @param {object} session - 目标会话。
 * @param {Array<object>} rawOps - 原始 ops。
 * @param {{thisSeq?: number, thisEndSeq?: number}} here - this 定位点。
 * @param {{allowSystem?: boolean}} [options] - lock/unlock 不重塑 surface，可允许 unit 0。
 * @returns {Array<{op: object, shadowed: number[], selected: {start: number, end: number}}>} 解析结果。
 */
export function resolveUnitOps(session, rawOps, here, options = {}) {
  if (!Array.isArray(rawOps) || rawOps.length === 0) throw new Error('ops must be a non-empty array');
  const units = currentUnits(session);
  const nodes = surfaceNodes(session);
  const thisUnit = unitForHere(units, here);
  const out = [];
  for (let index = 0; index < rawOps.length; index += 1) {
    // 与命令路径共用同一个 op 校验器（opshape.js），不在这里重复一套规则。
    const raw = normalizeOp(rawOps[index], index);
    if (raw.lock_this === true && raw.new_text.length === 0) {
      throw new Error('op #' + index + ': lock_this requires a non-empty new_text (an empty message cannot be addressed by a unit selector)');
    }
    let start;
    let end;
    if (isThisSelector(raw.positions)) {
      if (thisUnit === undefined) throw new Error('op #' + index + ': this is not resolvable');
      start = thisUnit.n;
      end = thisUnit.n;
    } else {
      try {
        ({ start, end } = parseUnitSpan(raw.positions));
      } catch (error) {
        throw new Error('op #' + index + ': ' + error.message);
      }
    }
    // 端点先检查，再切数组 —— unit 0 to 100000000 不能先分配 1 亿个元素。
    if (start < 0 || end >= units.length) {
      throw new Error('op #' + index + ': unit ' + (start < 0 ? start : end) + ' is out of range (0..' + (units.length - 1) + ')');
    }
    const selected = units.slice(start, end + 1);
    // DSH 只允许 system/message 改写系统提示；lock/unlock 不写 surface，可以例外。
    const systemUnit = selected.find((unit) => unit.role === 'system');
    if (systemUnit !== undefined && options.allowSystem !== true) {
      // 独立错误码：系统提示只读是宿主约束，与安全区（用户锁定）无关。
      const error = new Error('op #' + index + ' 命中了系统提示（unit ' + String(systemUnit.n) + '），它只能查看、不能被重塑；请选择其它单元');
      error.code = 'system-prompt';
      throw error;
    }
    // 单元之间可能夹着不占编号的空洞（PM 的 hide/auto-hide）。替换区间必须
    // 把它们一起吞掉，否则 surfaceOp 的 startSeq..endSeq 与 sourceEventSeqs
    // 会对不上；所以这里按“首单元首 seq .. 末单元末 seq”的工作面切片取值。
    const firstSeq = selected[0].seqs[0];
    const lastSeq = selected[selected.length - 1].seqs.at(-1);
    const firstIndex = nodes.indexOf(firstSeq);
    const lastIndex = nodes.indexOf(lastSeq);
    if (firstIndex < 0 || lastIndex < firstIndex) throw new Error('op #' + index + ' selected a range outside the current surface');
    const shadowed = nodes.slice(firstIndex, lastIndex + 1);
    out.push({ op: raw, shadowed, selected: { start, end } });
  }
  // 工具执行期就报重叠，不能先回 Registered、再在提交边界拒绝：
  // 模型会以为已经成功，下一步才看到失败，语义不闭合。
  const overlap = findOverlap(out.map((span) => ({ seqs: span.shadowed })));
  if (overlap !== undefined) {
    throw new Error('op #' + String(overlap.first) + ' overlaps op #' + String(overlap.second) + '; a unit can only appear in one op');
  }
  return out;
}
