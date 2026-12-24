extends SceneTree
## Headless project operations for Common.
## Usage: godot --headless --path <project> -s ops.gd -- <request.json> <result.json>
## Scenes go through Godot's own loader and saver, so files keep the format of this version.

var _error := ""


func _initialize() -> void:
	var arguments := OS.get_cmdline_user_args()
	var request: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(arguments[0]))
	var value: Variant = null
	match request["op"]:
		"scene_read":
			value = _scene_read(request["path"], int(request.get("depth", 64)))
		"scene_edit":
			value = _scene_edit(request)
		"configure":
			value = _configure(request["settings"])
		"validate":
			value = _validate(request["paths"])
		"exec":
			value = await _exec(request["code"])
		_:
			_error = "Unknown operation"
	var file := FileAccess.open(arguments[1], FileAccess.WRITE)
	file.store_string(JSON.stringify({"error": _error} if _error else {"value": value}))
	file.close()
	quit(1 if _error else 0)


func _fail(message: String) -> Variant:
	if _error.is_empty():
		_error = message
	return null


func _res(path: String) -> String:
	return path if path.contains("://") else "res://" + path


func _encode(value: Variant) -> Variant:
	match typeof(value):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING:
			return value
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(value)
		TYPE_OBJECT:
			if value is Resource:
				return value.resource_path if value.resource_path and not value.resource_path.contains("::") else "<%s>" % value.get_class()
			return "<%s>" % value.get_class() if value else null
	return var_to_str(value)


func _decode(value: Variant, type: int) -> Variant:
	if value is String and type != TYPE_STRING and type != TYPE_STRING_NAME and type != TYPE_NODE_PATH:
		if value.begins_with("res://") or value.begins_with("uid://"):
			var resource := load(value)
			return resource if resource else _fail("Could not load %s" % value)
		var parsed: Variant = str_to_var(value)
		return parsed if parsed != null else value
	if value is float and type == TYPE_INT:
		return int(value)
	return value


func _scene_read(path: String, depth: int) -> Variant:
	var packed := load(_res(path)) as PackedScene
	if packed == null:
		return _fail("%s is not a scene that can be loaded" % path)
	var scene := packed.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
	var out := _describe(scene, scene, depth)
	scene.free()
	return out


func _describe(node: Node, scene: Node, depth: int) -> Dictionary:
	var item := {"path": "." if node == scene else str(scene.get_path_to(node)), "name": str(node.name), "type": node.get_class()}
	if node != scene and node.scene_file_path:
		item["instance"] = node.scene_file_path
	var script: Script = node.get_script()
	if script:
		item["script"] = script.resource_path
	var properties := {}
	for property: Dictionary in node.get_property_list():
		var name: String = property["name"]
		if not (property["usage"] & PROPERTY_USAGE_STORAGE) or name in ["script", "owner", "scene_file_path"] or name.begins_with("metadata/_"):
			continue
		var value: Variant = node.get(name)
		var standard: Variant = script.get_property_default_value(name) if script and (property["usage"] & PROPERTY_USAGE_SCRIPT_VARIABLE) else ClassDB.class_get_property_default_value(node.get_class(), name)
		if value != standard:
			properties[name] = _encode(value)
	if properties:
		item["properties"] = properties
	var groups := node.get_groups().filter(func(group: StringName) -> bool: return not str(group).begins_with("_")).map(func(group: StringName) -> String: return str(group))
	if groups:
		item["groups"] = groups
	var connections := []
	for definition: Dictionary in node.get_signal_list():
		for connection: Dictionary in node.get_signal_connection_list(definition["name"]):
			var target: Object = connection["callable"].get_object()
			if target is Node and (connection["flags"] & CONNECT_PERSIST):
				connections.append({"signal": definition["name"], "to": str(scene.get_path_to(target)), "method": connection["callable"].get_method()})
	if connections:
		item["connections"] = connections
	var children := node.get_children().filter(func(child: Node) -> bool: return child.owner == scene)
	if children:
		if depth > 1:
			item["children"] = children.map(func(child: Node) -> Dictionary: return _describe(child, scene, depth - 1))
		else:
			item["childCount"] = children.size()
	return item


func _create_node(type: String) -> Node:
	if ClassDB.class_exists(type):
		if ClassDB.can_instantiate(type) and ClassDB.is_parent_class(type, "Node"):
			return ClassDB.instantiate(type)
		return _fail("%s is not a node that can be created" % type)
	for definition: Dictionary in ProjectSettings.get_global_class_list():
		if definition["class"] == type:
			var node: Object = load(definition["path"]).new()
			return node if node is Node else _fail("%s is not a node" % type)
	return _fail("There is no class %s" % type)


func _apply(node: Node, properties: Dictionary) -> void:
	for name: String in properties:
		var path := NodePath(name)
		var current: Variant = node.get_indexed(path)
		if current == null and not (name in node) and not name.contains(":") and not name.contains("/"):
			_fail("%s (%s) has no property %s" % [node.name, node.get_class(), name])
			return
		var type := typeof(current)
		for property: Dictionary in node.get_property_list():
			if property["name"] == name:
				type = property["type"]
		node.set_indexed(path, _decode(properties[name], type))


func _scene_edit(request: Dictionary) -> Variant:
	var path := _res(request["path"])
	var scene: Node
	if request.get("create"):
		if ResourceLoader.exists(path):
			return _fail("%s already exists" % path)
		scene = _create_node(request["create"]["type"])
		if scene:
			scene.name = request["create"]["name"]
	else:
		var packed := load(path) as PackedScene
		if packed == null:
			return _fail("%s is not a scene that can be loaded. Pass `create` for a new scene." % path)
		scene = packed.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
	if scene == null:
		return _fail("The scene root could not be created")
	var index := 0
	for operation: Dictionary in request["operations"]:
		_edit(scene, operation)
		if _error:
			_error = "Operation %d (%s): %s. Nothing was saved." % [index, operation["op"], _error]
			scene.free()
			return null
		index += 1
	var result := PackedScene.new()
	var error := result.pack(scene)
	if error == OK:
		DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(path.get_base_dir()))
		error = ResourceSaver.save(result, path)
	var description := _describe(scene, scene, 3)
	scene.free()
	return description if error == OK else _fail("The scene could not be saved: %s" % error_string(error))


func _edit(scene: Node, operation: Dictionary) -> void:
	var target := scene.get_node_or_null(NodePath(str(operation.get("target", "."))))
	if target == null:
		_fail("There is no node %s" % operation.get("target"))
		return
	match operation["op"]:
		"add":
			var node := _create_node(str(operation.get("type", "Node")))
			if node == null:
				return
			node.name = operation.get("name", operation.get("type", "Node"))
			target.add_child(node, true)
			node.owner = scene
			_apply(node, operation.get("properties", {}))
		"instance":
			var packed := load(_res(str(operation.get("source", "")))) as PackedScene
			if packed == null:
				_fail("%s is not a scene" % operation.get("source"))
				return
			var instance := packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
			if operation.get("name"):
				instance.name = operation["name"]
			target.add_child(instance, true)
			instance.owner = scene
			_apply(instance, operation.get("properties", {}))
		"remove":
			if target == scene:
				_fail("The scene root cannot be removed")
				return
			target.get_parent().remove_child(target)
			target.free()
		"set":
			if operation.get("name"):
				target.name = operation["name"]
			_apply(target, operation.get("properties", {}))
		"move":
			var parent := scene.get_node_or_null(NodePath(str(operation.get("parent", "."))))
			if parent == null or target == scene or target.is_ancestor_of(parent):
				_fail("Cannot move %s there" % operation.get("target"))
				return
			_reparent(target, parent, scene)
		"attach_script":
			var script := load(_res(str(operation.get("source", "")))) as Script
			if script == null:
				_fail("%s is not a script that can be loaded" % operation.get("source"))
				return
			target.set_script(script)
			_apply(target, operation.get("properties", {}))
		"connect":
			var receiver := scene.get_node_or_null(NodePath(str(operation.get("receiver", "."))))
			if receiver == null or not target.has_signal(str(operation.get("signal", ""))):
				_fail("Unknown receiver or signal")
				return
			target.connect(operation["signal"], Callable(receiver, operation["method"]), CONNECT_PERSIST)
		_:
			_fail("Unknown edit")


func _reparent(node: Node, parent: Node, scene: Node) -> void:
	var owned: Array[Node] = [node]
	for child in node.find_children("*", "", true, false):
		if child.owner == scene:
			owned.append(child)
	node.get_parent().remove_child(node)
	parent.add_child(node, true)
	# Removing a node from its owner's branch clears the owner, and unowned nodes are not saved.
	for item in owned:
		item.owner = scene


func _configure(settings: Dictionary) -> Variant:
	var previous := {}
	for key: String in settings:
		previous[key] = _encode(ProjectSettings.get_setting(key)) if ProjectSettings.has_setting(key) else null
		if settings[key] == null:
			ProjectSettings.clear(key)
		else:
			ProjectSettings.set_setting(key, _decode(settings[key], typeof(ProjectSettings.get_setting(key))))
	if _error:
		return null
	var error := ProjectSettings.save()
	return {"previous": previous} if error == OK else _fail("The project settings could not be saved: %s" % error_string(error))


func _validate(paths: Array) -> Variant:
	var failed := []
	for path: String in paths:
		var script := ResourceLoader.load(_res(path), "", ResourceLoader.CACHE_MODE_IGNORE) as GDScript
		if script == null or not (script.can_instantiate() or script.is_abstract()):
			failed.append(path)
	return {"checked": paths.size(), "failed": failed}


func _exec(code: String) -> Variant:
	var script := GDScript.new()
	script.source_code = code if code.contains("func run(") else "extends RefCounted\nfunc run(tree: SceneTree) -> Variant:\n" + code.indent("\t") + "\n\treturn null\n"
	if script.reload() != OK:
		return _fail("The code does not compile")
	return _encode(await script.new().run(self))
