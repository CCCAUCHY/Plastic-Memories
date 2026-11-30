/**
 * PM · 测试辅助。
 *
 * 所有测试都必须从同一份 fixture 建会话，并注入与 SessionStore 同源的
 * appendPluginRecord。这里不造 cookie、不造 spans —— 那套语法已经删除。
 *
 * @module dsh-plugin-plastic-memories-h0/testkit
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Context, SessionStore, appendPluginRecord } from './host.mjs';
import { installPrivateRecordAppender } from './engine.js';

const NL = String.fromCharCode(10);

// index.js 在运行时可能解析到另一份 dsh-session；测试先注入同源实现，
// 避免 "Receiver must be an instance of class Session"。
installPrivateRecordAppender(appendPluginRecord);

/** 断言计数器。 */
export function makeCounter(label) {
  let pass = 0;
  let fail = 0;
  const ok = (cond, name, extra) => {
    if (cond) { pass++; console.log('  ✅ ' + name); }
    else { fail++; console.log('  ❌ ' + name + (extra === undefined ? '' : '  → ' + extra)); }
  };
  const done = () => {
    console.log(NL + '══════════════════════════════════════');
    console.log('  通过 ' + pass + ' / 失败 ' + fail);
    console.log('══════════════════════════════════════');
    process.exitCode = fail === 0 ? 0 : 1;
  };
  void label;
  return { ok, done };
}

/** 造一个真实 SessionStore。 */
export function makeStore() {
  const ctx = new Context();
  new SessionStore(ctx);
  return ctx;
}

/** 读一份夹具（相对本文件），去掉 header 行。 */
export function fixture(name) {
  const url = new URL('./fixtures/' + name, import.meta.url);
  return readFileSync(fileURLToPath(url), 'utf8').trim().split(NL).map((line) => JSON.parse(line)).filter((row) => row.type !== 'session');
}

/** 用夹具 seed 一个会话。 */
export function seeded(ctx, id, name = 'subagent-95230f54.jsonl') {
  return ctx.sessions.create(id, { seed: fixture(name) });
}

/** 取派生消息的拼接文本。 */
export function textOf(session) {
  return session.deriveMessages()
    .map((message) => (Array.isArray(message.content) ? message.content.map((block) => block.text ?? ('[' + block.name + ']')).join('') : ''))
    .join(' | ');
}

/**
 * 在工作面上开一个新 turn/step。
 * @param {object} session - 目标会话。
 * @param {number} turn - turn 号。
 * @param {number} step - step 号。
 */
export function openStep(session, turn, step) {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step });
}

/**
 * 在**当前打开的 step** 里追加一条真实的工具调用 + 它的工具结果。
 *
 * assistant/message 上写 tool-call 块（native 路径），同时写 tool/call 记账
 * （真实运行时有这条，读侧校验也依赖它），最后写 tool/result。
 *
 * @param {object} session - 目标会话。
 * @param {{turn: number, step: number}} at - 当前 turn/step。
 * @param {string} callId - 调用 id。
 * @param {object} args - 工具参数。
 * @param {{name?: string, resultText?: string, isError?: boolean, argumentsText?: string}} [options]
 * @returns {{declSeq: number, resultSeq: number}} 事件 seq。
 */
export function toolCall(session, at, callId, args, options = {}) {
  const name = options.name ?? 'plasticize';
  const argumentsText = options.argumentsText ?? JSON.stringify(args);
  const declSeq = session.append('assistant/message', {
    turn: at.turn,
    step: at.step,
    message: {
      id: 'am-' + callId,
      role: 'assistant',
      source: { kind: 'model', provider: 'q', model: 'd' },
      content: [{ type: 'tool-call', id: callId, name, arguments: argumentsText }],
    },
    stream: [],
  }, { surfaceOp: 'append' }).seq;
  session.append('tool/call', {
    turn: at.turn,
    step: at.step,
    callId,
    name,
    arguments: argumentsText,
  });
  const resultSeq = session.append('tool/result', {
    turn: at.turn,
    step: at.step,
    message: {
      id: 'tr-' + callId,
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text: options.resultText ?? 'ok' }],
      isError: options.isError === true,
      source: { kind: 'tool', callId },
    },
  }, { surfaceOp: 'append' }).seq;
  return { declSeq, resultSeq };
}

/** plasticize 的简写。 */
export function plasticizeCall(session, at, callId, args, options = {}) {
  return toolCall(session, at, callId, args, { ...options, name: 'plasticize' });
}
