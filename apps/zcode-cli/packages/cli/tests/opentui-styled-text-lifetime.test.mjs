import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

test(
  "native styled-text buffers remain live across a Node FFI GC boundary",
  { skip: !!process.versions.bun, timeout: 60000 },
  async () => {
    const code = `
    import { TextBuffer, StyledText, RGBA } from "@mbears/opentui-core";
    const text = TextBuffer.create("unicode");
    const symbols = text.lib.opentui.symbols;
    const native = symbols.textBufferSetStyledText;
    // 裸指针已生成、native 尚未读取时强制 GC；临时 JS 所有者不能在此边界失效。
    symbols.textBufferSetStyledText = (...args) => { globalThis.gc(); return native(...args); };
    const colors = [RGBA.fromHex("#aaff99"), RGBA.fromHex("#f03170")];
    try {
      for (let i = 0; i < 5000; i++) {
        const chunks = Array.from({length:1+i%40}, (_,j) => ({
          text: i+":"+j+" styled 日本語 🐈 "+"x".repeat((i+j)%180)+"\\n",
          fg:colors[j%2],bg:colors[(j+1)%2],attributes:j%8,
          ...(j%3===0?{link:{url:"https://example.invalid/"+i}}:{}),
        }));
        text.setStyledText(new StyledText(chunks));
        if (i%251===0 && text.getPlainText()!==chunks.map(chunk=>chunk.text).join(""))
          throw new Error("Styled text bytes were corrupted across the native call");
        if (i%100===0) await new Promise(resolve=>setImmediate(resolve));
      }
      process.stdout.write("NATIVE_STYLED_TEXT_OK\\n");
    } finally { text.destroy(); }
  `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--expose-gc", "--input-type=module", "--eval", code],
      {
        cwd: new URL("../../../../../", import.meta.url),
        timeout: 55000,
        maxBuffer: 1024 * 1024,
      },
    );
    assert.match(stdout, /NATIVE_STYLED_TEXT_OK/);
  },
);
