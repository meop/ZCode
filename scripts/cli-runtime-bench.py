#!/usr/bin/env python3
"""Linux startup/PSS comparison of standalone executables in disposable profiles."""
import argparse
import collections
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

PROFILE_FILES = (
    ".zcode/v2/credentials.json", ".zcode/v2/credential-secret",
    ".zcode/v2/provider_config.json", ".zcode/v2/setting.json", ".zcode/cli/config.json",
)
REQUIRED_SERVERS = {
    "node_repl", "plugin:documents:documents", "plugin:pdf:pdf",
    "plugin:presentations:presentations", "plugin:spreadsheets:spreadsheets", "plugin:zcode-site:sites",
}


def emit(value):
    print(json.dumps(value), flush=True)


def logs(home):
    connected = set()
    errors = collections.Counter()
    for path in (home / ".zcode/cli/log").glob("*.jsonl"):
        for line in path.read_text().splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("event") == "mcp.server.connected":
                connected.add(event.get("context", {}).get("mcpServerName"))
            if event.get("level") == "error":
                errors[event.get("event", "")] += 1
    return connected, dict(errors)


def memory(root):
    processes = {}
    for path in Path("/proc").iterdir():
        if not path.name.isdigit():
            continue
        try:
            raw = (path / "stat").read_text()
            end = raw.rindex(")")
            processes[int(path.name)] = (int(raw[end + 2:].split()[1]), raw[raw.index("(") + 1:end])
        except (OSError, ValueError):
            pass
    owned = {root}
    while True:
        found = owned | {pid for pid, (parent, _) in processes.items() if parent in owned}
        if found == owned:
            break
        owned = found
    rows = []
    for pid in sorted(owned):
        try:
            row = {"pid": pid, "name": processes[pid][1]}
            for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
                if ":" not in line:
                    continue
                key, value = line.split(":", 1)
                if key in ("Rss", "Pss", "Pss_Anon", "SwapPss"):
                    row[key] = int(value.split()[0])
            rows.append(row)
        except (OSError, KeyError):
            pass
    return {"processes": rows, "totalMiB": {
        key: round(sum(row.get(key, 0) for row in rows) / 1024, 1)
        for key in ("Rss", "Pss", "Pss_Anon", "SwapPss")
    }}


def run_one(label, executable, home, workspace, round_number, soak_seconds, timeout):
    for path in (home / ".zcode/cli/log").glob("*.jsonl"):
        path.unlink()
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("ZCODE_") and key not in ("NODE_OPTIONS", "NODE_ENV", "BUN_BE_BUN", "NODE_PATH")}
    env.update(HOME=str(home), XDG_CACHE_HOME=str(home / ".cache"),
               XDG_CONFIG_HOME=str(home / ".config"), XDG_DATA_HOME=str(home / ".local/share"),
               ZCODE_DATA_BASE_DIR=str(home), ZCODE_STORAGE_DIR=str(home / ".zcode"),
               TERM="xterm-256color", COLORTERM="truecolor")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    started = time.monotonic()
    process = subprocess.Popen([str(executable)], stdin=slave, stdout=slave, stderr=slave,
                               cwd=workspace, env=env, start_new_session=True)
    os.close(slave)
    os.set_blocking(master, False)
    ready_at = None
    next_sample = 10
    screen_bytes = 0

    def drain(wait):
        nonlocal screen_bytes
        if select.select([master], [], [], wait)[0]:
            try:
                screen_bytes += len(os.read(master, 65536))
            except (OSError, BlockingIOError):
                pass

    try:
        while process.poll() is None:
            drain(0.1)
            elapsed = time.monotonic() - started
            if ready_at is None and REQUIRED_SERVERS <= logs(home)[0]:
                ready_at = elapsed
                emit({"kind": "startup", "label": label, "round": round_number,
                      "toolsReadySeconds": round(ready_at, 3), **memory(process.pid)})
            if soak_seconds and elapsed >= next_sample:
                emit({"kind": "memory", "label": label, "round": round_number,
                      "elapsedSeconds": round(elapsed), **memory(process.pid)})
                next_sample += 25
            if ready_at is not None and elapsed >= max(soak_seconds, ready_at):
                break
            if elapsed >= timeout:
                break
        if process.poll() is None:
            os.write(master, b"/exit")
            time.sleep(0.2)
            os.write(master, b"\r")
        deadline = time.monotonic() + 12
        while process.poll() is None and time.monotonic() < deadline:
            drain(0.1)
        _, errors = logs(home)
        emit({"kind": "exit", "label": label, "round": round_number,
              "exitCode": process.poll(), "ready": ready_at is not None,
              "screenBytes": screen_bytes, "errorEvents": errors})
        return process.poll() == 0 and ready_at is not None
    finally:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        if process.poll() is None:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", action="append", required=True, help="label=/absolute/executable")
    parser.add_argument("--profile-home", type=Path, required=True, help="copy credentials/config into temporary profiles")
    parser.add_argument("--rounds", type=int, default=4, help="one cold and subsequent warm launches")
    parser.add_argument("--soak-seconds", type=int, default=0, help="first-round observation duration")
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()
    original = {name: hashlib.sha256((args.profile_home / name).read_bytes()).hexdigest()
                for name in PROFILE_FILES if (args.profile_home / name).exists()}
    labels = []
    successful = True
    try:
        with tempfile.TemporaryDirectory(prefix="zcode-runtime-bench-") as scratch:
            for index, item in enumerate(args.binary):
                label, filename = item.split("=", 1)
                base = Path(scratch) / str(index)
                home = base / "home"
                workspace = base / "workspace"
                workspace.mkdir(parents=True)
                home.mkdir()
                for name in original:
                    target = home / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(args.profile_home / name, target)
                executable = base / "zcode"
                shutil.copy2(Path(filename).resolve(), executable)
                labels.append((label, executable, home, workspace))
            emit({"kind": "environment", "platform": os.uname().sysname,
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat()})
            for number in range(args.rounds):
                for label, executable, home, workspace in (labels if number % 2 == 0 else reversed(labels)):
                    successful &= run_one(label, executable, home, workspace, number,
                                          args.soak_seconds if number == 0 else 0, args.timeout)
    finally:
        unchanged = all(hashlib.sha256((args.profile_home / name).read_bytes()).hexdigest() == digest
                        for name, digest in original.items())
        emit({"kind": "cleanup", "originalProfilesUnchanged": unchanged})
        successful &= unchanged
    return 0 if successful else 1


if __name__ == "__main__":
    raise SystemExit(main())
