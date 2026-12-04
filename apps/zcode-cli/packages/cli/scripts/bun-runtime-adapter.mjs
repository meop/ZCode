import { readFileSync } from "node:fs";

/** Build-only compatibility surface; Node releases keep their real node:sea module. */
export function createBunAssetRuntime(paths, { standalone, readFile = readFileSync }) {
  const read = (key) => {
    if (!Object.hasOwn(paths, key)) throw new Error(`Unknown embedded ZCode asset: ${key}`);
    const entry = paths[key];
    const bytes = readFile(typeof entry === "string" ? entry : entry.path);
    return typeof entry === "string" ? bytes : bytes.subarray(entry.offset);
  };
  return {
    isSea: () => standalone(),
    getAsset(key, encoding) {
      const bytes = read(key);
      return encoding
        ? bytes.toString(encoding)
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    getRawAsset(key) {
      const bytes = read(key);
      // Bun 的虚拟文件只能同步 readFile，不能 open/read；只读所需资产，不给每个 MCP 复制整包。
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}
