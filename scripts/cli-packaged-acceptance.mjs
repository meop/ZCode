import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const exec = promisify(execFile);
const binary = resolve(process.argv[2]);
const seconds = Number(process.argv[3] ?? 10);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400, "Invalid soak duration");
const home = process.env.HOME;
assert.ok(
  home && process.env.ZCODE_DATA_BASE_DIR === home,
  "Run through cli-acceptance.mjs for profile isolation",
);
const run = (args, env = process.env, timeout = 60_000) =>
  exec(binary, args, {
    cwd: home,
    env,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
const expected = (await readFile(new URL("../VERSION", import.meta.url), "utf8")).trim();
const version = (await run(["--version"])).stdout.trim();
assert.equal(version, expected);
const doctor = JSON.parse((await run(["doctor", "--json"])).stdout);
const appPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const cliPackage = JSON.parse(
  await readFile(new URL("../apps/zcode-cli/package.json", import.meta.url), "utf8"),
);
assert.equal(doctor.cli.releaseVersion, expected);
assert.equal(doctor.cli.version, expected);
assert.equal(doctor.cli.appVersion, appPackage.version);
assert.equal(doctor.cli.cliVersion, cliPackage.version);
const doctorText = (await run(["doctor", "--no-color"])).stdout;
for (const [label, value] of [
  ["release version", expected],
  ["app version", appPackage.version],
  ["CLI version", cliPackage.version],
]) {
  assert.ok(doctorText.split(/\r?\n/).includes(`${label}: ${value}`));
}
assert.match((await run(["--help"])).stdout, /toolsearch-mode/);
const integrity = JSON.parse((await run(["__zcode-bun-assets-check"])).stdout);
assert.ok(integrity.checked > 0);
assert.deepEqual(integrity.bad, []);
const cache = join(process.env.XDG_CACHE_HOME, "zcode/bun-runtime");
const roots = [];
for (const target of await readdir(cache)) {
  for (const hash of await readdir(join(cache, target))) {
    const candidate = join(cache, target, hash);
    try {
      await readFile(join(candidate, "node_modules/@mbears/opentui-core/index.js"));
      roots.push(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
assert.equal(roots.length, 1, "Expected exactly one isolated extracted distribution");
const fixture = join(home, "acceptance-server.mjs");
await writeFile(
  fixture,
  `import {createInterface} from 'node:readline';
export async function main() {
 const input=createInterface({input:process.stdin});
 for await (const line of input) {
  const request=JSON.parse(line); if(request.id===undefined) continue;
  let result;
  if(request.method==='initialize') result={protocolVersion:request.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'acceptance-fixture',version:'1'}};
  else if(request.method==='tools/list') result={tools:[{name:'acceptance_ping',description:'Offline fixture',inputSchema:{type:'object',properties:{}}}]};
  else if(request.method==='tools/call') result={content:[{type:'text',text:'acceptance-ok'}]};
  else if(request.method==='ping') result={};
  else {process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32601,message:'Unknown method'}})+'\\n');continue;}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');
 }
}
`,
);
const probe = join(home, "native-probe.mjs");
await writeFile(probe, await readFile(new URL("./fixtures/cli-native-probe.mjs", import.meta.url)));
const client = new Client({ name: "packaged-acceptance", version: "1" });
const transport = new StdioClientTransport({
  command: binary,
  args: ["__zcode-plugin-host", fixture],
  env: process.env,
  stderr: "pipe",
});
let mcpTools;
try {
  await client.connect(transport);
  mcpTools = (await client.listTools()).tools.length;
  assert.equal(mcpTools, 1);
  for (let i = 0; i < 5; i++) {
    const response = await client.callTool({ name: "acceptance_ping", arguments: {} });
    assert.equal(response.content[0].text, "acceptance-ok");
  }
} finally {
  await client.close();
}
const result = await run(
  [probe, roots[0], String(seconds)],
  { ...process.env, BUN_BE_BUN: "1" },
  (seconds + 60) * 1000,
);
assert.match(result.stdout, /"markdown":true/);
console.log(
  JSON.stringify({
    version,
    versions: doctor.cli,
    binarySha256: createHash("sha256")
      .update(await readFile(binary))
      .digest("hex"),
    integrity,
    mcpTools,
    native: JSON.parse(result.stdout.trim().split("\n").at(-1)),
  }),
);
