using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Profiling;

namespace Common.Bridge
{
    using Map = Dictionary<string, object>;

    /// <summary>
    /// Connects the editor to Common. It does nothing unless Common started the editor, because the
    /// address and token come from the environment. Unity reloads this class after each compilation,
    /// and it then connects again.
    /// </summary>
    [InitializeOnLoad]
    public static class Connection
    {
        /// <summary>Set by the input assembly when the project has the Input System package.</summary>
        public static Func<List<object>, Task<object>> SendInput;

        static readonly ConcurrentQueue<string> Incoming = new ConcurrentQueue<string>();
        static readonly List<string> Methods = new List<string> { "scene.tree", "object.get", "object.set", "object.call", "view.capture", "input.send", "metrics.get", "play.control", "editor.op", "compile.status" };
        static TcpClient client;
        static StreamWriter writer;

        static Connection()
        {
            CompilationPipeline.compilationStarted += _ => SessionState.SetString("Common.Compiler", "");
            CompilationPipeline.assemblyCompilationFinished += (_, messages) =>
            {
                var lines = messages.Where(message => message.type == CompilerMessageType.Error).Select(message => message.message);
                SessionState.SetString("Common.Compiler", SessionState.GetString("Common.Compiler", "") + string.Concat(lines.Select(line => line + "\n")));
            };
            if (Application.isBatchMode || string.IsNullOrEmpty(Environment.GetEnvironmentVariable("COMMON_BRIDGE_TOKEN"))) return;
            EditorApplication.update += Pump;
            AssemblyReloadEvents.beforeAssemblyReload += () => client?.Close();
            EditorApplication.delayCall += Connect;
            if (Environment.GetEnvironmentVariable("COMMON_PLAY") == "1" && !SessionState.GetBool("Common.Played", false))
            {
                SessionState.SetBool("Common.Played", true);
                EditorApplication.delayCall += Play;
            }
        }

        static void Connect()
        {
            try
            {
                client = new TcpClient { NoDelay = true };
                client.Connect(Environment.GetEnvironmentVariable("COMMON_BRIDGE_HOST") ?? "127.0.0.1", int.Parse(Environment.GetEnvironmentVariable("COMMON_BRIDGE_PORT")));
                var stream = client.GetStream();
                writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
                writer.WriteLine(Json.Write(new Map { ["jsonrpc"] = "2.0", ["id"] = "hello", ["method"] = "hello", ["params"] = new Map { ["token"] = Environment.GetEnvironmentVariable("COMMON_BRIDGE_TOKEN"), ["role"] = "editor", ["engine"] = "unity", ["methods"] = Methods } }));
                var reader = new StreamReader(stream, Encoding.UTF8);
                new Thread(() => Read(reader)) { IsBackground = true, Name = "Common Bridge" }.Start();
            }
            catch (Exception error)
            {
                Debug.LogWarning("Common Bridge could not connect: " + error.Message);
            }
        }

        static void Read(StreamReader reader)
        {
            try
            {
                for (var line = reader.ReadLine(); line != null; line = reader.ReadLine()) Incoming.Enqueue(line);
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }

        static void Pump()
        {
            while (Incoming.TryDequeue(out var line))
            {
                var message = (Map)Json.Parse(line);
                if (message.ContainsKey("method") && message.ContainsKey("id")) Answer(message);
            }
        }

        static async void Answer(Map message)
        {
            var answer = new Map { ["jsonrpc"] = "2.0", ["id"] = message["id"] };
            try
            {
                message.TryGetValue("params", out var parameters);
                answer["result"] = await Handle((string)message["method"], parameters as Map ?? new Map());
            }
            catch (Exception error)
            {
                answer["error"] = new Map { ["code"] = -32000, ["message"] = Operations.Message(error) };
            }
            try
            {
                writer.WriteLine(Json.Write(answer));
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }

        static T Get<T>(Map map, string key, T fallback)
        {
            if (!map.TryGetValue(key, out var value) || value == null) return fallback;
            return value is T typed ? typed : (T)Convert.ChangeType(value, typeof(T));
        }

        static async Task<object> Handle(string method, Map parameters)
        {
            switch (method)
            {
                case "scene.tree":
                    var depth = Get(parameters, "depth", 4);
                    var root = Get<string>(parameters, "root", null);
                    if (root != null) return Objects.Describe(Objects.Find(root, null), depth, false);
                    return Objects.Roots(null).Select(item => Objects.Describe(item, depth, false)).ToList();
                case "object.get":
                    var item = Objects.Find(Get(parameters, "target", ""), null);
                    var names = Get(parameters, "properties", new List<object>());
                    if (names.Count == 0) return Objects.Describe(item, 1, true);
                    return names.Cast<string>().ToDictionary(name => name, name => Objects.Encode(Objects.Get(item, name)));
                case "object.set":
                    var changed = Objects.Find(Get(parameters, "target", ""), null);
                    var values = Get(parameters, "properties", new Map());
                    foreach (var pair in values) Objects.Set(changed, pair.Key, pair.Value, null);
                    return values.Keys.ToDictionary(name => name, name => Objects.Encode(Objects.Get(changed, name)));
                case "object.call":
                    return Objects.Encode(Objects.Call(Objects.Find(Get(parameters, "target", ""), null), Get(parameters, "method", ""), Get(parameters, "args", new List<object>())));
                case "view.capture":
                    return await Capture(Get(parameters, "maxWidth", 1024));
                case "input.send":
                    if (!EditorApplication.isPlaying) throw new BridgeException("The game is not running. Start it with engine_game_run.");
                    if (SendInput == null) throw new BridgeException("Input needs the Input System package (com.unity.inputsystem). The old Input class cannot be driven from outside.");
                    return await SendInput(Get(parameters, "events", new List<object>()));
                case "metrics.get":
                    const double megabyte = 1048576.0;
                    return new Map
                    {
                        ["playing"] = EditorApplication.isPlaying,
                        ["fps"] = Time.smoothDeltaTime > 0 ? 1.0 / Time.smoothDeltaTime : 0,
                        ["frameMs"] = UnityStats.frameTime * 1000.0,
                        ["renderMs"] = UnityStats.renderTime * 1000.0,
                        ["drawCalls"] = UnityStats.drawCalls,
                        ["batches"] = UnityStats.batches,
                        ["triangles"] = UnityStats.triangles,
                        ["memoryMb"] = Profiler.GetTotalAllocatedMemoryLong() / megabyte,
                        ["managedMemoryMb"] = Profiler.GetMonoUsedSizeLong() / megabyte,
                        ["note"] = "Measured in the editor. A built game is usually faster.",
                    };
                case "play.control":
                    return Control(Get(parameters, "action", "start"), Get<string>(parameters, "scene", null));
                case "editor.op":
                    return Operations.Run(parameters);
                case "compile.status":
                    if (Get(parameters, "refresh", false)) EditorApplication.delayCall += AssetDatabase.Refresh;
                    return new Map { ["busy"] = EditorApplication.isCompiling || EditorApplication.isUpdating, ["failed"] = EditorUtility.scriptCompilationFailed, ["messages"] = SessionState.GetString("Common.Compiler", "") };
            }
            throw new BridgeException("Unknown method " + method);
        }

        static object Control(string action, string scene)
        {
            switch (action)
            {
                case "start":
                    if (EditorUtility.scriptCompilationFailed) throw new BridgeException("The scripts do not compile. Run engine_script_validate.");
                    if (!string.IsNullOrEmpty(scene)) EditorSceneManager.playModeStartScene = AssetDatabase.LoadAssetAtPath<SceneAsset>(scene) ?? throw new BridgeException("There is no scene " + scene);
                    EditorApplication.EnterPlaymode();
                    break;
                case "stop": EditorApplication.ExitPlaymode(); break;
                case "pause": EditorApplication.isPaused = true; break;
                case "resume": EditorApplication.isPaused = false; break;
                case "step": EditorApplication.Step(); break;
                default: throw new BridgeException("Unknown action " + action);
            }
            return new Map { ["playing"] = EditorApplication.isPlayingOrWillChangePlaymode, ["paused"] = EditorApplication.isPaused };
        }

        static void Play()
        {
            try
            {
                Control("start", Environment.GetEnvironmentVariable("COMMON_SCENE"));
            }
            catch (BridgeException error)
            {
                Debug.LogError(error.Message);
            }
        }

        /// <summary>The Game view as the player sees it, with interface overlays.</summary>
        static async Task<object> Capture(int maxWidth)
        {
            var file = Path.GetFullPath(Path.Combine("Temp", "common-" + Guid.NewGuid().ToString("N") + ".png"));
            ScreenCapture.CaptureScreenshot(file);
            EditorApplication.QueuePlayerLoopUpdate();
            UnityEditorInternal.InternalEditorUtility.RepaintAllViews();
            byte[] data = null;
            for (var attempt = 0; attempt < 100 && data == null; attempt++)
            {
                await Task.Delay(50);
                try
                {
                    if (File.Exists(file)) data = File.ReadAllBytes(file);
                    if (data != null && data.Length == 0) data = null;
                }
                catch (IOException) { }
            }
            if (data == null) throw new BridgeException("The Game view did not render. Make sure that it is visible in the editor.");
            File.Delete(file);
            var texture = new Texture2D(2, 2);
            texture.LoadImage(data);
            int width = texture.width, height = texture.height;
            if (maxWidth > 0 && width > maxWidth)
            {
                var target = RenderTexture.GetTemporary(maxWidth, height * maxWidth / width);
                Graphics.Blit(texture, target);
                var previous = RenderTexture.active;
                RenderTexture.active = target;
                var small = new Texture2D(target.width, target.height, TextureFormat.RGB24, false);
                small.ReadPixels(new Rect(0, 0, target.width, target.height), 0, 0);
                small.Apply();
                RenderTexture.active = previous;
                RenderTexture.ReleaseTemporary(target);
                data = small.EncodeToPNG();
                UnityEngine.Object.DestroyImmediate(small);
            }
            UnityEngine.Object.DestroyImmediate(texture);
            return new Map { ["image"] = new Map { ["mimeType"] = "image/png", ["data"] = Convert.ToBase64String(data) }, ["viewport"] = new Map { ["width"] = width, ["height"] = height } };
        }
    }
}
