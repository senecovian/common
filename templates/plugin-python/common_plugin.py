"""Common's plugin protocol: JSON-RPC 2.0, one message per line, on stdin and stdout.

Needs Python 3.9 or later and no packages. See docs/plugin-protocol.md in Common.
"""

import itertools
import json
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor


class ToolFailure(Exception):
    """An expected problem. The agent sees the code, the message and the hint."""

    def __init__(self, code, message, hint=None):
        super().__init__(message)
        self.error = {"code": code, "message": message, "hint": hint}


class Plugin:
    def __init__(self):
        self._tools = {}
        self._ids = itertools.count(1)
        self._waiting = {}
        self._lock = threading.Lock()
        # Common reads stdout as protocol, so prints go to the log instead.
        self._out = sys.stdout
        sys.stdout = sys.stderr

    def tool(self, id, title, description, input_schema, effects, **options):
        """Decorator. The function gets the input as keyword arguments and returns JSON data."""

        def register(function):
            definition = {"id": id, "title": title, "description": description, "inputSchema": input_schema, "effects": effects, **options}
            self._tools[id] = (definition, function)
            return function

        return register

    def host(self, method, params=None):
        """Asks Common for something, for example host("files.read", {"path": "a.txt"})."""
        id = next(self._ids)
        done = threading.Event()
        slot = {"done": done}
        self._waiting[id] = slot
        self._send({"id": id, "method": "host/" + method, "params": params or {}})
        done.wait()
        if slot.get("error"):
            data = slot["error"].get("data") or {}
            raise ToolFailure(data.get("code", "host_error"), slot["error"]["message"], data.get("hint"))
        return slot.get("result")

    def run(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            for line in sys.stdin:
                if not line.strip():
                    continue
                message = json.loads(line)
                if "method" in message:
                    if message["method"] == "shutdown":
                        self._send({"id": message.get("id"), "result": None})
                        break
                    pool.submit(self._dispatch, message)
                else:
                    slot = self._waiting.pop(message.get("id"), None)
                    if slot:
                        slot.update(result=message.get("result"), error=message.get("error"))
                        slot["done"].set()

    def _send(self, message):
        with self._lock:
            self._out.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
            self._out.flush()

    def _dispatch(self, message):
        id = message.get("id")
        params = message.get("params") or {}
        try:
            if message["method"] == "initialize":
                result = {"tools": [definition for definition, _ in self._tools.values()]}
            elif message["method"] == "tool/call":
                result = self._call(params)
            elif message["method"] == "tool/preview":
                result = None
            elif id is None:
                return
            else:
                self._send({"id": id, "error": {"code": -32601, "message": "Unknown method: " + message["method"]}})
                return
        except Exception as error:
            traceback.print_exc()
            if id is not None:
                self._send({"id": id, "error": {"code": -32603, "message": str(error)}})
            return
        if id is not None:
            self._send({"id": id, "result": result})

    def _call(self, params):
        _, function = self._tools[params["tool"]]
        try:
            return {"ok": True, "data": function(**(params.get("input") or {}))}
        except ToolFailure as failure:
            return {"ok": False, "error": failure.error}
