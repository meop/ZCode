import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildCli, resolveBuildOptions, resolveBuildExternal } from "./build.mjs";
import { hostTarget, targetParts } from "./sea-targets.mjs";
import { collectSeaTuiAssets } from "./sea-tui-assets.mjs";
import {
  collectSeaOfficialPluginAssets,
  officialSeaPlugins,
} from "./sea-official-plugin-assets.mjs";
import { collectSeaBundledSkillAssets } from "./sea-bundled-skill-assets.mjs";
import { collectSeaRuntimeToolAssets } from "./sea-runtime-tool-assets.mjs";
import { prepareSeaRuntimeToolAssets } from "./sea-runtime-tool-prepare.mjs";
import { collectSeaPlaywrightAssets } from "./sea-playwright-assets.mjs";
import { collectSeaProviderConfigAssets } from "./sea-provider-config-assets.mjs";

const cliRoot = resolve(import.meta.dirname, "..");
const root = resolve(cliRoot, "../..");
const repositoryRoot = resolve(root, "../..");
export const bunVersion = "1.4.5";

export async function buildBun({ target = hostTarget(), bytecode = true } = {}) {
  const installed = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (installed.error) throw installed.error;
  if (installed.status !== 0 || installed.stdout.trim() !== bunVersion)
    throw new Error(`This experiment requires Bun ${bunVersion}; found ${installed.stdout.trim()}`);
  const { releasePlatform: platform, arch } = targetParts(target);
  const bunTarget = `bun-${platform === "win" ? "windows" : platform}-${arch}`;
  const stage = resolve(cliRoot, "dist", `bun-build-${target}`);
  await mkdir(stage, { recursive: true });
  await buildCli(resolveBuildOptions(["--standalone"]));
  await prepareSeaRuntimeToolAssets({ root: repositoryRoot, target });
  const options = (name) => ({ root, stagingDirectory: resolve(stage, "assets", name), target });
  const sets = await Promise.all([
    collectSeaTuiAssets(options("tui")),
    collectSeaOfficialPluginAssets({ ...options("plugins"), requireRuntime: true }),
    collectSeaBundledSkillAssets(options("skills")),
    collectSeaRuntimeToolAssets({ ...options("tools"), root: repositoryRoot }),
    collectSeaPlaywrightAssets(options("playwright")),
  ]);
  const assets = Object.assign(
    {},
    ...sets.map((set) => set.assets),
    await collectSeaProviderConfigAssets({ root: repositoryRoot }),
  );
  const seaShim = resolve(stage, "non-sea.cjs");
  await writeFile(seaShim, "exports.isSea=()=>false;\n");
  const inject = resolve(stage, "builtin-inject.mjs");
  await writeFile(
    inject,
    `import * as assets from ${JSON.stringify(seaShim)};
const nativeGetBuiltinModule = Reflect.get(process, "getBuiltinModule");
export function __zcodeGetBuiltinModule(id) { return id === "node:sea" ? assets : nativeGetBuiltinModule?.call(process,id); }\n`,
  );
  for (const [input, output] of [
    ["zcode.cjs", "agent.cjs"],
    ["zcode-plugin-host.cjs", "plugin-host.cjs"],
  ]) {
    await build({
      entryPoints: [resolve(cliRoot, "dist", input)],
      outfile: resolve(stage, output),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      minify: true,
      keepNames: true,
      external: resolveBuildExternal(),
      define: { "process.getBuiltinModule": "__zcodeGetBuiltinModule" },
      inject: [inject],
      plugins: [
        {
          name: "bun-embedded-assets",
          setup(builder) {
            builder.onResolve({ filter: /^node:sea$/ }, () => ({ path: seaShim }));
          },
        },
      ],
    });
  }
  const wrapper = resolve(stage, "zcode.cjs");
  await writeFile(
    wrapper,
    'delete process.env.BUN_BE_BUN; if(process.argv[2] === "__zcode-plugin-host") require("./plugin-host.cjs"); else require("./agent.cjs");\n',
  );
  const programFiles = ["zcode.cjs", "agent.cjs", "plugin-host.cjs"];
  const bundledDirectory = resolve(stage, "program");
  // 实测 Bun 再打包可降低运行时内存；保持磁盘模块布局，不附带增加常驻内存的应用 bytecode。
  const bundled = spawnSync(
    "bun",
    [
      "build",
      ...programFiles.map((file) => resolve(stage, file)),
      "--external",
      "*",
      "--target=bun",
      "--format=cjs",
      "--minify",
      "--keep-names",
      "--outdir",
      bundledDirectory,
      "--entry-naming",
      "[name].cjs",
    ],
    { stdio: "inherit" },
  );
  if (bundled.error) throw bundled.error;
  if (bundled.status !== 0) throw new Error(`Bun application bundler exited ${bundled.status}`);
  for (const file of programFiles)
    await copyFile(resolve(bundledDirectory, file), resolve(stage, file));
  for (const file of programFiles) assets[`zcode-program/${file}`] = resolve(stage, file);

  const integrity = {};
  for (const [key, path] of Object.entries(assets))
    integrity[key] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  const resources = new Map();
  const add = (key, path, mode) => {
    const value = { key, path, mode, sha256: integrity[key] };
    if (!value.sha256) throw new Error(`Missing resource ${key}`);
    if (resources.has(path) && resources.get(path).sha256 !== value.sha256)
      throw new Error(`Bun runtime path collision: ${path}`);
    resources.set(path, value);
  };
  for (const f of sets[0].manifest.files) add(`zcode-tui-runtime/${f.path}`, f.path, f.mode);
  for (const plugin of sets[1].manifest.plugins) {
    const rootPath = officialSeaPlugins
      .find((p) => p.name === plugin.name)
      .rootPath.replaceAll("\\", "/");
    for (const f of plugin.files)
      add(
        `zcode-official-plugins/${plugin.marketplace}/${plugin.name}/${plugin.version}/${f.path}`,
        `${rootPath}/${f.path}`,
        f.mode,
      );
  }
  for (const f of sets[2].manifest.files)
    add(`zcode-bundled-skills/${f.path}`, `packages/bundled-skills/${f.path}`, f.mode);
  const tools = {};
  for (const tool of sets[3].manifest.tools) {
    const path = `tools/${tool.id}/${tool.binaryName}`;
    add(`zcode-runtime-tools/${tool.id}/${tool.sha256}/${tool.binaryName}`, path, 0o755);
    tools[
      { bfs: "ZCODE_BFS_BINARY", ripgrep: "ZCODE_RG_BINARY", ugrep: "ZCODE_UGREP_BINARY" }[tool.id]
    ] = path;
  }
  for (const f of sets[4].manifest.files) add(`zcode-playwright-runtime/${f.path}`, f.path, f.mode);
  add("zcode-provider/zcode-builtin.json", "provider/zcode-builtin.json", 0o644);
  for (const file of programFiles) add(`zcode-program/${file}`, file, 0o644);
  const resourceList = [...resources.values()];
  const hash = createHash("sha256")
    .update(JSON.stringify([bunVersion, target, resourceList, tools]))
    .digest("hex");

  const bridge = resolve(stage, "assets.mjs");
  const imports = [];
  const entries = [];
  for (const [index, [key, originalPath]] of Object.entries(assets)
    .sort(([a], [b]) => a.localeCompare(b))
    .entries()) {
    let path = originalPath,
      offset = 0;
    const bytes = await readFile(path);
    // Bun 1.4.5 的 file loader 会剥 UTF-8 BOM；前置容器字节，解包时移除，保留原始内容和校验和。
    if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
      path = resolve(stage, `bom-${index}.bin`);
      await writeFile(path, Buffer.concat([Buffer.from([0]), bytes]));
      offset = 1;
    }
    imports.push(`import asset${index} from ${JSON.stringify(path)} with { type: "file" };`);
    entries.push(`${JSON.stringify(key)}: {path:asset${index},offset:${offset}}`);
  }
  await writeFile(
    bridge,
    `${imports.join("\n")}\nimport {createBunAssetRuntime} from ${JSON.stringify(resolve(import.meta.dirname, "bun-runtime-adapter.mjs"))};
const runtime = createBunAssetRuntime({${entries.join(",\n")}}, {standalone: () => Bun.isStandaloneExecutable});
export const {isSea,getAsset,getRawAsset} = runtime;\n`,
  );

  const entry = resolve(stage, "entry.mjs");
  await writeFile(resolve(stage, "integrity.json"), JSON.stringify(integrity));
  await writeFile(
    entry,
    `import * as runtime from "./assets.mjs";
import {runBunDistribution} from ${JSON.stringify(resolve(import.meta.dirname, "bun-distribution-runtime.mjs"))};
if(process.argv[2] === "__zcode-bun-assets-check") {
    const expected=require("./integrity.json"); const crypto=require("node:crypto");const bad=[];
    for(const [key,hash] of Object.entries(expected)) {try {const actual=crypto.createHash("sha256").update(Buffer.from(runtime.getRawAsset(key))).digest("hex");if(actual!==hash)bad.push({key,hash,actual});}catch(error){bad.push({key,error:error.message});}}
    console.log(JSON.stringify({checked:Object.keys(expected).length,bad}));process.exit(bad.length?1:0);
  } else runBunDistribution({hash:${JSON.stringify(hash)},target:${JSON.stringify(target)},resources:${JSON.stringify(resourceList)},tools:${JSON.stringify(tools)},readAsset:runtime.getRawAsset}).catch(error=>{console.error(error.message);process.exitCode=1;});\n`,
  );
  const outfile = resolve(
    cliRoot,
    "dist",
    `zcode-bun-${target}${platform === "win" ? ".exe" : ""}`,
  );
  const driver = resolve(stage, "compile.mjs");
  await writeFile(
    driver,
    `const result = await Bun.build(${JSON.stringify({
      entrypoints: [entry],
      compile: { target: bunTarget, outfile },
      bytecode,
      target: "bun",
      minify: false,
    })}); if(!result.success) { console.error(result.logs); process.exit(1); }\n`,
  );
  const result = spawnSync("bun", [driver], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Bun compiler exited ${result.status}`);
  console.log(
    `[bun] ${outfile}: ${Object.keys(assets).length} embedded assets, bytecode=${bytecode}`,
  );
  return outfile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const targetIndex = process.argv.indexOf("--target");
  await buildBun({
    target: targetIndex >= 0 ? process.argv[targetIndex + 1] : hostTarget(),
    bytecode: !process.argv.includes("--no-bytecode"),
  });
}
