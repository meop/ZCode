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
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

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

test("parser worker bridges parentPort even when a Web Worker postMessage exists", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zcode-parser-transport-"));
  const require = createRequire(import.meta.url);
  const core = dirname(require.resolve("@mbears/opentui-core"));
  const worker = new Worker(
    `
    const {parentPort, workerData} = require("node:worker_threads");
    globalThis.postMessage = () => {};
    import(require("node:url").pathToFileURL(workerData.entry).href)
      .then(() => parentPort.postMessage({type:"READY"}));
  `,
    { eval: true, workerData: { entry: join(core, "parser.worker.js") } },
  );
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Parser transport did not answer INIT/highlight")),
        3000,
      );
      worker.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      worker.on("message", (message) => {
        if (message.type === "READY") worker.postMessage({ type: "INIT", dataPath: directory });
        if (message.type === "INIT_RESPONSE") {
          if (message.error) {
            clearTimeout(timer);
            reject(new Error(message.error));
            return;
          }
          for (const kind of ["markdown_inline", "markdown"])
            worker.postMessage({
              type: "ADD_FILETYPE_PARSER",
              filetypeParser: {
                filetype: kind,
                wasm: join(core, "assets", kind, `tree-sitter-${kind}.wasm`),
                queries: {
                  highlights: [join(core, "assets", kind, "highlights.scm")],
                  ...(kind === "markdown"
                    ? { injections: [join(core, "assets", kind, "injections.scm")] }
                    : {}),
                },
                ...(kind === "markdown"
                  ? { injectionMapping: { nodeTypes: { inline: "markdown_inline" } } }
                  : {}),
              },
            });
          worker.postMessage({
            type: "ONESHOT_HIGHLIGHT",
            filetype: "markdown",
            content: "# Heading\n\n**bold** and `code`\n",
            messageId: "regression",
          });
        }
        if (message.type === "ONESHOT_HIGHLIGHT_RESPONSE") {
          clearTimeout(timer);
          resolve(message);
        }
      });
    });
    assert.equal(result.error, undefined);
    assert.equal(result.hasParser, true);
    const scopes = result.highlights.map((highlight) => highlight[2]);
    for (const scope of ["markup.heading.1", "markup.strong", "markup.raw", "conceal"])
      assert.ok(scopes.includes(scope), scope);
  } finally {
    await worker.terminate();
    await rm(directory, { recursive: true, force: true });
  }
});
