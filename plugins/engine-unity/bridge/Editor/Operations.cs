using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.Events;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Events;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

namespace Common.Bridge
{
    using Map = Dictionary<string, object>;

    /// <summary>Project operations. They run in batch mode and in an open editor.</summary>
    public static class Operations
    {
        // -- Batch entry points

        /// <summary>unity -batchmode -quit -executeMethod Common.Bridge.Operations.Batch -commonRequest file -commonResult file</summary>
        public static void Batch()
        {
            Map answer;
            try
            {
                var request = (Map)Json.Parse(File.ReadAllText(Argument("-commonRequest")));
                answer = new Map { ["value"] = Run(request) };
            }
            catch (Exception error)
            {
                answer = new Map { ["error"] = Message(error) };
            }
            File.WriteAllText(Argument("-commonResult"), Json.Write(answer));
        }

        public static void Build()
        {
            var output = Argument("-commonOutput");
            var scenes = EditorBuildSettings.scenes.Where(scene => scene.enabled).Select(scene => scene.path).ToArray();
            if (scenes.Length == 0)
            {
                Debug.LogError("The build has no scenes. Add them to EditorBuildSettings first.");
                EditorApplication.Exit(1);
                return;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(output));
            var options = new BuildPlayerOptions
            {
                scenes = scenes,
                locationPathName = output,
                target = EditorUserBuildSettings.activeBuildTarget,
                targetGroup = BuildPipeline.GetBuildTargetGroup(EditorUserBuildSettings.activeBuildTarget),
                options = Argument("-commonConfiguration") == "release" ? BuildOptions.None : BuildOptions.Development,
            };
            var report = BuildPipeline.BuildPlayer(options);
            Debug.Log("Common build result: " + report.summary.result + ", " + report.summary.totalSize + " bytes");
            EditorApplication.Exit(report.summary.result == BuildResult.Succeeded ? 0 : 1);
        }

        static string Argument(string name)
        {
            var arguments = Environment.GetCommandLineArgs();
            var index = Array.IndexOf(arguments, name);
            return index >= 0 && index + 1 < arguments.Length ? arguments[index + 1] : throw new BridgeException("Missing argument " + name);
        }

        public static string Message(Exception error)
        {
            while (error is System.Reflection.TargetInvocationException && error.InnerException != null) error = error.InnerException;
            return error is BridgeException ? error.Message : error.GetType().Name + ": " + error.Message;
        }

        // -- Operations

        public static object Run(Map request)
        {
            switch ((string)request["op"])
            {
                case "scene_read": return ReadScene((string)request["path"], request.TryGetValue("depth", out var depth) && depth != null ? Convert.ToInt32(depth) : 64);
                case "scene_edit": return EditScene(request);
                case "configure": return Configure((Map)request["settings"]);
                case "inspect": return Inspect();
                case "import": AssetDatabase.Refresh(ImportAssetOptions.ForceUpdate); return null;
            }
            throw new BridgeException("Unknown operation");
        }

        static object Inspect()
        {
            return new Map
            {
                ["productName"] = PlayerSettings.productName,
                ["companyName"] = PlayerSettings.companyName,
                ["version"] = PlayerSettings.bundleVersion,
                ["buildTarget"] = EditorUserBuildSettings.activeBuildTarget.ToString(),
                ["renderPipeline"] = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline ? UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline.GetType().Name : "Built-in",
                ["buildScenes"] = EditorBuildSettings.scenes.Select(scene => new Map { ["path"] = scene.path, ["enabled"] = scene.enabled }).ToList(),
            };
        }

        /// <summary>Keys: "PlayerSettings.productName" for static properties, or "buildScenes" with a list of paths.</summary>
        static object Configure(Map settings)
        {
            var previous = new Map();
            foreach (var pair in settings)
            {
                if (pair.Key == "buildScenes")
                {
                    previous[pair.Key] = EditorBuildSettings.scenes.Select(scene => scene.path).ToList();
                    EditorBuildSettings.scenes = ((List<object>)pair.Value).Select(path => new EditorBuildSettingsScene((string)path, true)).ToArray();
                    continue;
                }
                var dot = pair.Key.LastIndexOf('.');
                var typeName = dot > 0 ? pair.Key.Substring(0, dot) : "PlayerSettings";
                var type = typeof(PlayerSettings).Assembly.GetType("UnityEditor." + typeName.Replace('.', '+')) ?? typeof(Physics).Assembly.GetType("UnityEngine." + typeName) ?? typeof(QualitySettings).Assembly.GetType("UnityEngine." + typeName);
                var property = type?.GetProperty(pair.Key.Substring(dot + 1), System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public);
                if (property == null || !property.CanWrite) throw new BridgeException("There is no writable setting " + pair.Key + ". Use names such as PlayerSettings.productName.");
                previous[pair.Key] = Objects.Encode(property.GetValue(null));
                property.SetValue(null, Objects.Decode(pair.Value, property.PropertyType, null));
            }
            AssetDatabase.SaveAssets();
            return new Map { ["previous"] = previous };
        }

        static T WithScene<T>(string path, Func<Scene, T> work, bool save)
        {
            if (EditorApplication.isPlayingOrWillChangePlaymode) throw new BridgeException("Scenes cannot be edited in play mode. Stop the game first.");
            var scene = SceneManager.GetSceneByPath(path);
            var opened = !scene.isLoaded;
            if (opened)
            {
                if (!File.Exists(path)) throw new BridgeException("There is no scene " + path + ". Pass create for a new one.");
                scene = EditorSceneManager.OpenScene(path, OpenSceneMode.Additive);
            }
            else if (save && scene.isDirty) throw new BridgeException(path + " has unsaved changes in the editor. Save or discard them first.");
            return Finish(scene, path, work, save, opened);
        }

        static T Finish<T>(Scene scene, string path, Func<Scene, T> work, bool save, bool close)
        {
            try
            {
                var result = work(scene);
                if (save && !EditorSceneManager.SaveScene(scene, path)) throw new BridgeException("The scene could not be saved");
                return result;
            }
            catch when (save && !close)
            {
                // Put the scene that the user has open back to its saved state.
                if (SceneManager.sceneCount == 1) EditorSceneManager.OpenScene(path, OpenSceneMode.Single);
                else
                {
                    EditorSceneManager.CloseScene(scene, true);
                    EditorSceneManager.OpenScene(path, OpenSceneMode.Additive);
                }
                throw;
            }
            finally
            {
                if (close && SceneManager.sceneCount > 1) EditorSceneManager.CloseScene(scene, true);
            }
        }

        static object ReadScene(string path, int depth)
        {
            return WithScene(path, scene => (object)scene.GetRootGameObjects().Select(root => Objects.Describe(root, depth, true)).ToList(), false);
        }

        static object EditScene(Map request)
        {
            var path = (string)request["path"];
            var operations = ((List<object>)request["operations"]).Cast<Map>().ToList();
            Func<Scene, object> edit = scene =>
            {
                for (var index = 0; index < operations.Count; index++)
                {
                    try
                    {
                        Apply(scene, operations[index]);
                    }
                    catch (Exception error)
                    {
                        throw new BridgeException("Operation " + index + " (" + operations[index]["op"] + "): " + Message(error) + " Nothing was saved.");
                    }
                }
                EditorSceneManager.MarkSceneDirty(scene);
                return scene.GetRootGameObjects().Select(root => Objects.Describe(root, 3, false)).ToList();
            };
            if (!request.TryGetValue("create", out var create) || create == null) return WithScene(path, edit, true);

            if (File.Exists(path)) throw new BridgeException(path + " already exists");
            if (EditorApplication.isPlayingOrWillChangePlaymode) throw new BridgeException("Scenes cannot be created in play mode. Stop the game first.");
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            // Unity refuses a second scene next to one that was never saved.
            var active = SceneManager.GetActiveScene();
            var untitled = string.IsNullOrEmpty(active.path);
            if (untitled && active.isDirty) throw new BridgeException("The editor has an unsaved new scene. Save or discard it first.");
            var created = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, untitled ? NewSceneMode.Single : NewSceneMode.Additive);
            var root = (Map)create;
            Place(Create((string)root["type"]), (string)root["name"], null, created);
            return Finish(created, path, edit, true, true);
        }

        static GameObject Create(string type)
        {
            if (string.IsNullOrEmpty(type) || type == "GameObject") return new GameObject();
            if (Enum.TryParse<PrimitiveType>(type, out var primitive)) return GameObject.CreatePrimitive(primitive);
            var types = type.Split(',').Select(name => Objects.ComponentType(name.Trim()) ?? throw new BridgeException("There is no component " + name.Trim())).ToArray();
            return new GameObject("", types);
        }

        static void Place(GameObject item, string name, GameObject parent, Scene scene)
        {
            if (!string.IsNullOrEmpty(name)) item.name = name;
            if (item.scene != scene) SceneManager.MoveGameObjectToScene(item, scene);
            if (parent) item.transform.SetParent(parent.transform, false);
        }

        static string Text(Map map, string key)
        {
            return map.TryGetValue(key, out var value) ? value as string : null;
        }

        static void SetAll(GameObject item, Map operation, Scene scene)
        {
            if (!operation.TryGetValue("properties", out var properties) || properties == null) return;
            foreach (var pair in (Map)properties) Objects.Set(item, pair.Key, pair.Value, scene);
        }

        static void Apply(Scene scene, Map operation)
        {
            var path = Text(operation, "target");
            var target = string.IsNullOrEmpty(path) || path == "." || path == "/" ? null : Objects.Find(path, scene);
            var op = (string)operation["op"];
            if (op == "add")
            {
                var item = Create(Text(operation, "type"));
                Place(item, Text(operation, "name") ?? Text(operation, "type") ?? "GameObject", target, scene);
                SetAll(item, operation, scene);
                return;
            }
            if (op == "instance")
            {
                var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(Text(operation, "source")) ?? throw new BridgeException("There is no prefab or model at " + Text(operation, "source"));
                var item = (GameObject)PrefabUtility.InstantiatePrefab(prefab, scene);
                Place(item, Text(operation, "name"), target, scene);
                SetAll(item, operation, scene);
                return;
            }
            if (!target) throw new BridgeException("This edit needs a target");
            switch (op)
            {
                case "remove":
                    Object.DestroyImmediate(target);
                    return;
                case "set":
                    if (Text(operation, "name") != null) target.name = Text(operation, "name");
                    SetAll(target, operation, scene);
                    return;
                case "move":
                    var parent = Text(operation, "parent");
                    target.transform.SetParent(string.IsNullOrEmpty(parent) || parent == "." ? null : Objects.Find(parent, scene).transform, true);
                    return;
                case "attach_script":
                    var source = Text(operation, "source") ?? "";
                    var type = source.EndsWith(".cs") ? AssetDatabase.LoadAssetAtPath<MonoScript>(source)?.GetClass() : Objects.ComponentType(source);
                    if (type == null || !target.AddComponent(type)) throw new BridgeException(source + " has no component class. The class and the file need the same name.");
                    SetAll(target, operation, scene);
                    return;
                case "connect":
                    if (!(Objects.Get(target, Text(operation, "signal")) is UnityEvent unityEvent)) throw new BridgeException("The signal must be a UnityEvent without arguments, such as Button.onClick");
                    var method = Text(operation, "method") ?? "";
                    var dot = method.IndexOf('.');
                    var receiver = Objects.Find(Text(operation, "receiver"), scene).GetComponents<MonoBehaviour>().FirstOrDefault(candidate => candidate && dot > 0 && candidate.GetType().Name == method.Substring(0, dot));
                    if (!receiver) throw new BridgeException("Write the method as Component.Method, on a component of the receiver");
                    UnityEventTools.AddPersistentListener(unityEvent, (UnityAction)Delegate.CreateDelegate(typeof(UnityAction), receiver, method.Substring(dot + 1)));
                    return;
            }
            throw new BridgeException("Unknown edit");
        }
    }
}
