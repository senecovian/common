using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.LowLevel;

namespace Common.Bridge
{
    using Map = Dictionary<string, object>;

    /// <summary>Sends input events through the Input System package.</summary>
    [InitializeOnLoad]
    static class InputDriver
    {
        static readonly HashSet<Key> Held = new HashSet<Key>();
        static MouseState mouse;

        static InputDriver()
        {
            Connection.SendInput = Send;
        }

        static async Task<object> Send(List<object> events)
        {
            var count = 0;
            foreach (Map info in events)
            {
                var duration = info.TryGetValue("durationMs", out var value) && value != null ? Convert.ToInt32(value) : 60;
                var pressed = info.TryGetValue("pressed", out var state) ? state as bool? : null;
                switch ((string)info["type"])
                {
                    case "wait":
                        await Task.Delay(duration);
                        break;
                    case "key":
                        var name = info.TryGetValue("key", out var key) ? key as string : "";
                        // A bare digit would otherwise be read as the number of an enum value.
                        if (name.Length == 1 && char.IsDigit(name[0])) name = "Digit" + name;
                        else if (name == "Up" || name == "Down" || name == "Left" || name == "Right") name += "Arrow";
                        else if (name == "Ctrl" || name == "Shift" || name == "Alt") name = "Left" + name;
                        if (!Enum.TryParse<Key>(name, true, out var code)) throw new BridgeException("Unknown key " + name);
                        await Press(pressed, duration, down => { if (down) Held.Add(code); else Held.Remove(code); QueueKeys(); });
                        break;
                    case "text":
                        var keyboard = Keyboard.current ?? InputSystem.AddDevice<Keyboard>();
                        foreach (var character in (string)info["text"]) InputSystem.QueueTextEvent(keyboard, character);
                        break;
                    case "mouse_move":
                        Move(info);
                        break;
                    case "mouse_button":
                        Move(info);
                        var button = (info.TryGetValue("button", out var chosen) ? chosen as string : null) ?? "left";
                        var which = button == "right" ? MouseButton.Right : button == "middle" ? MouseButton.Middle : MouseButton.Left;
                        await Press(pressed, duration, down => { mouse = mouse.WithButton(which, down); QueueMouse(); });
                        break;
                    default:
                        throw new BridgeException("Unity does not support the input type " + info["type"] + ". Send the key that is bound to the action.");
                }
                count++;
                await Task.Delay(20);
            }
            return new Map { ["sent"] = count };
        }

        static async Task Press(bool? pressed, int duration, Action<bool> apply)
        {
            if (pressed.HasValue) { apply(pressed.Value); return; }
            apply(true);
            await Task.Delay(duration);
            apply(false);
        }

        static void QueueKeys()
        {
            var keys = new Key[Held.Count];
            Held.CopyTo(keys);
            InputSystem.QueueStateEvent(Keyboard.current ?? InputSystem.AddDevice<Keyboard>(), new KeyboardState(keys));
        }

        static void Move(Map info)
        {
            if (!info.TryGetValue("x", out var x) || !info.TryGetValue("y", out var y)) return;
            // Common counts from the top left corner, Unity from the bottom left.
            var position = new Vector2(Convert.ToSingle(x), Screen.height - Convert.ToSingle(y));
            mouse.delta = position - mouse.position;
            mouse.position = position;
            QueueMouse();
            mouse.delta = Vector2.zero;
        }

        static void QueueMouse()
        {
            InputSystem.QueueStateEvent(Mouse.current ?? InputSystem.AddDevice<Mouse>(), mouse);
        }
    }
}
