import assert from "node:assert/strict";
import test from "node:test";
import { createBunAssetRuntime } from "../scripts/bun-runtime-adapter.mjs";
import {
  materializeBunDistribution,
  resolveBunRuntimeArgs,
} from "../scripts/bun-distribution-runtime.mjs";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Bun asset metadata does not load unrequested assets or accept inherited keys", () => {
  const requests = [];
  const runtime = createBunAssetRuntime(
    { metadata: "meta.json", native: "large.node" },
    {
      standalone: () => true,
      readFile: (path) => {
        requests.push(path);
        return Buffer.from('{"version":1}');
      },
    },
  );
  assert.equal(runtime.isSea(), true);
  assert.deepEqual(requests, []);
  assert.equal(runtime.getAsset("metadata", "utf8"), '{"version":1}');
  assert.deepEqual(requests, ["meta.json"]);
  assert.throws(() => runtime.getRawAsset("toString"), /Unknown embedded/);
  assert.throws(() => runtime.getRawAsset("missing"), /Unknown embedded/);
  assert.deepEqual(requests, ["meta.json"]);
});

test("Bun resource containers preserve UTF-8 BOM bytes", () => {
  const runtime = createBunAssetRuntime(
    { script: { path: "wrapped.bin", offset: 1 } },
    {
      standalone: () => true,
      readFile: () => Buffer.from([0, 0xef, 0xbb, 0xbf, 35]),
    },
  );
  assert.deepEqual([...new Uint8Array(runtime.getRawAsset("script"))], [0xef, 0xbb, 0xbf, 35]);
});

test("Bun self-spawn preserves internal roles and generated workflow entries without reinterpreting prompts", () => {
  const directory = join(tmpdir(), "runtime");
  const entry = join(directory, "zcode.cjs");
  const workflow = join(tmpdir(), "workspace", ".zcode", "workflow-runs", "run.mjs");
  assert.deepEqual(resolveBunRuntimeArgs(directory, [entry, "__zcode-plugin-host", "server.mjs"]), [
    entry,
    "__zcode-plugin-host",
    "server.mjs",
  ]);
  assert.deepEqual(resolveBunRuntimeArgs(directory, ["--max-old-space-size=256", workflow]), [
    "--max-old-space-size=256",
    workflow,
  ]);
  assert.deepEqual(resolveBunRuntimeArgs(directory, ["-p", workflow]), [entry, "-p", workflow]);
  assert.deepEqual(resolveBunRuntimeArgs(directory, ["--max-old-space-size=256", "other.mjs"]), [
    entry,
    "--max-old-space-size=256",
    "other.mjs",
  ]);
});

test("Bun runtime materializes identical bytes once and concurrent first launches converge", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-bun-cache-"));
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0, 255]);
  const resources = [
    {
      key: "fixture",
      path: "packages/fixture.bin",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ];
  const directory = join(root, "runtime");
  try {
    await Promise.all(
      [0, 1].map(() =>
        materializeBunDistribution({ directory, hash: "test", resources, readAsset: () => bytes }),
      ),
    );
    assert.deepEqual(await readFile(join(directory, "packages/fixture.bin")), bytes);
    await materializeBunDistribution({
      directory,
      hash: "test",
      resources,
      readAsset: () => {
        throw new Error("cache read unexpectedly");
      },
    });
    assert.deepEqual(await readdir(root), ["runtime"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Bun extraction rejects corrupt bytes and traversal without publishing a cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-bun-corrupt-"));
  const directory = join(root, "runtime");
  try {
    for (const [path, pattern] of [
      ["file.bin", /hash mismatch/],
      ["../escaped.bin", /Invalid bundled/],
    ]) {
      await assert.rejects(
        materializeBunDistribution({
          directory,
          hash: "test",
          resources: [{ key: "bad", path, sha256: "invalid" }],
          readAsset: () => Buffer.from("bad"),
        }),
        pattern,
      );
      assert.deepEqual(await readdir(root), []);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Bun binary assets preserve exactly the requested bytes of pooled buffers", () => {
  const backing = Buffer.from([91, 1, 0, 255, 2, 92]);
  const runtime = createBunAssetRuntime(
    { native: "native.node" },
    {
      standalone: () => false,
      readFile: () => backing.subarray(1, 5),
    },
  );
  assert.equal(runtime.isSea(), false);
  for (const asset of [runtime.getRawAsset("native"), runtime.getAsset("native")]) {
    assert.ok(asset instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(asset)], [1, 0, 255, 2]);
    new Uint8Array(asset)[0] = 0;
    assert.equal(backing[1], 1);
  }
});
