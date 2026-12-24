extends SceneTree
## Common Bridge for Godot. Started with "godot --path <project> -s bridge.gd", so the project
## itself stays untouched and exported games contain nothing from Common.

const METHODS := ["scene.tree", "object.get", "object.set", "object.call", "view.capture", "input.send", "metrics.get", "script.eval"]

var _peer := StreamPeerTCP.new()
var _buffer := PackedByteArray()
var _started := false
var _greeted := false


func _process(_delta: float) -> bool:
	if not _started:
		_started = true
		_open_scene()
		var port := OS.get_environment("COMMON_BRIDGE_PORT").to_int()
		if port > 0:
			_peer.connect_to_host(OS.get_environment("COMMON_BRIDGE_HOST"), port)
	_poll()
	return false


func _open_scene() -> void:
	var scene := OS.get_environment("COMMON_SCENE")
	if scene.is_empty():
		scene = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if scene.is_empty():
		push_error("The project has no main scene")
		quit(1)
		return
	var error := change_scene_to_file(scene)
	if error != OK:
		push_error("Could not open %s: %s" % [scene, error_string(error)])
		quit(1)


func _poll() -> void:
	_peer.poll()
	if _peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		return
	if not _greeted:
		_greeted = true
		_peer.set_no_delay(true)
		_send({"jsonrpc": "2.0", "id": "hello", "method": "hello", "params": {"token": OS.get_environment("COMMON_BRIDGE_TOKEN"), "role": "game", "engine": "godot", "methods": METHODS}})
	var available := _peer.get_available_bytes()
	if available > 0:
		var chunk := _peer.get_data(available)
		if chunk[0] == OK:
			_buffer.append_array(chunk[1])
	var newline := _buffer.find(10)
	while newline >= 0:
		var line := _buffer.slice(0, newline).get_string_from_utf8()
		_buffer = _buffer.slice(newline + 1)
		var message: Variant = JSON.parse_string(line)
		if message is Dictionary and message.has("method") and message.has("id"):
			_answer(message)
		newline = _buffer.find(10)


func _send(message: Dictionary) -> void:
	_peer.put_data((JSON.stringify(message) + "\n").to_utf8_buffer())


func _answer(message: Dictionary) -> void:
	var params: Dictionary = message.get("params") if message.get("params") is Dictionary else {}
	var result: Dictionary = await _handle(message["method"], params)
	if result.has("error"):
		_send({"jsonrpc": "2.0", "id": int(message["id"]), "error": {"code": -32000, "message": result["error"]}})
	else:
		_send({"jsonrpc": "2.0", "id": int(message["id"]), "result": result["value"]})


func _handle(method: String, params: Dictionary) -> Dictionary:
	match method:
		"scene.tree":
			var start: Node = _find(params["root"]) if params.get("root") else root
			if start == null:
				return {"error": "No object at %s" % params["root"]}
			return {"value": _describe(start, int(params.get("depth", 4)))}
		"object.get":
			return _with_target(params, func(node: Node) -> Dictionary: return {"value": _properties(node, params.get("properties", []))})
		"object.set":
			return _with_target(params, func(node: Node) -> Dictionary: return _set_properties(node, params["properties"]))
		"object.call":
			return _with_target(params, func(node: Node) -> Dictionary: return _call(node, params))
		"view.capture":
			return await _capture(int(params.get("maxWidth", 1024)))
		"input.send":
			return await _input(params.get("events", []))
		"metrics.get":
			return {"value": _metrics()}
		"script.eval":
			return await _eval(str(params.get("code", "")))
	return {"error": "Unknown method %s" % method}


func _find(path: Variant) -> Node:
	return root.get_node_or_null(NodePath(str(path).trim_prefix("/root/"))) if str(path) != "/root" else root


func _with_target(params: Dictionary, work: Callable) -> Dictionary:
	var node := _find(params.get("target", ""))
	if node == null:
		return {"error": "No object at %s. Read the tree again: it may have been removed." % params.get("target", "")}
	return work.call(node)


func _describe(node: Node, depth: int) -> Dictionary:
	var item := {"path": str(node.get_path()), "type": node.get_class()}
	var script: Script = node.get_script()
	if script and script != get_script():
		item["script"] = script.resource_path
	if node is CanvasItem or node is Node3D:
		item["visible"] = node.is_visible_in_tree()
	if node.get_child_count() > 0:
		if depth > 0:
			item["children"] = node.get_children().map(func(child: Node) -> Dictionary: return _describe(child, depth - 1))
		else:
			item["childCount"] = node.get_child_count()
	return item


func _encode(value: Variant) -> Variant:
	match typeof(value):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING:
			return value
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(value)
		TYPE_OBJECT:
			if not is_instance_valid(value):
				return null
			if value is Node:
				return {"node": str(value.get_path()) if value.is_inside_tree() else value.name}
			if value is Resource:
				return {"resource": value.resource_path, "type": value.get_class()}
			return {"object": value.get_class()}
		TYPE_ARRAY:
			return value.slice(0, 200).map(_encode)
		TYPE_DICTIONARY:
			var out := {}
			for key: Variant in value:
				out[str(key)] = _encode(value[key])
			return out
	return var_to_str(value)


func _decode(value: Variant, type: int) -> Variant:
	if value is String and type != TYPE_STRING and type != TYPE_STRING_NAME and type != TYPE_NODE_PATH:
		if value.begins_with("res://") or value.begins_with("uid://"):
			return load(value)
		var parsed: Variant = str_to_var(value)
		return parsed if parsed != null else value
	if value is float and type == TYPE_INT:
		return int(value)
	return value


func _properties(node: Node, wanted: Array) -> Dictionary:
	var out := {}
	for property: Dictionary in node.get_property_list():
		var name: String = property["name"]
		if wanted.is_empty():
			if not (property["usage"] & (PROPERTY_USAGE_STORAGE | PROPERTY_USAGE_SCRIPT_VARIABLE)):
				continue
			if not (property["usage"] & PROPERTY_USAGE_SCRIPT_VARIABLE) and node.get(name) == ClassDB.class_get_property_default_value(node.get_class(), name):
				continue
		elif not wanted.has(name):
			continue
		out[name] = _encode(node.get(name))
	for name: Variant in wanted:
		# Sub-properties such as "position:x" are not in the property list.
		if not out.has(name):
			out[name] = _encode(node.get_indexed(NodePath(str(name))))
	return out


func _set_properties(node: Node, values: Dictionary) -> Dictionary:
	for name: String in values:
		var path := NodePath(name)
		var current: Variant = node.get_indexed(path)
		if current == null and not (name in node):
			return {"error": "%s has no property %s" % [node.get_class(), name]}
		node.set_indexed(path, _decode(values[name], typeof(current)))
	return {"value": _properties(node, values.keys())}


func _call(node: Node, params: Dictionary) -> Dictionary:
	var method: String = params.get("method", "")
	if not node.has_method(method):
		return {"error": "%s has no method %s" % [node.get_class(), method]}
	var arguments: Array = params.get("args", [])
	var types := []
	for info: Dictionary in node.get_method_list():
		if info["name"] == method:
			types = info["args"].map(func(argument: Dictionary) -> int: return argument["type"])
	for index in arguments.size():
		arguments[index] = _decode(arguments[index], types[index] if index < types.size() else TYPE_NIL)
	return {"value": _encode(node.callv(method, arguments))}


func _capture(max_width: int) -> Dictionary:
	if DisplayServer.get_name() == "headless":
		return {"error": "The game runs headless, so there is no picture. Start it with a window."}
	await RenderingServer.frame_post_draw
	var image := root.get_texture().get_image()
	if image == null or image.is_empty():
		return {"error": "The viewport has no picture yet"}
	var size := image.get_size()
	if max_width > 0 and size.x > max_width:
		image.resize(max_width, int(float(size.y) * max_width / size.x), Image.INTERPOLATE_BILINEAR)
	return {"value": {"image": {"mimeType": "image/png", "data": Marshalls.raw_to_base64(image.save_png_to_buffer())}, "viewport": {"width": size.x, "height": size.y}}}


func _wait(milliseconds: float) -> void:
	await create_timer(maxf(milliseconds, 1.0) / 1000.0, true, false, true).timeout


func _press(event: InputEvent, info: Dictionary) -> void:
	if info.has("pressed"):
		event.pressed = info["pressed"]
		Input.parse_input_event(event)
		return
	event.pressed = true
	Input.parse_input_event(event)
	await _wait(info.get("durationMs", 60))
	var release: InputEvent = event.duplicate()
	release.pressed = false
	Input.parse_input_event(release)


func _input(events: Array) -> Dictionary:
	var count := 0
	for info: Dictionary in events:
		match info.get("type"):
			"wait":
				await _wait(info.get("durationMs", 100))
			"key":
				var code := OS.find_keycode_from_string(str(info.get("key", "")))
				if code == KEY_NONE:
					return {"error": "Unknown key %s" % info.get("key", "")}
				var key := InputEventKey.new()
				key.keycode = code
				key.physical_keycode = code
				await _press(key, info)
			"text":
				for character in str(info.get("text", "")):
					var typed := InputEventKey.new()
					typed.unicode = character.unicode_at(0)
					await _press(typed, {"durationMs": 10})
			"action":
				if not InputMap.has_action(str(info.get("action", ""))):
					return {"error": "The project has no input action %s" % info.get("action", "")}
				var action := InputEventAction.new()
				action.action = info["action"]
				action.strength = 1.0
				await _press(action, info)
			"mouse_move":
				var motion := InputEventMouseMotion.new()
				motion.position = Vector2(info.get("x", 0), info.get("y", 0))
				motion.global_position = motion.position
				motion.relative = motion.position - root.get_mouse_position()
				Input.parse_input_event(motion)
			"mouse_button":
				var click := InputEventMouseButton.new()
				click.button_index = {"left": MOUSE_BUTTON_LEFT, "right": MOUSE_BUTTON_RIGHT, "middle": MOUSE_BUTTON_MIDDLE}[info.get("button", "left")]
				click.position = Vector2(info.get("x", 0), info.get("y", 0))
				click.global_position = click.position
				await _press(click, info)
		count += 1
		await process_frame
	return {"value": {"sent": count}}


func _metrics() -> Dictionary:
	var megabyte := 1048576.0
	return {
		"fps": Performance.get_monitor(Performance.TIME_FPS),
		"frameMs": Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0,
		"physicsMs": Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS) * 1000.0,
		"memoryMb": Performance.get_monitor(Performance.MEMORY_STATIC) / megabyte,
		"videoMemoryMb": Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED) / megabyte,
		"drawCalls": Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME),
		"primitives": Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME),
		"objects": Performance.get_monitor(Performance.OBJECT_COUNT),
		"nodes": Performance.get_monitor(Performance.OBJECT_NODE_COUNT),
		"orphanNodes": Performance.get_monitor(Performance.OBJECT_ORPHAN_NODE_COUNT),
	}


func _eval(code: String) -> Dictionary:
	var script := GDScript.new()
	var body := code if code.contains("\n") or code.strip_edges().begins_with("return") else "return " + code
	script.source_code = "extends RefCounted\nfunc run(tree: SceneTree, root: Window, scene: Node) -> Variant:\n" + body.indent("\t") + "\n\treturn null\n"
	if script.reload() != OK:
		# Statements such as "x = 1" cannot follow "return".
		script = GDScript.new()
		script.source_code = "extends RefCounted\nfunc run(tree: SceneTree, root: Window, scene: Node) -> Variant:\n" + code.indent("\t") + "\n\treturn null\n"
		if script.reload() != OK:
			return {"error": "The code does not compile. The log has the parser message."}
	var runner: Object = script.new()
	return {"value": _encode(await runner.run(self, root, current_scene))}
