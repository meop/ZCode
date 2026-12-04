import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEnv } from "./cli-acceptance.mjs";

// 普通包测试也会发现插件并重写启动入口，不能只依赖发布门禁隔离 HOME。
// 子进程可能切换 cwd；把继承的预加载路径转成绝对路径，但保留应用 fixture 自己的 HOME。
const preload = fileURLToPath(import.meta.url);
for (let index = 0; index < process.execArgv.length - 1; index++) {
  if (process.execArgv[index] === "--import" && resolve(process.execArgv[index + 1]) === preload) {
    process.execArgv[index + 1] = preload;
  }
}
const isCliTest =
  /[\\/]packages[\\/]cli[\\/]tests[\\/].*\.(?:test\.(?:ts|mjs)|node-test\.ts)$/.test(
    process.argv[1] ?? "",
  );
if (process.execArgv.includes("--test") || isCliTest) {
  const home = mkdtempSync(join(tmpdir(), "zcode-cli-test-"));
  const env = isolatedEnv(home);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  process.once("exit", () => rmSync(home, { recursive: true, force: true }));
}
