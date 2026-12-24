"""Project operations for Common. They run in the commandlet and in an open Unreal editor."""

import json
import os
import re

import unreal


class OperationError(Exception):
    pass


def _subsystem(cls):
    return unreal.get_editor_subsystem(cls)


def actors():
    return _subsystem(unreal.EditorActorSubsystem)


def object_path(path):
    """Content/Maps/Main.umap -> /Game/Maps/Main. Paths of the engine pass through."""
    path = path.replace("\\", "/")
    if path.startswith("/"):
        return path
    path = re.sub(r"\.(umap|uasset)$", "", path)
    return "/Game/" + path[len("Content/"):] if path.startswith("Content/") else "/Game/" + path


# -- Values ---------------------------------------------------------------------------------------


def encode(value, depth=0):
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, unreal.Name) or isinstance(value, unreal.Text):
        return str(value)
    if isinstance(value, unreal.EnumBase):
        return value.name
    if isinstance(value, unreal.Actor):
        return value.get_actor_label()
    if isinstance(value, unreal.Object):
        return value.get_path_name()
    if isinstance(value, unreal.StructBase):
        return value.export_text()
    if isinstance(value, unreal.Map):
        return {str(key): encode(item, depth + 1) for key, item in value.items()}
    if hasattr(value, "__iter__") and depth < 4:
        return [encode(item, depth + 1) for item in list(value)[:200]]
    return str(value)


def decode(value, current):
    if isinstance(current, unreal.EnumBase) and isinstance(value, str):
        return getattr(type(current), value.upper())
    if isinstance(current, unreal.StructBase):
        result = current.copy()
        if isinstance(value, str) and value.lstrip().startswith("("):
            result.import_text(value)
            return result
        if isinstance(value, str):
            value = [float(part) for part in value.split(",")]
        if isinstance(value, dict):
            for name, item in value.items():
                result.set_editor_property(name, item)
            return result
        return type(current)(*value)
    if isinstance(value, str) and value.startswith("/"):
        asset = unreal.load_asset(value) or unreal.load_class(None, value)
        if asset is None:
            raise OperationError("There is no asset " + value)
        return asset
    return value


def _owner(actor, name):
    """Resolves "Component.property" or "property" on the actor."""
    if "." not in name:
        return actor, name
    component_name, member = name.split(".", 1)
    for component in actor.get_components_by_class(unreal.ActorComponent):
        if component.get_name() == component_name or component.get_class().get_name() == component_name:
            return component, member
    raise OperationError("%s has no component %s" % (actor.get_actor_label(), component_name))


def get_property(actor, name):
    if name in ("location", "rotation", "scale"):
        return {"location": actor.get_actor_location, "rotation": actor.get_actor_rotation, "scale": actor.get_actor_scale3d}[name]()
    owner, member = _owner(actor, name)
    return owner.get_editor_property(member)


def set_property(actor, name, value):
    if name == "location":
        actor.set_actor_location(decode(value, unreal.Vector()), False, True)
    elif name == "rotation":
        numbers = [float(part) for part in value.split(",")] if isinstance(value, str) else value
        actor.set_actor_rotation(unreal.Rotator(pitch=numbers[0], yaw=numbers[1], roll=numbers[2]), True)
    elif name == "scale":
        actor.set_actor_scale3d(decode(value, unreal.Vector()))
    elif name == "folder":
        actor.set_folder_path(value)
    else:
        owner, member = _owner(actor, name)
        owner.set_editor_property(member, decode(value, owner.get_editor_property(member)))


def rotation_text(rotator):
    return "%g, %g, %g" % (rotator.pitch, rotator.yaw, rotator.roll)


def vector_text(vector):
    return "%g, %g, %g" % (vector.x, vector.y, vector.z)


def describe(actor, children, depth):
    item = {"path": actor.get_actor_label(), "type": actor.get_class().get_name(), "location": vector_text(actor.get_actor_location())}
    rotation = rotation_text(actor.get_actor_rotation())
    if rotation != "0, 0, 0":
        item["rotation"] = rotation
    scale = vector_text(actor.get_actor_scale3d())
    if scale != "1, 1, 1":
        item["scale"] = scale
    folder = str(actor.get_folder_path())
    if folder and folder != "None":
        item["folder"] = folder
    components = actor.get_components_by_class(unreal.ActorComponent)
    item["components"] = ["%s (%s)" % (component.get_name(), component.get_class().get_name()) for component in components]
    for component in components:
        if isinstance(component, unreal.StaticMeshComponent) and component.static_mesh:
            item["mesh"] = component.static_mesh.get_path_name()
            break
    attached = children.get(actor.get_name(), [])
    if attached:
        if depth > 1:
            item["children"] = [describe(child, children, depth - 1) for child in attached]
        else:
            item["childCount"] = len(attached)
    return item


def tree(all_actors, depth):
    children = {}
    roots = []
    for actor in all_actors:
        parent = actor.get_attach_parent_actor()
        if parent:
            children.setdefault(parent.get_name(), []).append(actor)
        else:
            roots.append(actor)
    return [describe(actor, children, depth) for actor in roots]


def find(name, all_actors):
    matches = [actor for actor in all_actors if name in (actor.get_actor_label(), actor.get_name())]
    if not matches:
        raise OperationError("There is no actor " + name)
    if len(matches) > 1:
        raise OperationError("Several actors are called %s. Use one of these names: %s" % (name, ", ".join(actor.get_name() for actor in matches)))
    return matches[0]


def find_class(name):
    if name.startswith("/"):
        # A Blueprint asset path works as well as its generated class.
        path = name if name.endswith("_C") else "%s.%s_C" % (name, name.rsplit("/", 1)[-1])
        found = unreal.load_class(None, path)
    else:
        found = getattr(unreal, name, None)
    if found is None:
        raise OperationError("There is no class %s. Use a Python class name such as StaticMeshActor or a Blueprint path." % name)
    return found


# -- Operations -----------------------------------------------------------------------------------


def load_level(path):
    level = object_path(path)
    if not unreal.EditorAssetLibrary.does_asset_exist(level):
        raise OperationError("There is no level %s. Pass create for a new one." % path)
    world = _subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    if world and world.get_path_name().split(".")[0] == level:
        return level
    if unreal.EditorLoadingAndSavingUtils.get_dirty_map_packages():
        raise OperationError("The open level has unsaved changes. Save it in the editor first.")
    if not _subsystem(unreal.LevelEditorSubsystem).load_level(level):
        raise OperationError("Could not open the level " + path)
    return level


def scene_read(request):
    load_level(request["path"])
    return tree(actors().get_all_level_actors(), int(request.get("depth") or 64))


def scene_edit(request):
    levels = _subsystem(unreal.LevelEditorSubsystem)
    path = object_path(request["path"])
    created = bool(request.get("create"))
    if created:
        if unreal.EditorAssetLibrary.does_asset_exist(path):
            raise OperationError(request["path"] + " already exists")
        if unreal.EditorLoadingAndSavingUtils.get_dirty_map_packages():
            raise OperationError("The open level has unsaved changes. Save it in the editor first.")
        if not levels.new_level(path):
            raise OperationError("Could not create the level")
    else:
        load_level(request["path"])
        if unreal.EditorLoadingAndSavingUtils.get_dirty_map_packages():
            raise OperationError("The level has unsaved changes. Save it in the editor first.")
    try:
        for index, operation in enumerate(request["operations"]):
            try:
                apply(operation)
            except Exception as error:
                raise OperationError("Operation %d (%s): %s Nothing was saved." % (index, operation["op"], error))
    except OperationError:
        # Loading the level again drops the edits that were already applied.
        if created:
            levels.new_level("")
            unreal.EditorAssetLibrary.delete_asset(path)
        else:
            unreal.EditorLoadingAndSavingUtils.load_map(path)
        raise
    if not levels.save_current_level():
        raise OperationError("The level could not be saved")
    return tree(actors().get_all_level_actors(), 3)


def apply(operation):
    editor = actors()
    op = operation["op"]
    everything = editor.get_all_level_actors()
    target_name = operation.get("target")
    target = find(target_name, everything) if target_name and target_name != "." else None
    if op in ("add", "instance"):
        if op == "add":
            actor = editor.spawn_actor_from_class(find_class(operation.get("type") or "Actor"), unreal.Vector(0, 0, 0))
        else:
            source = object_path(operation["source"])
            asset = unreal.load_asset(source)
            if asset is None:
                raise OperationError("There is no asset " + source)
            actor = editor.spawn_actor_from_object(asset, unreal.Vector(0, 0, 0))
        if actor is None:
            raise OperationError("The actor could not be created")
        if operation.get("name"):
            actor.set_actor_label(operation["name"])
        if target:
            rule = unreal.AttachmentRule.KEEP_RELATIVE
            actor.attach_to_actor(target, "", rule, rule, rule, False)
        for name, value in (operation.get("properties") or {}).items():
            set_property(actor, name, value)
        return
    if target is None:
        raise OperationError("This edit needs a target.")
    if op == "remove":
        editor.destroy_actor(target)
    elif op == "set":
        if operation.get("name"):
            target.set_actor_label(operation["name"])
        for name, value in (operation.get("properties") or {}).items():
            set_property(target, name, value)
    elif op == "move":
        parent = operation.get("parent")
        rule = unreal.DetachmentRule.KEEP_WORLD
        target.detach_from_actor(rule, rule, rule)
        if parent and parent != ".":
            keep = unreal.AttachmentRule.KEEP_WORLD
            target.attach_to_actor(find(parent, everything), "", keep, keep, keep, False)
    else:
        raise OperationError("Unreal does not support the edit %s. Put behavior in a C++ or Blueprint class and add that class." % op)


def import_assets(request):
    root = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())
    tasks = []
    for path in request["paths"]:
        task = unreal.AssetImportTask()
        task.filename = os.path.join(root, path)
        folder = os.path.dirname(path.replace("\\", "/"))
        # SourceArt/Props/crate.fbx -> /Game/Props
        task.destination_path = object_path(re.sub(r"^(SourceArt|Content|Raw)/?", "", folder)) if "/" in path else "/Game"
        task.automated = True
        task.replace_existing = True
        task.save = True
        tasks.append(task)
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks(tasks)
    return [{"source": path, "assets": list(task.imported_object_paths)} for path, task in zip(request["paths"], tasks)]


def execute(request):
    scope = {"unreal": unreal, "result": None}
    exec(compile(request["code"], "<common>", "exec"), scope)
    return encode(scope.get("result"))


OPERATIONS = {"scene_read": scene_read, "scene_edit": scene_edit, "import": import_assets, "exec": execute}


def run(request):
    return OPERATIONS[request["op"]](request)


def main():
    """Entry point of the commandlet."""
    answer = {}
    try:
        with open(os.environ["COMMON_REQUEST"], encoding="utf-8") as file:
            answer["value"] = run(json.load(file))
    except Exception as error:
        answer["error"] = str(error) if isinstance(error, OperationError) else "%s: %s" % (type(error).__name__, error)
    with open(os.environ["COMMON_RESULT"], "w", encoding="utf-8") as file:
        json.dump(answer, file)


if __name__ == "__main__":
    main()
