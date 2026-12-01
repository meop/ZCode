import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";

export async function materializeBunDistribution({ directory, hash, resources, readAsset }) {
  const marker = join(directory, ".zcode-bun-runtime.json");
  try {
    if (JSON.parse(await readFile(marker, "utf8")).hash === hash) return directory;
  } catch {}
  const temporary = `${directory}.tmp-${process.pid}-${randomUUID()}`;
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  try {
    for (const resource of resources) {
      const output = resolve(temporary, resource.path);
      if (!output.startsWith(`${resolve(temporary)}${sep}`))
        throw new Error("Invalid bundled runtime path");
      const bytes = Buffer.from(readAsset(resource.key));
      if (createHash("sha256").update(bytes).digest("hex") !== resource.sha256)
        throw new Error(`Bun runtime asset hash mismatch: ${resource.path}`);
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, bytes);
      await chmod(output, resource.mode ?? 0o644);
    }
    await writeFile(join(temporary, ".zcode-bun-runtime.json"), JSON.stringify({ hash }));
    await mkdir(dirname(directory), { recursive: true });
    try {
      await rename(temporary, directory);
    } catch (error) {
      if (JSON.parse(await readFile(marker, "utf8")).hash !== hash) throw error;
    }
    return directory;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function runBunDistribution({ hash, target, resources, readAsset, tools }) {
  const directory = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "zcode",
    "bun-runtime",
    target,
    hash,
  );
  await materializeBunDistribution({ directory, hash, resources, readAsset });
  const env = { ...process.env, BUN_BE_BUN: "1" };
  for (const [key, path] of Object.entries(tools)) if (!env[key]) env[key] = join(directory, path);
  const argv = [process.execPath, ...resolveBunRuntimeArgs(directory, process.argv.slice(2))];
  // 和官方 GUI 用 Electron 的 Node 模式运行 bundle 同形；避开编译态 Bun 的磁盘插件解析限制。
  // Unix 原位 exec 不留下 launcher 进程，也不改变 shell 看到的 PID 或信号边界。
  if (process.platform !== "win32" && typeof process.execve === "function")
    process.execve(process.execPath, argv, env);
  else {
    const child = spawn(process.execPath, argv.slice(1), { env, stdio: "inherit" });
    const relays = new Map(
      ["SIGTERM", "SIGHUP", "SIGINT"].map((signal) => [signal, () => child.kill(signal)]),
    );
    for (const [signal, relay] of relays) process.on(signal, relay);
    child.on("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.on("exit", (code, signal) => {
      for (const [forwarded, relay] of relays) process.removeListener(forwarded, relay);
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code ?? 1;
    });
  }
}

export function resolveBunRuntimeArgs(directory, incoming) {
  const entry = join(directory, "zcode.cjs");
  const args = incoming[0] === entry ? incoming.slice(1) : incoming;
  // 普通 Node 模式的 workflow owner 传堆旗标和生成入口；只识别这条既有内部约定。
  if (
    args.length === 2 &&
    /^--max-old-space-size=\d+$/u.test(args[0]) &&
    args[1].includes(`${sep}.zcode${sep}workflow-runs${sep}`) &&
    args[1].endsWith(".mjs")
  )
    return args;
  return [entry, ...args];
}
