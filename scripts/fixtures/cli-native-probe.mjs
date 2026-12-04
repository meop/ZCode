import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const [root, duration] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(`${root}/node_modules/${file}`).href);

const { MarkdownRenderable, SyntaxStyle, getTreeSitterClient } = await load(
  "@mbears/opentui-core/index.js",
);
const { createTestRenderer } = await load("@mbears/opentui-core/testing.js");
const { renderer, renderOnce, captureCharFrame } = await createTestRenderer({
  width: 60,
  height: 12,
});
const style = SyntaxStyle.fromTheme([
  { scope: ["default"], style: { foreground: "#eeeeee" } },
  { scope: ["markup.strong"], style: { bold: true } },
]);
let cycles = 0;
let baseline;
const started = Date.now();
try {
  const markdown = new MarkdownRenderable(renderer, {
    id: "acceptance",
    content: "# Heading\n\nThis is **bold** and `code`.\n",
    syntaxStyle: style,
    conceal: true,
    width: 60,
  });
  renderer.root.add(markdown);
  for (let i = 0; i < 25; i++) {
    await renderOnce();
    await Bun.sleep(20);
  }
  const frame = captureCharFrame();
  assert.ok(frame.includes("Heading") && frame.includes("bold") && frame.includes("code"));
  assert.ok(
    !frame.includes("**") && !frame.includes("`"),
    "Packaged worker did not parse Markdown",
  );
  Bun.gc(true);
  baseline = process.memoryUsage();
  const deadline = Date.now() + Number(duration) * 1000;
  while (Date.now() < deadline) {
    markdown.content = `# Heading\n\nThis is **bold** and \`code\`. ${cycles % 2}\n`;
    await renderOnce();
    cycles++;
    if (cycles % 32 === 0) Bun.gc(true);
    await Bun.sleep(10);
  }
} finally {
  renderer.destroy();
  style.destroy();
  getTreeSitterClient().destroy?.();
}
Bun.gc(true);
const after = process.memoryUsage();
// 固定两份文本反复替换并主动回收；这是宽松的失控增长门禁，不把 RSS 噪声当作泄漏证明。
assert.ok(after.rss - baseline.rss < 128 * 1024 * 1024, "Rendering RSS grew by more than 128 MiB");
console.log(
  JSON.stringify({
    markdown: true,
    cycles,
    elapsedMs: Date.now() - started,
    rssBefore: baseline.rss,
    rssAfter: after.rss,
    heapBefore: baseline.heapUsed,
    heapAfter: after.heapUsed,
  }),
);
process.exit(0);
