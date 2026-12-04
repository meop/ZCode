#!/usr/bin/env python3
"""Offline CLI fixture for acceptance-runner regression tests."""
import json
import os
import sys
import threading
from pathlib import Path

LOCAL_TOKENS = 40
LOST = False

if '--toolsearch-mode' in sys.argv:
    mode = sys.argv[sys.argv.index('--toolsearch-mode') + 1]
    print(json.dumps({'response': 'OK', 'usage': {'inputTokens': 100 if mode == 'off' else LOCAL_TOKENS}}))
    raise SystemExit(0)

path = Path(os.environ['HOME']) / '.zcode/cli/log/fixture.jsonl'
path.parent.mkdir(parents=True, exist_ok=True)


def event(name):
    with path.open('a') as stream:
        stream.write(json.dumps({'event': name, 'context': {'mcpServerName': 'fixture'}}) + '\n')


event('mcp.server.connected')
if LOST:
    threading.Timer(0.3, lambda: event('mcp.server.closed')).start()
for line in sys.stdin:
    if '/exit' in line:
        break
event('mcp.server.closed')
