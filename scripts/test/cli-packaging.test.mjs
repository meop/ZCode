import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zcode-cli-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  const dist = join(root, "apps/zcode-cli/packages/cli/dist");
  await mkdir(dist, { recursive: true });
  await copyFile(new URL("../cli.nu", import.meta.url), join(root, "scripts/cli.nu"));
  await writeFile(join(root, "VERSION"), "4.0.0-rc.3\n");
  return { root, dist };
}

function packageBinary(root, args = []) {
  return spawnSync(
    "nu",
    [join(root, "scripts/cli.nu"), "package", "--targets", "linux-x64", ...args],
    {
      encoding: "utf8",
      timeout: 30_000,
    },
  );
}

test("Node and Bun archives coexist with their selected executable bytes and the same command name", async (t) => {
  const { root, dist } = await fixture(t);
  const sources = { "zcode-linux-x64": "node-fixture\n", "zcode-bun-linux-x64": "bun-fixture\n" };
  for (const [name, bytes] of Object.entries(sources)) await writeFile(join(dist, name), bytes);
  for (const [args, suffix, expected] of [
    [[], "", sources["zcode-linux-x64"]],
    [["--runtime", "bun"], "-bun", sources["zcode-bun-linux-x64"]],
  ]) {
    const result = packageBinary(root, args);
    assert.equal(result.status, 0, result.stderr);
    const archive = join(dist, "release", `zcode-cli-4.0.0-rc.3${suffix}-linux-x64.tar.gz`);
    const members = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    assert.equal(members.status, 0, members.stderr);
    assert.equal(members.stdout.trim(), "zcode");
    const extracted = spawnSync("tar", ["-xOzf", archive, "zcode"], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    assert.equal(extracted.stdout, expected);
  }
  assert.equal((await readdir(join(dist, "release"))).length, 2);
  for (const [name, bytes] of Object.entries(sources))
    assert.equal(await readFile(join(dist, name), "utf8"), bytes);
});

test("a missing Bun executable cannot silently package the Node executable", async (t) => {
  const { root, dist } = await fixture(t);
  await writeFile(join(dist, "zcode-linux-x64"), "node-fixture");
  const result = packageBinary(root, ["--runtime", "bun"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no binary at.*zcode-bun-linux-x64/su);
  assert.deepEqual(await readdir(join(dist, "release")), []);
});

test("unknown packaging runtimes fail with a useful diagnostic", async (t) => {
  const { root } = await fixture(t);
  const result = packageBinary(root, ["--runtime", "other"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown runtime.*choose node or bun/su);
});
