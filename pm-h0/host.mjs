/**
 * 宿主模块解析器。
 *
 * 测试需要 DSH 的运行时包（cordis / dsh-session / dsh-tools …）。它们不在本仓库里，
 * 所以按下面的顺序找一份 DSH 检出：
 *
 *   1. 环境变量 DSH_CHECKOUT
 *   2. 本机 npx 缓存里的默认路径
 *   3. 本目录下的 node_modules（如果有人把 DSH 装在这里）
 *
 * 用法：DSH_CHECKOUT=/path/to/dsh npm test
 *
 * 核心包（cordis / dsh-session / dsh-system-prompt / dsh-tools）缺失时直接报错；
 * 可选包（dsh-session-projection / js-yaml）缺失时导出 null，由用到它的套件自行跳过。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.DSH_CHECKOUT,
  '/var/data/.npm/_npx/1e7f6d9597241db0',
  new URL('.', import.meta.url).pathname + 'node_modules/..',
].filter((value) => typeof value === 'string' && value.length > 0);

function locate(pkg, entry) {
  const tried = [];
  for (const base of CANDIDATES) {
    const path = join(base, 'node_modules', pkg, entry);
    tried.push(path);
    if (existsSync(path)) return { path, tried };
  }
  return { path: undefined, tried };
}

async function must(pkg, entry = 'lib/index.js') {
  const { path, tried } = locate(pkg, entry);
  if (path === undefined) {
    throw new Error('cannot locate ' + pkg + '; set DSH_CHECKOUT to a DSH checkout (tried: ' + tried.join(', ') + ')');
  }
  return import(path);
}

async function optional(pkg, entry = 'lib/index.js') {
  const { path } = locate(pkg, entry);
  return path === undefined ? null : import(path);
}

const cordis = await must('@deepseek-ai/cordis');
const session = await must('@deepseek-ai/dsh-session');
const systemPrompt = await must('@deepseek-ai/dsh-system-prompt');
const tools = await must('@deepseek-ai/dsh-tools');
const projection = await optional('@deepseek-ai/dsh-session-projection');
const yamlModule = await optional('js-yaml', 'index.js');

export const { Context } = cordis;
export const SessionStore = session.default;
export const { appendPluginRecord } = session;
export const SystemPrompt = systemPrompt.default;
export const ToolRuntime = tools.default;
export const { assertObjectJsonSchema, assertSupportedJsonSchema } = tools;
/** 可选：缺失时为 null（contexttest 会跳过）。 */
export const SessionProjectionRegistry = projection === null ? null : projection.default;
/** 可选：缺失时为 null（versioncheck 会跳过）。 */
export const yaml = yamlModule === null ? null : yamlModule.default;
