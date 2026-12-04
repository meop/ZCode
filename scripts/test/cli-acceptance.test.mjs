import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { isolatedEnv, runStep, suiteCommand, validateCoverage } from "../cli-acceptance.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "acceptance-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("acceptance children cannot inherit real profiles or provider credentials", () => {
  const env = isolatedEnv("isolated", {
    HOME: "real",
    USERPROFILE: "real",
    PATH: "tools",
    ZCODE_DATA_BASE_DIR: "real",
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "real-provider",
    NODE_OPTIONS: "--import credential-loader",
    BUN_BE_BUN: "1",
    OPENAI_API_KEY: "secret",
    ANTHROPIC_AUTH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
  });
  assert.equal(env.HOME, "isolated");
  assert.equal(env.USERPROFILE, "isolated");
  assert.equal(env.ZCODE_DATA_BASE_DIR, "isolated");
  assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.BUN_BE_BUN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test("package and direct CLI test entries protect the original profile before imports", async (t) => {
  const root = await fixture(t);
  const home = join(root, "original-home");
  const sentinel = join(home, ".zcode/plugins/cache/fixture/.mcp.json");
  await mkdir(join(home, ".zcode/plugins/cache/fixture"), { recursive: true });
  await writeFile(sentinel, "installed-launcher");
  const tests = join(root, "apps/zcode-cli/packages/cli/tests");
  await mkdir(tests, { recursive: true });
  const preload = fileURLToPath(new URL("../cli-test-profile.mjs", import.meta.url));
  const entry = join(tests, "profile.test.mjs");
  await writeFile(
    entry,
    `
    import ${JSON.stringify(new URL("../cli-test-profile.mjs", import.meta.url).href)};
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { join } from 'node:path';
    import { homedir } from 'node:os';
    assert.notEqual(homedir(), ${JSON.stringify(home)});
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined);
    const cache = join(homedir(), '.zcode/plugins/cache/fixture');
    mkdirSync(cache, {recursive: true});
    writeFileSync(join(cache, '.mcp.json'), 'test-launcher');
    const childHome = join(homedir(), 'child-profile');
    mkdirSync(childHome);
    const result = execFileSync(process.execPath, [
      '--import', ${JSON.stringify(preload)}, '-e', 'process.stdout.write(require("node:os").homedir())'
    ], {cwd: childHome, env: {...process.env, HOME: childHome, USERPROFILE: childHome}, encoding: 'utf8'});
    assert.equal(result, childHome);
    writeFileSync(${JSON.stringify(join(root, "used-home"))}, homedir());
  `,
  );
  const cli = fileURLToPath(new URL("../../apps/zcode-cli/packages/cli/", import.meta.url));
  const pkg = JSON.parse(await readFile(join(cli, "package.json"), "utf8"));
  assert.match(pkg.scripts.test, /--import \.\.\/\.\.\/\.\.\/\.\.\/scripts\/cli-test-profile\.mjs/);
  assert.match(
    pkg.scripts.coverage,
    /--import \.\.\/\.\.\/\.\.\/\.\.\/scripts\/cli-test-profile\.mjs/,
  );
  assert.match(
    await readFile(join(cli, "tests/cli.unit.test.ts"), "utf8"),
    /^import "\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/scripts\/cli-test-profile\.mjs";/,
  );
  const exec = promisify(execFile);
  const flags = pkg.scripts.test.split(/\s+/).slice(1);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ZCODE_DATA_BASE_DIR: home,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: sentinel,
    OPENAI_API_KEY: "fixture-secret",
  };
  delete env.NODE_TEST_CONTEXT;
  for (const args of [
    [...flags.slice(0, flags.indexOf("--test")), "--test", entry],
    ["--test", entry],
  ]) {
    await exec(process.execPath, args, {
      cwd: cli,
      env,
    });
    assert.equal(await readFile(sentinel, "utf8"), "installed-launcher");
    const usedHome = await readFile(join(root, "used-home"), "utf8");
    await assert.rejects(readFile(join(usedHome, ".zcode/plugins/cache/fixture/.mcp.json")), {
      code: "ENOENT",
    });
  }
});

test("a port cannot silently drop a required regression from its registered command", async (t) => {
  const root = await fixture(t);
  const cwd = join(root, "apps/zcode-cli/packages/cli");
  await mkdir(join(cwd, "tests"), { recursive: true });
  await writeFile(join(cwd, "tests/required.test.ts"), "");
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ scripts: { test: "node --test tests/other.test.ts" } }),
  );
  const suite = {
    id: "cli",
    package: "cli",
    runner: "node-registered",
    required: ["tests/required.test.ts"],
  };
  await assert.rejects(suiteCommand(suite, root), /Required regression is not registered/);
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ scripts: { test: "node --test tests/required.test.ts" } }),
  );
  assert.deepEqual((await suiteCommand(suite, root)).args, ["--test", "tests/required.test.ts"]);
  await assert.rejects(
    validateCoverage(
      { suites: [suite] },
      ["apps/zcode-cli/packages/cli/tests/uncovered.test.ts"],
      root,
    ),
    /Fork regressions missing/,
  );
  await rm(join(cwd, "tests/required.test.ts"));
  await assert.rejects(suiteCommand(suite, root), { code: "ENOENT" });
});

test("failed and timed out suites remain failures and retain their logs", async (t) => {
  const root = await fixture(t);
  const log = join(root, "failed.log");
  const failed = await runStep(
    process.execPath,
    ["-e", "console.error('fixture failed');process.exitCode=7"],
    { cwd: root, env: isolatedEnv(root), log },
  );
  assert.equal(failed.passed, false);
  assert.equal(failed.code, 7);
  assert.match(await readFile(log, "utf8"), /fixture failed/);
  const timedOut = await runStep(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    cwd: root,
    env: isolatedEnv(root),
    log: join(root, "timeout.log"),
    timeoutMs: 100,
  });
  assert.equal(timedOut.passed, false);
  assert.equal(timedOut.timedOut, true);
});

test("live acceptance requires an explicit profile before any account probes run", async (t) => {
  const root = await fixture(t);
  const exec = promisify(execFile);
  await assert.rejects(
    exec(process.execPath, [
      fileURLToPath(new URL("../cli-acceptance.mjs", import.meta.url)),
      "--phase",
      "live",
      "--binary",
      join(root, "absent"),
      "--report-dir",
      root,
    ]),
    { code: 1 },
  );
  const report = JSON.parse(await readFile(join(root, "live.json"), "utf8"));
  assert.equal(report.passed, false);
  assert.match(report.suites[0].error, /require --profile-home/);
});

test("release publication depends on behavioral and packaged checks with retained failure evidence", async () => {
  const workflow = parse(
    await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.build.steps;
  const behavior = steps.findIndex(
    (step) =>
      step.run?.includes("node scripts/cli-acceptance.mjs") && !step.run.includes("--phase"),
  );
  const packaged = steps.findIndex((step) =>
    step.run?.includes("cli-acceptance.mjs --phase packaged"),
  );
  const upload = steps.findIndex((step) => step.with?.name === "zcode-cli-${{ matrix.os }}");
  assert.ok(behavior >= 0 && packaged > behavior && upload > packaged);
  assert.match(
    steps.find((step) => step.with?.name === "cli-acceptance-evidence").if,
    /always\(\)/,
  );
  assert.ok(workflow.jobs.release.needs.includes("build"));
  assert.equal(workflow.jobs.release.if, "needs.version.outputs.release == 'true'");
});
