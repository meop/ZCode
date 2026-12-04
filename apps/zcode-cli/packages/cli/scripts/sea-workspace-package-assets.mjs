import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

function compiledEntry(value) {
  if (typeof value === "string") {
    if (!value.startsWith("./src/")) return value;
    const path = value.replace(/^\.\/src\//, "./dist/");
    if (/\.d\.[cm]?ts$/.test(path)) return path;
    return path
      .replace(/\.tsx?$/, ".js")
      .replace(/\.mts$/, ".mjs")
      .replace(/\.cts$/, ".cjs");
  }
  if (Array.isArray(value)) return value.map(compiledEntry);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, compiledEntry(entry)]),
    );
  }
  return value;
}

export async function stageSeaPackageAssets({
  packageFiles,
  workspacePackage,
  stagingDirectory,
  assetPrefix,
}) {
  const files = [];
  const assets = {};
  const shippedPaths = new Set(packageFiles.map((file) => file.assetPath));
  for (const file of packageFiles) {
    let sourcePath = file.sourcePath;
    const originalBytes = await readFile(sourcePath);
    let bytes = originalBytes;
    if (workspacePackage && file.assetPath.endsWith("/package.json")) {
      const manifest = JSON.parse(bytes.toString("utf8"));
      // 根 workspace 为开发环境导出 src/*.ts；SEA 仅携带 dist，必须在暂存副本改写入口。
      // 不修改源码 manifest，否则会影响桌面 esbuild 的源码解析路径。
      for (const field of ["exports", "main", "module", "types", "imports"]) {
        if (field in manifest) manifest[field] = compiledEntry(manifest[field]);
      }
      bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    }
    if (/\.[cm]?js$/u.test(file.assetPath)) {
      const source = bytes.toString("utf8");
      // TUI 打包会省略外部 .map；留下尾部引用会让 Bun 在读取 OpenTUI 调用栈时告警。
      // 只改暂存副本，保留随包附带的 map、内联 map 和其它注释，再对最终字节做哈希。
      const staged = source.replace(
        /(^|\r?\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\r\n]+)(?:\r?\n)?$/u,
        (comment, boundary, reference) => {
          if (reference.trim().toLowerCase().startsWith("data:")) return comment;
          try {
            const map = new URL(reference.trim(), `file:///${file.assetPath}`);
            if (
              map.protocol === "file:" &&
              shippedPaths.has(decodeURIComponent(map.pathname.slice(1)))
            )
              return comment;
          } catch {}
          return boundary;
        },
      );
      if (staged !== source) bytes = Buffer.from(staged);
    }
    if (bytes !== originalBytes) {
      sourcePath = resolve(stagingDirectory, file.assetPath);
      await mkdir(dirname(sourcePath), { recursive: true });
      await writeFile(sourcePath, bytes);
    }
    assets[`${assetPrefix}${file.assetPath}`] = sourcePath;
    files.push({
      mode: /\.(?:dll|dylib|node|so)$/i.test(file.assetPath) ? 0o755 : 0o644,
      path: file.assetPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return { files, assets };
}
