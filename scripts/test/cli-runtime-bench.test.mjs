import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const linux = { skip: process.platform !== "linux" };

async function runFixture(t, { lost = false, localTokens = 40, soak = 0, tokens = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "zcode-bench-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "source");
  await mkdir(home);
  const binary = join(root, "fixture.py");
  const source = await readFile(new URL("../fixtures/bench-cli.py", import.meta.url), "utf8");
  await writeFile(
    binary,
    source
      .replace("LOCAL_TOKENS = 40", "LOCAL_TOKENS = " + localTokens)
      .replace("LOST = False", "LOST = " + (lost ? "True" : "False")),
    { mode: 0o755 },
  );
  const args = [
    fileURLToPath(new URL("../cli-runtime-bench.py", import.meta.url)),
    "--binary",
    "fixture=" + binary,
    "--profile-home",
    home,
    "--rounds",
    "1",
    "--timeout",
    "1",
    "--soak-seconds",
    String(soak),
    "--required-server",
    "fixture",
    "--max-pss-growth-mib",
    "128",
    ...(tokens ? ["--token-comparison"] : []),
  ];
  let result;
  try {
    result = { ...(await exec("python3", args, { timeout: 15_000 })), code: 0 };
  } catch (error) {
    result = error;
  }
  return {
    code: result.code,
    events: result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}

test(
  "live soak exceeds startup timeout and accepts normal shutdown plus token savings",
  linux,
  async (t) => {
    const result = await runFixture(t, { soak: 2, tokens: true });
    assert.equal(result.code, 0);
    const exit = result.events.find((event) => event.kind === "exit");
    assert.ok(exit.observedSeconds >= 2);
    assert.equal(exit.healthyBeforeExit, true);
    assert.equal(exit.memoryPassed, true);
    const comparison = result.events.find((event) => event.kind === "token-comparison");
    assert.equal(comparison.passed, true);
    assert.deepEqual(
      comparison.results.map((entry) => entry.mode),
      ["off", "local"],
    );
    assert.equal(result.events.at(-1).originalProfilesUnchanged, true);
  },
);

test(
  "an MCP that disconnects during the soak cannot pass on historical readiness",
  linux,
  async (t) => {
    const result = await runFixture(t, { soak: 2, lost: true });
    assert.equal(result.code, 1);
    assert.equal(result.events.find((event) => event.kind === "exit").healthyBeforeExit, false);
  },
);

test("live token check fails when local discovery does not reduce input", linux, async (t) => {
  const result = await runFixture(t, { tokens: true, localTokens: 100 });
  assert.equal(result.code, 1);
  assert.equal(result.events.find((event) => event.kind === "token-comparison").passed, false);
});
