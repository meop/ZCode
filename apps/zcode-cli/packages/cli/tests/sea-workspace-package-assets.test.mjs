import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stageSeaPackageAssets } from "../scripts/sea-workspace-package-assets.mjs";

async function stageFixture(t, contents) {
  const root = await mkdtemp(join(tmpdir(), "zcode-asset-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const packageFiles = [];
  for (const [name, bytes] of Object.entries(contents)) {
    const sourcePath = join(source, name);
    await writeFile(sourcePath, bytes);
    packageFiles.push({ sourcePath, assetPath: `node_modules/fixture/${name}` });
  }
  const result = await stageSeaPackageAssets({
    packageFiles,
    workspacePackage: false,
    stagingDirectory: join(root, "staged"),
    assetPrefix: "fixture/",
  });
  return { ...result, source };
}

test("staged JS drops dangling source-map trailers without changing dependencies or content hashes", async (t) => {
  const code = "export const value = 42;\n//# debugId=keep-me\n";
  const contents = Object.fromEntries(
    ["index.js", "index.mjs", "index.cjs"].map((name) => [
      name,
      `${code}//# sourceMappingURL=${name}.map\n`,
    ]),
  );
  const { assets, files, source } = await stageFixture(t, contents);
  for (const [name, original] of Object.entries(contents)) {
    const assetPath = `node_modules/fixture/${name}`;
    assert.equal(await readFile(assets[`fixture/${assetPath}`], "utf8"), code);
    assert.equal(await readFile(join(source, name), "utf8"), original);
    assert.equal(
      files.find((file) => file.path === assetPath).sha256,
      createHash("sha256").update(code).digest("hex"),
    );
  }
});

test("staging preserves included maps, inline maps and ordinary source-map strings", async (t) => {
  const contents = {
    "mapped.js": "export const x = 1;\n//# sourceMappingURL=mapped.js.map\n",
    "mapped.js.map": '{"version":3,"sources":[],"mappings":""}',
    "inline.mjs": "export const x = 1;\n//# sourceMappingURL=data:application/json;base64,e30=\n",
    "literal.cjs": 'module.exports = "//# sourceMappingURL=missing.map";\n',
  };
  const { assets, source } = await stageFixture(t, contents);
  for (const [name, bytes] of Object.entries(contents)) {
    const path = assets[`fixture/node_modules/fixture/${name}`];
    assert.equal(path, join(source, name));
    assert.equal(await readFile(path, "utf8"), bytes);
  }
});

test("non-JS runtime assets retain exact bytes even with a source-map-like trailer", async (t) => {
  const bytes = Buffer.from([0, 255, ...Buffer.from("\n//# sourceMappingURL=missing.map\n")]);
  const { assets, source } = await stageFixture(t, { "native.node": bytes });
  assert.equal(assets["fixture/node_modules/fixture/native.node"], join(source, "native.node"));
  assert.deepEqual(await readFile(join(source, "native.node")), bytes);
});
