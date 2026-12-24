/** Monaco with its workers. Imported on demand, because it is most of the application's code. */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";

self.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new CssWorker();
    if (label === "html") return new HtmlWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};

const add = (id: string, extensions: string[], tokens: monaco.languages.IMonarchLanguage, comment: string) => {
  monaco.languages.register({ id, extensions });
  monaco.languages.setMonarchTokensProvider(id, tokens);
  monaco.languages.setLanguageConfiguration(id, {
    comments: { lineComment: comment },
    brackets: [["{", "}"], ["[", "]"], ["(", ")"]],
    autoClosingPairs: [{ open: "{", close: "}" }, { open: "[", close: "]" }, { open: "(", close: ")" }, { open: '"', close: '"', notIn: ["string"] }],
  });
};

// Languages of game engines that Monaco does not know.
add("gdscript", [".gd"], {
  keywords: "if elif else for while match when break continue pass return class class_name extends is in as self super signal func static const enum var breakpoint preload await yield assert void and or not true false null PI TAU INF NAN".split(" "),
  types: "bool int float String StringName NodePath Vector2 Vector2i Vector3 Vector3i Vector4 Rect2 Transform2D Transform3D Basis Quaternion Color Array Dictionary Callable Signal Variant Object Node".split(" "),
  tokenizer: {
    root: [
      [/#.*$/, "comment"],
      [/@\w+/, "annotation"],
      [/[&^]?"""/, "string", "@multiline"],
      [/[&^]?"(?:[^"\\]|\\.)*"|[&^]?'(?:[^'\\]|\\.)*'/, "string"],
      [/[$%][\w/]+/, "variable"],
      [/0x[\da-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?/, "number"],
      [/[A-Za-z_]\w*/, { cases: { "@keywords": "keyword", "@types": "type", "@default": "identifier" } }],
      [/[{}()[\]]/, "@brackets"],
    ],
    multiline: [[/"""/, "string", "@pop"], [/./, "string"]],
  },
}, "#");

add("ini-game", [".tscn", ".tres", ".godot", ".import", ".cfg", ".ini", ".uproject.ini"], {
  tokenizer: {
    root: [
      [/^\s*[;#].*$/, "comment"],
      [/\[[^\]]*\]/, "keyword"],
      [/^[^=\s][^=]*(?==)/, "variable"],
      [/"(?:[^"\\]|\\.)*"/, "string"],
      [/-?\d+(?:\.\d+)?/, "number"],
      [/\b(?:true|false|null|True|False)\b/, "keyword"],
    ],
  },
}, ";");

add("keyvalues", [".vmf", ".vmt", ".vdf", ".res", ".vmdl", ".vmat", ".kv3", ".qc", ".gi"], {
  tokenizer: {
    root: [
      [/\/\/.*$/, "comment"],
      [/<!--.*-->/, "comment"],
      [/^\s*"[^"]*"(?=\s)/, "variable"],
      [/"(?:[^"\\]|\\.)*"/, "string"],
      [/-?\d+(?:\.\d+)?/, "number"],
      [/[$%]?\w+/, "identifier"],
      [/[{}[\]]/, "@brackets"],
    ],
  },
}, "//");

add("shader-game", [".gdshader", ".gdshaderinc", ".shader", ".hlsl", ".cginc", ".usf", ".ush", ".glsl", ".azsl", ".fxc"], {
  keywords: "if else for while do switch case default break continue return discard struct const uniform varying in out inout void true false shader_type render_mode group_uniforms Shader SubShader Pass Properties Tags HLSLPROGRAM CGPROGRAM ENDHLSL ENDCG cbuffer register static".split(" "),
  tokenizer: {
    root: [
      [/\/\/.*$/, "comment"],
      [/\/\*/, "comment", "@comment"],
      [/^\s*#\w+/, "annotation"],
      [/"[^"]*"/, "string"],
      [/\b(?:float|half|int|uint|bool|vec|ivec|mat|double|fixed)[1-4]?(?:x[1-4])?\b|\bsampler\w*\b/, "type"],
      [/\d+(?:\.\d+)?(?:e[+-]?\d+)?[fhu]?/, "number"],
      [/[A-Za-z_]\w*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
    ],
    comment: [[/\*\//, "comment", "@pop"], [/./, "comment"]],
  },
}, "//");

for (const [id, extensions] of [["json", [".uproject", ".uplugin", ".sbproj", ".prefab", ".scene", ".setreg", ".asmdef", ".inputactions"]], ["yaml", [".unity", ".asset", ".meta", ".mat", ".anim", ".controller"]]] as const) monaco.languages.register({ id, extensions: [...extensions] });

const dark = matchMedia("(prefers-color-scheme: dark)");
monaco.editor.defineTheme("common-dark", { base: "vs-dark", inherit: true, rules: [], colors: { "editor.background": "#1b1e23", "editorGutter.background": "#1b1e23" } });
const applyTheme = () => monaco.editor.setTheme(dark.matches ? "common-dark" : "vs");
applyTheme();
dark.addEventListener("change", applyTheme);

export const EDITOR_OPTIONS: monaco.editor.IEditorOptions = { fontSize: 13, minimap: { enabled: false }, scrollBeyondLastLine: false, smoothScrolling: true, renderWhitespace: "selection", padding: { top: 6 }, fixedOverflowWidgets: true };

export { monaco };
