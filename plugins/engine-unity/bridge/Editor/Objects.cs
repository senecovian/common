using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using UnityEditor;
using UnityEngine;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

namespace Common.Bridge
{
    public sealed class BridgeException : Exception
    {
        public BridgeException(string message) : base(message) { }
    }

    /// <summary>Finds, describes and changes objects by path and "Component.property" name.</summary>
    static class Objects
    {
        const BindingFlags Instance = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        // -- Paths: "Player/Camera". Siblings with equal names get an index: "Enemy[2]".

        public static string PathOf(GameObject item)
        {
            var parent = item.transform.parent;
            var siblings = parent ? parent.Cast<Transform>().Select(child => child.gameObject) : item.scene.GetRootGameObjects();
            var same = siblings.Where(other => other.name == item.name).ToList();
            var name = same.Count > 1 ? item.name + "[" + same.IndexOf(item) + "]" : item.name;
            return parent ? PathOf(parent.gameObject) + "/" + name : name;
        }

        public static IEnumerable<GameObject> Roots(Scene? scene)
        {
            if (scene.HasValue) return scene.Value.GetRootGameObjects();
            var roots = Enumerable.Range(0, SceneManager.sceneCount).Select(SceneManager.GetSceneAt).Where(item => item.isLoaded).SelectMany(item => item.GetRootGameObjects());
            if (!Application.isPlaying) return roots;
            // Objects kept across scene changes live in a scene that is not listed.
            var persistent = Resources.FindObjectsOfTypeAll<Transform>().Where(item => !item.parent && item.gameObject.scene.name == "DontDestroyOnLoad").Select(item => item.gameObject);
            return roots.Concat(persistent);
        }

        public static GameObject Find(string path, Scene? scene)
        {
            var candidates = Roots(scene);
            GameObject found = null;
            foreach (var part in path.Trim('/').Split('/'))
            {
                var name = part;
                var index = 0;
                var bracket = part.EndsWith("]") ? part.LastIndexOf('[') : -1;
                if (bracket > 0 && int.TryParse(part.Substring(bracket + 1, part.Length - bracket - 2), out index)) name = part.Substring(0, bracket);
                found = candidates.Where(item => item.name == name || item.name == part).Skip(index).FirstOrDefault();
                if (!found) throw new BridgeException("There is no object " + path);
                candidates = found.transform.Cast<Transform>().Select(child => child.gameObject);
            }
            return found;
        }

        public static Dictionary<string, object> Describe(GameObject item, int depth, bool properties)
        {
            var result = new Dictionary<string, object> { ["path"] = PathOf(item), ["type"] = string.Join(", ", item.GetComponents<Component>().Select(component => component ? component.GetType().Name : "(missing script)")) };
            if (!item.activeSelf) result["active"] = false;
            if (item.tag != "Untagged") result["tag"] = item.tag;
            if (item.layer != 0) result["layer"] = LayerMask.LayerToName(item.layer);
            var source = PrefabUtility.IsAnyPrefabInstanceRoot(item) ? PrefabUtility.GetPrefabAssetPathOfNearestInstanceRoot(item) : null;
            if (!string.IsNullOrEmpty(source)) result["instance"] = source;
            if (properties) result["properties"] = item.GetComponents<Component>().Where(component => component).GroupBy(component => component.GetType().Name).ToDictionary(group => group.Key, group => (object)Serialized(group.First()));
            if (item.transform.childCount > 0)
            {
                if (depth > 1) result["children"] = item.transform.Cast<Transform>().Select(child => Describe(child.gameObject, depth - 1, properties)).ToList();
                else result["childCount"] = item.transform.childCount;
            }
            return result;
        }

        /// <summary>Saved values of a component, under the names that the serializer uses.</summary>
        static Dictionary<string, object> Serialized(Component component)
        {
            var result = new Dictionary<string, object>();
            var iterator = new SerializedObject(component).GetIterator();
            for (var enter = true; iterator.NextVisible(enter); enter = false)
            {
                if (iterator.name == "m_Script") continue;
                result[iterator.name] = Read(iterator);
            }
            return result;
        }

        static object Read(SerializedProperty property)
        {
            switch (property.propertyType)
            {
                case SerializedPropertyType.Integer: return property.longValue;
                case SerializedPropertyType.Boolean: return property.boolValue;
                case SerializedPropertyType.Float: return property.doubleValue;
                case SerializedPropertyType.String: return property.stringValue;
                case SerializedPropertyType.Enum: return property.enumValueIndex >= 0 && property.enumValueIndex < property.enumNames.Length ? property.enumNames[property.enumValueIndex] : (object)property.intValue;
                case SerializedPropertyType.ObjectReference: return Encode(property.objectReferenceValue);
                case SerializedPropertyType.Color: return Encode(property.colorValue);
                case SerializedPropertyType.Vector2: return Encode(property.vector2Value);
                case SerializedPropertyType.Vector3: return Encode(property.vector3Value);
                case SerializedPropertyType.Vector4: return Encode(property.vector4Value);
                case SerializedPropertyType.Quaternion: return Encode(property.quaternionValue.eulerAngles);
                case SerializedPropertyType.LayerMask: return property.intValue;
            }
            return property.isArray ? "(" + property.arraySize + " items)" : "(" + property.type + ")";
        }

        // -- Values

        public static object Encode(object value)
        {
            switch (value)
            {
                case null: return null;
                case bool _: case string _: return value;
                case Enum _: return value.ToString();
                case Vector2 v: return Join(v.x, v.y);
                case Vector3 v: return Join(v.x, v.y, v.z);
                case Vector4 v: return Join(v.x, v.y, v.z, v.w);
                case Quaternion q: return Join(q.eulerAngles.x, q.eulerAngles.y, q.eulerAngles.z);
                case Color c: return "#" + ColorUtility.ToHtmlStringRGBA(c);
                case Object item:
                    if (!item) return null;
                    var asset = AssetDatabase.GetAssetPath(item);
                    if (!string.IsNullOrEmpty(asset)) return asset;
                    var owner = item as GameObject ?? (item as Component)?.gameObject;
                    return owner ? PathOf(owner) : item.GetType().Name;
                case IEnumerable list: return list.Cast<object>().Take(200).Select(Encode).ToList();
            }
            return value.GetType().IsPrimitive ? value : value.ToString();
        }

        static string Join(params float[] values)
        {
            return string.Join(", ", values.Select(value => value.ToString(CultureInfo.InvariantCulture)));
        }

        public static object Decode(object value, Type type, Scene? scene)
        {
            if (value == null) return null;
            if (type.IsInstanceOfType(value) && type != typeof(object)) return value;
            if (type.IsEnum) return value is string name ? Enum.Parse(type, name, true) : Enum.ToObject(type, Convert.ToInt32(value));
            if (type == typeof(LayerMask)) return (LayerMask)(value is string layers ? LayerMask.GetMask(layers.Split(',').Select(layer => layer.Trim()).ToArray()) : Convert.ToInt32(value));
            if (type.IsPrimitive) return Convert.ChangeType(value, type, CultureInfo.InvariantCulture);
            if (type == typeof(Color) || type == typeof(Color32))
            {
                Color color;
                if (value is string html && ColorUtility.TryParseHtmlString(html, out color)) return type == typeof(Color) ? color : (object)(Color32)color;
                var parts = Floats(value);
                color = new Color(parts[0], parts[1], parts[2], parts.Length > 3 ? parts[3] : 1);
                return type == typeof(Color) ? color : (object)(Color32)color;
            }
            if (type == typeof(Vector2)) { var v = Floats(value, 2); return new Vector2(v[0], v[1]); }
            if (type == typeof(Vector3)) { var v = Floats(value, 3); return new Vector3(v[0], v[1], v[2]); }
            if (type == typeof(Vector4)) { var v = Floats(value, 4); return new Vector4(v[0], v[1], v[2], v[3]); }
            if (type == typeof(Quaternion)) { var v = Floats(value, 3); return Quaternion.Euler(v[0], v[1], v[2]); }
            if (typeof(Object).IsAssignableFrom(type))
            {
                var path = value.ToString();
                if (path.StartsWith("Assets/") || path.StartsWith("Packages/")) return AssetDatabase.LoadAssetAtPath(path, type) ?? throw new BridgeException("There is no " + type.Name + " at " + path);
                var item = Find(path, scene);
                return type == typeof(GameObject) ? item : (object)item.GetComponent(type) ?? throw new BridgeException(path + " has no " + type.Name);
            }
            if (value is List<object> list)
            {
                var element = type.IsArray ? type.GetElementType() : type.IsGenericType ? type.GetGenericArguments()[0] : typeof(object);
                var items = Array.CreateInstance(element, list.Count);
                for (var index = 0; index < list.Count; index++) items.SetValue(Decode(list[index], element, scene), index);
                return type.IsArray ? items : Activator.CreateInstance(type, items);
            }
            throw new BridgeException("Cannot convert a value to " + type.Name);
        }

        static float[] Floats(object value, int count = 0)
        {
            var parts = value is List<object> list
                ? list.Select(item => Convert.ToSingle(item, CultureInfo.InvariantCulture)).ToArray()
                : value.ToString().Trim('(', ')', ' ').Split(',').Select(part => float.Parse(part, CultureInfo.InvariantCulture)).ToArray();
            if (parts.Length < Math.Max(count, 2)) throw new BridgeException("Expected " + Math.Max(count, 2) + " numbers separated by commas, got: " + Json.Write(value));
            return parts;
        }

        // -- Types and members

        public static Type ComponentType(string name)
        {
            var matches = TypeCache.GetTypesDerivedFrom<Component>().Where(type => type.FullName == name || type.Name == name).ToList();
            // UnityEngine wins over packages that reuse a name.
            return matches.OrderBy(type => type.FullName == name ? 0 : type.Namespace == "UnityEngine" ? 1 : type.Namespace == null ? 2 : 3).FirstOrDefault();
        }

        /// <summary>Resolves "Component.member" or "member" on the object itself.</summary>
        static object Owner(GameObject item, string name, out string member)
        {
            var dot = name.IndexOf('.');
            member = dot < 0 ? name : name.Substring(dot + 1);
            if (dot < 0) return item;
            var typeName = name.Substring(0, dot);
            if (typeName == "GameObject") return item;
            var component = item.GetComponents<Component>().FirstOrDefault(candidate => candidate && candidate.GetType().Name == typeName);
            return component ? component : throw new BridgeException(PathOf(item) + " has no component " + typeName);
        }

        static MemberInfo Member(Type type, string name)
        {
            for (var current = type; current != null; current = current.BaseType)
            {
                var member = (MemberInfo)current.GetProperty(name, Instance | BindingFlags.DeclaredOnly) ?? current.GetField(name, Instance | BindingFlags.DeclaredOnly);
                if (member != null) return member;
            }
            throw new BridgeException(type.Name + " has no property " + name);
        }

        public static object Get(GameObject item, string name)
        {
            var owner = Owner(item, name, out var member);
            foreach (var part in member.Split('.'))
            {
                var info = Member(owner.GetType(), part);
                owner = info is PropertyInfo property ? property.GetValue(owner) : ((FieldInfo)info).GetValue(owner);
                if (owner == null) return null;
            }
            return owner;
        }

        public static void Set(GameObject item, string name, object value, Scene? scene)
        {
            var owner = Owner(item, name, out var member);
            if (member.Contains(".")) throw new BridgeException("Set the whole value instead of " + name);
            var info = Member(owner.GetType(), member);
            if (info is PropertyInfo property)
            {
                if (!property.CanWrite) throw new BridgeException(name + " is read-only");
                property.SetValue(owner, Decode(value, property.PropertyType, scene));
            }
            else ((FieldInfo)info).SetValue(owner, Decode(value, ((FieldInfo)info).FieldType, scene));
            if (!Application.isPlaying) EditorUtility.SetDirty((Object)owner);
        }

        public static object Call(GameObject item, string name, List<object> arguments)
        {
            var owner = Owner(item, name, out var member);
            var method = owner.GetType().GetMethods(Instance).FirstOrDefault(candidate => candidate.Name == member && candidate.GetParameters().Length == arguments.Count);
            if (method == null) throw new BridgeException(owner.GetType().Name + " has no method " + member + " with " + arguments.Count + " arguments. Write Component.Method.");
            return method.Invoke(owner, method.GetParameters().Select((parameter, index) => Decode(arguments[index], parameter.ParameterType, null)).ToArray());
        }
    }
}
