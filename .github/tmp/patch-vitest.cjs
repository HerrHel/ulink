// 临时取证（取证后删除）：给 node_modules 里的 vitest 4.1.10 打桩
// 1) runTests 返回后才发生的控制台写入 / 发送 → 记入 $LATE_LOG
// 2) worker 意外退出时带上退出码、信号与正在跑的文件
const fs = require('fs')
const path = require('path')
const dir = path.resolve(process.argv[2] || 'node_modules/vitest/dist/chunks')
const pick = (re) => {
  const f = fs.readdirSync(dir).find((n) => re.test(n))
  if (!f) throw new Error('missing ' + re)
  return path.join(dir, f)
}
function patch(file, pairs) {
  let s = fs.readFileSync(file, 'utf8')
  for (const [from, to] of pairs) {
    if (!s.includes(from)) throw new Error('anchor missing in ' + file + ': ' + from.slice(0, 60))
    s = s.replace(from, to)
  }
  fs.writeFileSync(file, s)
}

const runAnchor = 'await worker[methodName](state, traces);'
patch(pick(/^init\..*\.js$/), [[runAnchor, runAnchor + '\n\t\tglobalThis.__LATE_DONE__ = true;']])

const writeProbe = [
  'if (globalThis.__LATE_DONE__) {',
  '  const __s = getWorkerState?.();',
  '  __lateFs.appendFileSync(process.env.LATE_LOG, "=== WRITE " + (__s?.filepath || "?") + "\\n" + String(data).slice(0, 600) + "\\n" + new Error("late").stack + "\\n\\n");',
  '}',
].join('\n') + '\n'
const sendAnchor = 'function sendLog(type, taskId, content, size, origin) {\n'
patch(pick(/^console\..*\.js$/), [
  ["import { Console } from 'node:console';", "import { Console } from 'node:console';\nimport * as __lateFs from 'node:fs';"],
  ['stdout: new Writable({ write(data, encoding, callback) {\n', 'stdout: new Writable({ write(data, encoding, callback) {\n' + writeProbe],
  ['stderr: new Writable({ write(data, encoding, callback) {\n', 'stderr: new Writable({ write(data, encoding, callback) {\n' + writeProbe],
  [sendAnchor, sendAnchor + '\t\tif (globalThis.__LATE_DONE__) __lateFs.appendFileSync(process.env.LATE_LOG, "### SENDLOG " + (getWorkerState?.()?.filepath || "?") + " task=" + taskId + "\\n" + String(content).slice(0, 800) + "\\n\\n");\n'],
])

patch(pick(/^cli-api\..*\.js$/), [
  ['emitUnexpectedExit = () => {\n\t\tconst error = /* @__PURE__ */ new Error("Worker exited unexpectedly");',
    'emitUnexpectedExit = (code, signal) => {\n\t\tconst error = /* @__PURE__ */ new Error("Worker exited unexpectedly code=" + code + " signal=" + signal);'],
  ['resolver.reject(new Error(`[vitest-pool]: Worker ${task.worker} emitted error.`, { cause: error }));',
    'resolver.reject(new Error(`[vitest-pool]: Worker ${task.worker} emitted error. files=${formatFiles(task)}`, { cause: error }));'],
])
console.log('vitest patched for late-log probe')
