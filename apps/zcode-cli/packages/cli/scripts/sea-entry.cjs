"use strict";

const sea = require("node:sea");
const { compileFunction, constants } = require("node:vm");

// MCP 子进程只编译专用宿主；读取未选中的 Agent 源码也会造成每进程重复保留。
const key = process.argv[2] === "__zcode-plugin-host" ? "zcode-plugin-host.cjs" : "zcode-main.cjs";
compileFunction(
  new TextDecoder().decode(sea.getRawAsset(key)).replace(/^#![^\n]*\n/u, ""),
  ["require", "exports", "module", "__filename", "__dirname"],
  { filename: __filename, importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
)(require, exports, module, __filename, __dirname);
