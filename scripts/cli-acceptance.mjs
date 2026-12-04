import { execFileSync, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

export function isolatedEnv(home, inherited = process.env) {
  // 测试发现插件会重写启动入口；必须在加载模块前隔离所有用户目录，不能只隔离 DB。
  const env = Object.fromEntries(
    Object.entries(inherited).filter(
      ([key]) =>
        !key.startsWith("ZCODE_") &&
        !/TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY/i.test(key) &&
        !/^(NODE_OPTIONS|NODE_PATH|BUN_BE_BUN)$/.test(key),
    ),
  );
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    APPDATA: join(home, "AppData/Roaming"),
    LOCALAPPDATA: join(home, "AppData/Local"),
    ZCODE_DATA_BASE_DIR: home,
    ZCODE_STORAGE_DIR: join(home, ".zcode"),
    PATH: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${inherited.PATH ?? ""}`,
    VITEST_MAX_WORKERS: "2",
    CI: "true",
  };
}

export async function suiteCommand(suite, repoRoot = root) {
  if (!/^[a-z][a-z0-9-]*$/.test(suite.id) || !/^[a-z][a-z0-9-]*$/.test(suite.package))
    throw new Error("Invalid acceptance suite identity");
  const cwd =
    suite.package === "repo" ? repoRoot : join(repoRoot, "apps/zcode-cli/packages", suite.package);
  for (const name of [...(suite.files ?? []), ...(suite.required ?? [])]) {
    if (
      name.includes("..") ||
      !(suite.package === "repo" ? name.startsWith("scripts/test/") : name.startsWith("tests"))
    )
      throw new Error(`Invalid test path: ${name}`);
    await stat(join(cwd, name));
  }
  if (suite.runner === "node-registered") {
    const script = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).scripts.test;
    const [command, ...args] = script.trim().split(/\s+/);
    if (command !== "node" || args.some((arg) => /[;&|<>"'`$]/.test(arg)))
      throw new Error(`Unsupported registered test command for ${suite.id}`);
    for (const file of suite.required ?? []) {
      if (!args.includes(file)) throw new Error(`Required regression is not registered: ${file}`);
    }
    return { cwd, args };
  }
  if (suite.runner === "vitest")
    return {
      cwd,
      args: [
        join(repoRoot, "node_modules/vitest/vitest.mjs"),
        "run",
        "--maxWorkers=2",
        ...suite.files,
      ],
    };
  if (suite.runner !== "node") throw new Error(`Unknown runner: ${suite.runner}`);
  const files = [];
  for (const name of suite.files) {
    if ((await stat(join(cwd, name))).isDirectory()) {
      for (const entry of (await readdir(join(cwd, name))).sort())
        if (entry.endsWith(".test.ts") || entry.endsWith(".test.mjs"))
          files.push(join(name, entry));
    } else files.push(name);
  }
  if (!files.length) throw new Error(`No tests selected: ${suite.id}`);
  return {
    cwd,
    args: [
      "--disable-warning=DEP0205",
      "--import",
      "tsx",
      "--test",
      "--test-concurrency=1",
      ...files,
    ],
  };
}

export async function validateCoverage(manifest, changedTests, repoRoot = root) {
  const selected = [];
  for (const suite of manifest.suites) {
    const command = await suiteCommand(suite, repoRoot);
    const paths =
      suite.runner === "vitest"
        ? suite.files
        : command.args.filter((arg) => /\.(?:test\.(?:ts|mjs)|node-test\.ts)$/.test(arg));
    for (const name of paths) {
      const full = resolve(command.cwd, name);
      selected.push({
        name: relative(repoRoot, full).replaceAll("\\", "/"),
        directory: (await stat(full)).isDirectory(),
      });
    }
  }
  const missing = changedTests.filter(
    (name) =>
      !selected.some(
        (entry) => name === entry.name || (entry.directory && name.startsWith(entry.name + "/")),
      ),
  );
  if (missing.length)
    throw new Error(`Fork regressions missing from acceptance:\n${missing.join("\n")}`);
  return changedTests.length;
}

export async function runStep(command, args, { cwd, env, log, timeoutMs = 600_000 }) {
  const output = createWriteStream(log);
  const child = spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(output, { end: false });
  child.stderr.pipe(output, { end: false });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    } else spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
  }, timeoutMs);
  try {
    return await new Promise((resolveResult, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) =>
        resolveResult({ passed: code === 0 && !timedOut, code, signal, timedOut }),
      );
    });
  } finally {
    clearTimeout(timer);
    await new Promise((done) => output.end(done));
  }
}

async function main() {
  const args = process.argv.slice(2);
  function option(name, fallback) {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    if (!args[index + 1] || args[index + 1].startsWith("--"))
      throw new Error(`Missing ${name} value`);
    return args[index + 1];
  }
  const phase = option("--phase", "behavior");
  if (!["behavior", "packaged", "live"].includes(phase)) throw new Error(`Unknown phase: ${phase}`);
  const soakSeconds = Number(option("--soak-seconds", phase === "live" ? "3600" : "10"));
  if (!Number.isInteger(soakSeconds) || soakSeconds < 1 || soakSeconds > 86400)
    throw new Error("Invalid soak duration");
  const reportDir = resolve(option("--report-dir", join(root, "dist/cli-acceptance")));
  await mkdir(reportDir, { recursive: true });
  const manifest = JSON.parse(await readFile(join(root, "scripts/cli-acceptance.json"), "utf8"));
  if (manifest.version !== 1 || !manifest.suites.length)
    throw new Error("Invalid acceptance manifest");
  if (new Set(manifest.suites.map((s) => s.id)).size !== manifest.suites.length)
    throw new Error("Duplicate suite ids");
  const report = { phase, startedAt: new Date().toISOString(), passed: false, suites: [] };
  const reportPath = join(reportDir, `${phase}.json`);
  const save = () => writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  await save();
  if (phase === "behavior") {
    // 每次移植都对固定上游基线盘点本 fork 的回归用例，不能只靠人工维护列表而漏掉旧修复。
    if (!/^[0-9a-f]{40}$/.test(manifest.upstreamBase))
      throw new Error("Acceptance requires a pinned upstream base");
    const changed = execFileSync(
      "git",
      [
        "diff",
        "--name-only",
        "--diff-filter=ACMR",
        manifest.upstreamBase,
        "HEAD",
        "--",
        "apps/zcode-cli",
        "scripts/test",
      ],
      { cwd: root, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .filter((name) => /\.(?:test\.(?:ts|mjs)|node-test\.ts)$/.test(name));
    report.coveredForkRegressions = await validateCoverage(manifest, changed);
    await save();
  }
  const scratch = await mkdtemp(join(tmpdir(), "zcode-acceptance-"));
  try {
    const suites =
      phase === "behavior"
        ? manifest.suites
        : phase === "live"
          ? [
              {
                id: "live",
                features: [
                  "subscription MCP negotiation",
                  "schema token comparison",
                  "process-tree memory soak",
                ],
              },
            ]
          : [
              {
                id: "packaged",
                features: ["native Markdown", "MCP stdio", "render lifecycle stress"],
              },
            ];
    if (phase === "packaged") {
      const workflow = manifest.suites.find((suite) => suite.id === "workflow");
      if (!workflow) throw new Error("Packaged acceptance requires the workflow regression suite");
      suites.push({ ...workflow, id: "packaged-workflow" });
    }
    for (const suite of suites) {
      const home = join(scratch, suite.id);
      await mkdir(home);
      const record = {
        id: suite.id,
        features: suite.features,
        passed: false,
        log: `${phase}-${suite.id}.log`,
      };
      report.suites.push(record);
      await save();
      const started = Date.now();
      try {
        const bunWorkflow = suite.id === "packaged-workflow";
        if (phase !== "behavior" && !args.includes("--binary"))
          throw new Error(`${phase} checks require --binary`);
        if (phase === "live" && !args.includes("--profile-home"))
          throw new Error(
            "Live checks require --profile-home; credentials are copied, never uploaded",
          );
        const invocation =
          phase === "behavior" || bunWorkflow
            ? await suiteCommand(suite)
            : phase === "live"
              ? {
                  cwd: root,
                  args: [
                    join(root, "scripts/cli-runtime-bench.py"),
                    "--binary",
                    `candidate=${resolve(option("--binary", ""))}`,
                    "--profile-home",
                    resolve(option("--profile-home", "")),
                    "--rounds",
                    "1",
                    "--soak-seconds",
                    String(soakSeconds),
                    "--timeout",
                    "180",
                    "--token-comparison",
                    "--max-pss-growth-mib",
                    option("--max-pss-growth-mib", "128"),
                    ...manifest.liveRequiredServers.flatMap((server) => [
                      "--required-server",
                      server,
                    ]),
                  ],
                }
              : {
                  cwd: scratch,
                  args: [
                    join(root, "scripts/cli-packaged-acceptance.mjs"),
                    resolve(option("--binary", "")),
                    String(soakSeconds),
                  ],
                };
        Object.assign(
          record,
          await runStep(
            phase === "live"
              ? "python3"
              : bunWorkflow
                ? resolve(option("--binary", ""))
                : process.execPath,
            invocation.args,
            {
              cwd: invocation.cwd,
              env: { ...isolatedEnv(home), ...(bunWorkflow ? { BUN_BE_BUN: "1" } : {}) },
              log: join(reportDir, record.log),
              timeoutMs:
                phase === "live"
                  ? (soakSeconds + 900) * 1000
                  : phase === "packaged" && !bunWorkflow
                    ? (soakSeconds + 120) * 1000
                    : 600_000,
            },
          ),
        );
      } catch (error) {
        record.error = error.message;
      }
      record.durationMs = Date.now() - started;
      await save();
      console.log(
        `${record.passed ? "PASS" : "FAIL"} ${suite.id} (${record.durationMs} ms): ${record.log}${record.error ? `: ${record.error}` : ""}`,
      );
    }
    report.passed = report.suites.every((suite) => suite.passed);
  } finally {
    report.finishedAt = new Date().toISOString();
    await save();
    await rm(scratch, { recursive: true, force: true });
  }
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
