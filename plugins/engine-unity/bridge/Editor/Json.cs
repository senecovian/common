using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Common.Bridge
{
    /// <summary>Small JSON reader and writer, so that the bridge adds no package dependency to the project.</summary>
    public static class Json
    {
        public static object Parse(string source)
        {
            var position = 0;
            return Value(source, ref position);
        }

        static void Skip(string source, ref int position)
        {
            while (position < source.Length && char.IsWhiteSpace(source[position])) position++;
        }

        static object Value(string source, ref int position)
        {
            Skip(source, ref position);
            switch (source[position])
            {
                case '{':
                    var map = new Dictionary<string, object>();
                    position++;
                    for (Skip(source, ref position); source[position] != '}'; Skip(source, ref position))
                    {
                        if (source[position] == ',') { position++; continue; }
                        var key = Text(source, ref position);
                        Skip(source, ref position);
                        position++;
                        map[key] = Value(source, ref position);
                    }
                    position++;
                    return map;
                case '[':
                    var list = new List<object>();
                    position++;
                    for (Skip(source, ref position); source[position] != ']'; Skip(source, ref position))
                    {
                        if (source[position] == ',') { position++; continue; }
                        list.Add(Value(source, ref position));
                    }
                    position++;
                    return list;
                case '"':
                    return Text(source, ref position);
                case 't':
                    position += 4;
                    return true;
                case 'f':
                    position += 5;
                    return false;
                case 'n':
                    position += 4;
                    return null;
            }
            var start = position;
            while (position < source.Length && "+-0123456789.eE".IndexOf(source[position]) >= 0) position++;
            if (start == position) throw new FormatException("Invalid JSON at " + position);
            return double.Parse(source.Substring(start, position - start), CultureInfo.InvariantCulture);
        }

        static string Text(string source, ref int position)
        {
            var text = new StringBuilder();
            for (position++; source[position] != '"'; position++)
            {
                if (source[position] != '\\') { text.Append(source[position]); continue; }
                switch (source[++position])
                {
                    case 'n': text.Append('\n'); break;
                    case 't': text.Append('\t'); break;
                    case 'r': text.Append('\r'); break;
                    case 'b': text.Append('\b'); break;
                    case 'f': text.Append('\f'); break;
                    case 'u':
                        text.Append((char)Convert.ToInt32(source.Substring(position + 1, 4), 16));
                        position += 4;
                        break;
                    default: text.Append(source[position]); break;
                }
            }
            position++;
            return text.ToString();
        }

        public static string Write(object value)
        {
            var output = new StringBuilder();
            Write(value, output);
            return output.ToString();
        }

        static void Write(object value, StringBuilder output)
        {
            switch (value)
            {
                case null: output.Append("null"); return;
                case bool flag: output.Append(flag ? "true" : "false"); return;
                case string text: Quote(text, output); return;
                case float single when float.IsNaN(single) || float.IsInfinity(single): output.Append("null"); return;
                case double number when double.IsNaN(number) || double.IsInfinity(number): output.Append("null"); return;
                case IDictionary map:
                    output.Append('{');
                    var first = true;
                    foreach (DictionaryEntry entry in map)
                    {
                        if (!first) output.Append(',');
                        first = false;
                        Quote(entry.Key.ToString(), output);
                        output.Append(':');
                        Write(entry.Value, output);
                    }
                    output.Append('}');
                    return;
                case IEnumerable list:
                    output.Append('[');
                    var start = true;
                    foreach (var item in list)
                    {
                        if (!start) output.Append(',');
                        start = false;
                        Write(item, output);
                    }
                    output.Append(']');
                    return;
                case Enum name: Quote(name.ToString(), output); return;
                case IFormattable formattable when value.GetType().IsPrimitive: output.Append(formattable.ToString(null, CultureInfo.InvariantCulture)); return;
                default: Quote(value.ToString(), output); return;
            }
        }

        static void Quote(string text, StringBuilder output)
        {
            output.Append('"');
            foreach (var character in text)
            {
                if (character == '"' || character == '\\') output.Append('\\').Append(character);
                else if (character == '\n') output.Append("\\n");
                else if (character < ' ') output.Append("\\u").Append(((int)character).ToString("x4"));
                else output.Append(character);
            }
            output.Append('"');
        }
    }
}
