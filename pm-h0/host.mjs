/**
 * 测试宿主模块解析器。
 *
 * 依赖由项目自己的 package.json / pnpm-lock.yaml 声明，并安装在本目录的
 * node_modules 下；不再使用 DSH_CHECKOUT、npx 缓存、NODE_PATH 或其它
 * 工作区的检出。缺依赖时先在本目录执行：
 *
 *   eval "$(wpkg env)"
 *   pnpm install
 *
 * 这样测试里的 SessionStore 与 appendPluginRecord 来自同一个 dsh-session
 * 模块实例，不会出现 "Receiver must be an instance of class Session"。
 *
 * @module dsh-plugin-plastic-memories-h0/host
 */
import { Context } from '@deepseek-ai/cordis';
import { SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { ToolRuntime, assertObjectJsonSchema, assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools';

export { Context, SessionStore, appendPluginRecord, SystemPrompt, ToolRuntime, assertObjectJsonSchema, assertSupportedJsonSchema };
