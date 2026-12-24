"""Common Bridge for the Unreal editor.

Unreal runs init_unreal.py from every folder on its Python path. Common adds this folder through
UE_PYTHONPATH for editors that it starts, so nothing is added to the project.
"""

import base64
import json
import os
import socket
import time

import unreal

import common_ops as ops

METHODS = ["scene.tree", "object.get", "object.set", "object.call", "view.capture", "metrics.get", "script.eval", "play.control", "editor.op"]


class Bridge:
    def __init__(self):
        self.buffer = b""
        self.waiting = []
        self.frame_ms = 0.0
        self.socket = socket.create_connection((os.environ.get("COMMON_BRIDGE_HOST", "127.0.0.1"), int(os.environ["COMMON_BRIDGE_PORT"])), timeout=5)
        self.send({"jsonrpc": "2.0", "id": "hello", "method": "hello", "params": {"token": os.environ["COMMON_BRIDGE_TOKEN"], "role": "editor", "engine": "unreal", "methods": METHODS}})
        self.socket.setblocking(False)
        self.handle = unreal.register_slate_post_tick_callback(self.tick)

    def send(self, message):
        self.socket.setblocking(True)
        try:
            self.socket.sendall(json.dumps(message).encode("utf-8") + b"\n")
        finally:
            self.socket.setblocking(False)

    def close(self):
        unreal.unregister_slate_post_tick_callback(self.handle)
        self.socket.close()

    def tick(self, delta):
        self.frame_ms = self.frame_ms * 0.9 + delta * 100.0
        try:
            while True:
                chunk = self.socket.recv(65536)
                if not chunk:
                    self.close()
                    return
                self.buffer += chunk
        except BlockingIOError:
            pass
        except OSError:
            self.close()
            return
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            message = json.loads(line)
            if "method" in message and "id" in message:
                self.answer(message["id"], lambda: self.call(message["method"], message.get("params") or {}))
        # Answers that need more than one frame are generators.
        for entry in list(self.waiting):
            request_id, generator = entry
            try:
                next(generator)
            except StopIteration as done:
                self.waiting.remove(entry)
                self.send({"jsonrpc": "2.0", "id": request_id, "result": done.value})
            except Exception as error:
                self.waiting.remove(entry)
                self.fail(request_id, error)

    def answer(self, request_id, work):
        try:
            value = work()
        except Exception as error:
            self.fail(request_id, error)
            return
        if hasattr(value, "send"):
            self.waiting.append((request_id, value))
        else:
            self.send({"jsonrpc": "2.0", "id": request_id, "result": value})

    def fail(self, request_id, error):
        text = str(error) if isinstance(error, ops.OperationError) else "%s: %s" % (type(error).__name__, error)
        self.send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32000, "message": text}})

    # -- Requests

    def world_actors(self):
        world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world()
        if world:
            return list(unreal.GameplayStatics.get_all_actors_of_class(world, unreal.Actor))
        return list(ops.actors().get_all_level_actors())

    def call(self, method, params):
        if method == "scene.tree":
            found = self.world_actors()
            depth = int(params.get("depth") or 4)
            if params.get("root"):
                children = {}
                for actor in found:
                    parent = actor.get_attach_parent_actor()
                    if parent:
                        children.setdefault(parent.get_name(), []).append(actor)
                return ops.describe(ops.find(params["root"], found), children, depth)
            return ops.tree(found, depth)
        if method.startswith("object."):
            actor = ops.find(params["target"], self.world_actors())
            if method == "object.get":
                names = params.get("properties") or ["location", "rotation", "scale"]
                return {name: ops.encode(ops.get_property(actor, name)) for name in names}
            if method == "object.set":
                for name, value in params["properties"].items():
                    ops.set_property(actor, name, value)
                return {name: ops.encode(ops.get_property(actor, name)) for name in params["properties"]}
            owner, member = ops._owner(actor, params["method"])
            return ops.encode(owner.call_method(member, tuple(params.get("args") or ())))
        if method == "view.capture":
            return self.capture(int(params.get("maxWidth") or 1024))
        if method == "metrics.get":
            return {"frameMs": round(self.frame_ms, 2), "fps": round(1000.0 / self.frame_ms, 1) if self.frame_ms else 0, "actors": len(self.world_actors()), "note": "Measured in the editor. A packaged game is usually faster."}
        if method == "script.eval":
            return ops.execute(params)
        if method == "play.control":
            return self.play(params)
        if method == "editor.op":
            return ops.run(params)
        raise ops.OperationError("Unknown method " + method)

    def play(self, params):
        levels = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
        if params.get("action") == "stop":
            levels.editor_request_end_play()
        else:
            if params.get("scene"):
                ops.load_level(params["scene"])
            levels.editor_request_begin_play()
        return {"playing": params.get("action") != "stop"}

    def capture(self, width):
        folder = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir())
        name = os.path.join(folder, "Common", "capture-%d.png" % time.time_ns())
        os.makedirs(os.path.dirname(name), exist_ok=True)
        unreal.AutomationLibrary.take_high_res_screenshot(width, width * 9 // 16, name)
        deadline = time.monotonic() + 15
        size = -1
        while True:
            yield
            current = os.path.getsize(name) if os.path.exists(name) else -1
            # The file is complete when it no longer grows.
            if current > 0 and current == size:
                break
            size = current
            if time.monotonic() > deadline:
                raise ops.OperationError("The viewport did not render. Make sure that a level viewport is visible in the editor.")
        with open(name, "rb") as file:
            data = file.read()
        os.remove(name)
        return {"image": {"mimeType": "image/png", "data": base64.b64encode(data).decode("ascii")}, "viewport": {"width": width, "height": width * 9 // 16}}


# Commandlets do not get a token, so this only runs in a full editor.
if os.environ.get("COMMON_BRIDGE_TOKEN"):
    try:
        common_bridge = Bridge()
    except OSError as error:
        unreal.log_warning("Common Bridge could not connect: %s" % error)
