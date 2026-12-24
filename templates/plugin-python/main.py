from common_plugin import Plugin, ToolFailure

plugin = Plugin()


@plugin.tool(
    id="__PREFIX___count_words",
    title="Count words",
    description="Count the words and lines of a text file in the project.",
    input_schema={
        "type": "object",
        "properties": {"path": {"type": "string", "minLength": 1, "description": "Path relative to the project."}},
        "required": ["path"],
        "additionalProperties": False,
    },
    effects=["read"],
    requiresProject=True,
)
def count_words(path):
    if not plugin.host("files.exists", {"path": path}):
        raise ToolFailure("not_found", path + " does not exist", "Look for the file with file_list.")
    text = plugin.host("files.read", {"path": path})
    return {"path": path, "words": len(text.split()), "lines": len(text.splitlines())}


if __name__ == "__main__":
    plugin.run()
