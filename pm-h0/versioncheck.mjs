/**
 * 版本 / 打包 / bundle 一致性检查。
 *
 * 不依赖 js-yaml：cordis.patch.yml 只有一个固定形状的挂载行，用文本断言即可。
 */
import { existsSync, readFileSync } from 'node:fs';

const NL = String.fromCharCode(10);
let pass = 0, fail = 0;
const ok = (cond, label, extra) => { if (cond) { pass++; console.log('  ✅ ' + label); } else { fail++; console.log('  ❌ ' + label + (extra === undefined ? '' : '  → ' + extra)); } };
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

console.log(NL + '① package.json');
ok(/^\d+\.\d+\.\d+$/.test(pkg.version), '语义化版本', pkg.version);
ok(Array.isArray(pkg.dsh?.bundle?.patch) && pkg.dsh.bundle.patch.includes('./cordis.patch.yml'), 'dsh.bundle.patch 指向 cordis.patch.yml');
ok(pkg.dsh?.client === undefined, '没有 dsh.client（UI 层已移除）');
ok(pkg.exports?.['./client'] === undefined, '没有 exports["./client"]');

console.log(NL + '② 运行时模块闭包');
{
  const queue = ['index.js'];
  const seen = new Set();
  const missing = [];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!pkg.files.includes(file)) missing.push(file);
    let source;
    try { source = readFileSync(new URL('./' + file, import.meta.url), 'utf8'); } catch { continue; }
    for (const match of source.matchAll(/from '\.\/([^']+)'/g)) queue.push(match[1]);
  }
  ok(missing.length === 0, '被 import 的本地模块都在 files 里（共 ' + String(seen.size) + ' 个）', missing.join(', '));
  for (const entry of ['index.js', 'engine.js', 'units.js', 'unitops.js', 'opshape.js', 'messages.js', 'boundaries.js', 'safetyreplay.js', 'retrospect.js']) {
    ok(pkg.files.includes(entry), 'files 包含 ' + entry);
  }
  for (const removed of ['client.js', 'cookie.js', 'grouping.js', 'generations.js', 'generation-context.js', 'uitest.mjs']) {
    ok(!pkg.files.includes(removed) && !existsSync(new URL('./' + removed, import.meta.url)), 'UI/旧模块已移除：' + removed);
  }
}

console.log(NL + '③ bundle patch');
{
  const patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8');
  ok(!/^\s*-\s*id:/mu.test(patch), 'cordis.patch.yml 不含自动挂载行（保持空）');
  ok(!/insert:/u.test(patch), 'cordis.patch.yml 不含 insert');
  ok(!/uiHost|config:/u.test(patch), 'patch 不带 uiHost / 旧配置');
  ok(!pkg.dsh.bundle.patch.some((entry) => String(entry).includes('presets/')), '不安装 preset');
}

console.log(NL + '④ 依赖声明');
{
  const workspace = readFileSync(new URL('./pnpm-workspace.yaml', import.meta.url), 'utf8');
  ok(/storeDir:\s*\S+/u.test(workspace), 'pnpm-workspace.yaml 声明 storeDir');
  ok(/cacheDir:\s*\S+/u.test(workspace), 'pnpm-workspace.yaml 声明 cacheDir');
  for (const dependency of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools']) {
    const spec = pkg.devDependencies?.[dependency];
    // 本地开发用 link: 指向共享 npm-base；发布仓库用 registry 版本号。
    ok(typeof spec === 'string' && (spec.startsWith('link:') || /^\d/u.test(spec)), 'devDependencies 声明 ' + dependency, spec);
  }
  ok(existsSync(new URL('./pnpm-lock.yaml', import.meta.url)), 'pnpm-lock.yaml 已生成');
}

console.log(NL + '⑤ 文档版本');
{
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const matches = [...readme.matchAll(/v(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
  ok(matches.length > 0 && matches.every((version) => version === pkg.version), 'README 版本都是 ' + pkg.version, matches.slice(0, 5).join(', '));
}

console.log(NL + '══════════════════════════════════════');
console.log('  通过 ' + pass + ' / 失败 ' + fail);
console.log('══════════════════════════════════════');
process.exitCode = fail === 0 ? 0 : 1;
