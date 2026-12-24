"""Editor operations and bridge for O3DE. The editor runs it through --runpython.

Without COMMON_BRIDGE_TOKEN it handles one request file and exits. With it, it stays connected
until the editor closes. Entities are addressed by path, such as "Level/Player/Camera".
"""

import json
import os
import socket

import azlmbr.bus as bus
import azlmbr.editor as editor
import azlmbr.entity as entity
import azlmbr.legacy.general as general
import azlmbr.math as math

METHODS = ["scene.tree", "object.get", "object.set", "script.eval", "play.control", "editor.op"]


class OperationError(Exception):
    pass


def info(name, *arguments):
    return editor.EditorEntityInfoRequestBus(bus.Event, name, *arguments)


def api(name, *arguments):
    return editor.EditorComponentAPIBus(bus.Broadcast, name, *arguments)


def root_entity():
    return editor.EditorEntityContextRequestBus(bus.Broadcast, "GetCurrentLevelEntityId") if hasattr(editor, "EditorEntityContextRequestBus") else editor.ToolsApplicationRequestBus(bus.Broadcast, "GetCurrentLevelEntityId")


def children(item):
    return list(info("GetChildren", item) or [])


def all_entities():
    return list(entity.SearchBus(bus.Broadcast, "SearchEntities", entity.SearchFilter()) or [])


def name_of(item):
    return info("GetName", item)


def path_of(item):
    parts = []
    while item is not None and item.IsValid():
        parts.append(name_of(item))
        item = info("GetParent", item)
    return "/".join(reversed(parts))


def find(path):
    matches = [item for item in all_entities() if path_of(item) == path or path_of(item).endswith("/" + path) or name_of(item) == path]
    exact = [item for item in matches if path_of(item) == path]
    if len(exact) == 1:
        return exact[0]
    if not matches:
        raise OperationError("There is no entity " + path)
    if len(matches) > 1:
        raise OperationError("Several entities match %s: %s" % (path, ", ".join(path_of(item) for item in matches[:10])))
    return matches[0]


def type_id(name):
    found = api("FindComponentTypeIdsByEntityType", [name], entity.EntityType().Game)
    if not found or found[0].IsNull():
        raise OperationError("There is no component called %s. Use the name shown in the editor, such as Mesh." % name)
    return found[0]


def component(item, name):
    outcome = api("GetComponentOfType", item, type_id(name))
    if not outcome.IsSuccess():
        raise OperationError("%s has no component %s" % (path_of(item), name))
    return outcome.GetValue()


def encode(value):
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if hasattr(value, "x") and hasattr(value, "y"):
        return ", ".join("%g" % getattr(value, axis) for axis in "xyzw" if hasattr(value, axis))
    if hasattr(value, "ToString"):
        return value.ToString()
    return str(value)


def vector(value):
    numbers = [float(part) for part in value.split(",")] if isinstance(value, str) else [float(part) for part in value]
    return math.Vector3(*numbers)


def get_property(item, name):
    if name in ("position", "rotation"):
        import azlmbr.components as components

        if name == "position":
            return components.TransformBus(bus.Event, "GetWorldTranslation", item)
        return components.TransformBus(bus.Event, "GetWorldRotation", item)
    owner, separator, path = name.partition(":")
    if not separator:
        raise OperationError("Write properties as Component:Property|Path, or use position and rotation")
    outcome = api("GetComponentProperty", component(item, owner), path)
    if not outcome.IsSuccess():
        raise OperationError("%s has no property %s" % (owner, path))
    return outcome.GetValue()


def set_property(item, name, value):
    if name in ("position", "rotation"):
        import azlmbr.components as components

        components.TransformBus(bus.Event, "SetWorldTranslation" if name == "position" else "SetWorldRotation", item, vector(value))
        return
    owner, _, path = name.partition(":")
    current = get_property(item, name)
    if hasattr(current, "z") and not isinstance(value, (int, float)):
        value = vector(value)
    outcome = api("SetComponentProperty", component(item, owner), path, value)
    if not outcome.IsSuccess():
        raise OperationError("Could not set %s: %s" % (name, outcome.GetError()))


def describe(item, depth):
    nodes = children(item)
    result = {"path": path_of(item), "components": component_names(item), "position": encode(get_property(item, "position"))}
    if nodes:
        if depth > 1:
            result["children"] = [describe(child, depth - 1) for child in nodes]
        else:
            result["childCount"] = len(nodes)
    return result


def component_names(item):
    components = info("GetComponents", item) or []
    return [api("FindComponentTypeNames", [part.get_property("ComponentType")])[0] if hasattr(part, "get_property") else str(part) for part in components]


def tree(depth):
    return [describe(item, depth) for item in all_entities() if not info("GetParent", item).IsValid()]


def level_name(path):
    # Levels/Arena/Arena.prefab -> Arena
    parts = path.replace("\\", "/").split("/")
    return "/".join(parts[1:-1]) if parts[0].lower() == "levels" and len(parts) > 2 else path


def open_level(path):
    name = level_name(path)
    if general.get_current_level_name() != name and not general.open_level_no_prompt(name):
        raise OperationError("Could not open the level " + path)
    general.idle_wait(1.0)


def apply(operation):
    op = operation["op"]
    target = operation.get("target")
    item = find(target) if target and target != "." else None
    if op == "add":
        parent = item if item is not None else root_entity()
        created = editor.ToolsApplicationRequestBus(bus.Broadcast, "CreateNewEntity", parent)
        if not created.IsValid():
            raise OperationError("The entity could not be created")
        editor.EditorEntityAPIBus(bus.Event, "SetName", created, operation.get("name") or operation.get("type") or "Entity")
        for name in (operation.get("type") or "").split(","):
            if name.strip() and name.strip() != "Entity":
                outcome = api("AddComponentsOfType", created, [type_id(name.strip())])
                if not outcome.IsSuccess():
                    raise OperationError("Could not add %s: %s" % (name.strip(), outcome.GetError()))
        for name, value in (operation.get("properties") or {}).items():
            set_property(created, name, value)
        return
    if item is None:
        raise OperationError("This edit needs a target.")
    if op == "remove":
        editor.ToolsApplicationRequestBus(bus.Broadcast, "DeleteEntityAndAllDescendants", item)
    elif op == "set":
        if operation.get("name"):
            editor.EditorEntityAPIBus(bus.Event, "SetName", item, operation["name"])
        for name, value in (operation.get("properties") or {}).items():
            set_property(item, name, value)
    elif op == "move":
        parent = operation.get("parent")
        editor.EditorEntityAPIBus(bus.Event, "SetParent", item, find(parent) if parent and parent != "." else root_entity())
    else:
        raise OperationError("O3DE does not support the edit %s here. Use engine_script_exec." % op)


def run(request):
    op = request["op"]
    if op == "exec":
        scope = {"general": general, "editor": editor, "entity": entity, "math": math, "bus": bus, "result": None}
        exec(compile(request["code"], "<common>", "exec"), scope)
        return encode(scope["result"])
    if op == "scene_read":
        open_level(request["path"])
        return tree(int(request.get("depth") or 64))
    if op == "scene_edit":
        if request.get("create"):
            name = level_name(request["path"])
            if general.create_level_no_prompt("Prefabs/Default_Level.prefab", name, 1024, 1, False) != 0:
                raise OperationError("The level could not be created")
            general.idle_wait(2.0)
        else:
            open_level(request["path"])
        try:
            for index, operation in enumerate(request["operations"]):
                try:
                    apply(operation)
                except Exception as error:
                    raise OperationError("Operation %d (%s): %s Nothing was saved." % (index, operation["op"], error))
        except OperationError:
            general.open_level_no_prompt(level_name(request["path"]))
            raise
        general.save_level()
        general.idle_wait(1.0)
        return tree(3)
    raise OperationError("Unknown operation")


def message_of(error):
    return str(error) if isinstance(error, OperationError) else "%s: %s" % (type(error).__name__, error)


def call(method, params):
    if method == "scene.tree":
        depth = int(params.get("depth") or 4)
        return describe(find(params["root"]), depth) if params.get("root") else tree(depth)
    if method == "object.get":
        item = find(params["target"])
        names = params.get("properties")
        if not names:
            result = describe(item, 1)
            result["rotation"] = encode(get_property(item, "rotation"))
            return result
        return {name: encode(get_property(item, name)) for name in names}
    if method == "object.set":
        item = find(params["target"])
        for name, value in params["properties"].items():
            set_property(item, name, value)
        return {name: encode(get_property(item, name)) for name in params["properties"]}
    if method == "script.eval":
        return run({"op": "exec", "code": params["code"]})
    if method == "play.control":
        if params.get("action") == "stop":
            general.exit_game_mode()
        else:
            if params.get("scene"):
                open_level(params["scene"])
            general.enter_game_mode()
        return {"playing": params.get("action") != "stop"}
    if method == "editor.op":
        return run(params)
    raise OperationError("Unknown method " + method)


def serve():
    link = socket.create_connection((os.environ.get("COMMON_BRIDGE_HOST", "127.0.0.1"), int(os.environ["COMMON_BRIDGE_PORT"])), timeout=5)

    def send(message):
        link.setblocking(True)
        link.sendall(json.dumps(message).encode("utf-8") + b"\n")
        link.setblocking(False)

    send({"jsonrpc": "2.0", "id": "hello", "method": "hello", "params": {"token": os.environ["COMMON_BRIDGE_TOKEN"], "role": "editor", "engine": "o3de", "methods": METHODS}})
    if os.environ.get("COMMON_SCENE"):
        open_level(os.environ["COMMON_SCENE"])
    if os.environ.get("COMMON_PLAY") == "1":
        general.enter_game_mode()
    buffer = b""
    while True:
        # Gives control back to the editor, so its window stays usable between requests.
        general.idle_wait(0.05)
        try:
            chunk = link.recv(65536)
            if not chunk:
                return
            buffer += chunk
        except BlockingIOError:
            continue
        except OSError:
            return
        while b"\n" in buffer:
            line, buffer = buffer.split(b"\n", 1)
            message = json.loads(line)
            if "method" not in message or "id" not in message:
                continue
            answer = {"jsonrpc": "2.0", "id": message["id"]}
            try:
                answer["result"] = call(message["method"], message.get("params") or {})
            except Exception as error:
                answer["error"] = {"code": -32000, "message": message_of(error)}
            send(answer)


def once():
    answer = {}
    try:
        with open(os.environ["COMMON_REQUEST"], encoding="utf-8") as file:
            answer["value"] = run(json.load(file))
    except Exception as error:
        answer["error"] = message_of(error)
    with open(os.environ["COMMON_RESULT"], "w", encoding="utf-8") as file:
        json.dump(answer, file)
    general.exit_no_prompt()


general.idle_enable(True)
if os.environ.get("COMMON_BRIDGE_TOKEN"):
    serve()
else:
    once()
