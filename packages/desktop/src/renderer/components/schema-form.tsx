import type { JsonSchema } from "@common/sdk";
import { Field } from "./ui.tsx";

type Values = Record<string, unknown>;

const words = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ").replace(/^./, (first) => first.toUpperCase());

/** A form for a JSON Schema object. Fields it cannot express are edited as JSON. */
export function SchemaForm({ schema, values, onChange }: { schema: JsonSchema; values: Values; onChange(values: Values): void }) {
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const set = (key: string, value: unknown) => {
    const { [key]: _old, ...rest } = values;
    onChange(value === undefined ? rest : { ...rest, [key]: value });
  };
  return Object.entries(properties).map(([key, property]) => {
    const title = String(property.title ?? words(key));
    const hint = property.description as string | undefined;
    const value = values[key] ?? property.default;
    if (property.type === "boolean") {
      return (
        <label className="check" key={key} title={hint}>
          <input type="checkbox" checked={Boolean(value)} onChange={(event) => set(key, event.target.checked)} />
          {title}
        </label>
      );
    }
    return (
      <Field key={key} label={`${title}${(schema.required as string[] | undefined)?.includes(key) ? " *" : ""}`} hint={hint}>
        {input(property, value, (next) => set(key, next))}
      </Field>
    );
  });
}

function input(property: JsonSchema, value: unknown, set: (value: unknown) => void) {
  if (Array.isArray(property.enum)) {
    return (
      <select value={String(value ?? "")} onChange={(event) => set(event.target.value || undefined)}>
        <option value="" />
        {property.enum.map((option) => <option key={String(option)}>{String(option)}</option>)}
      </select>
    );
  }
  if (property.type === "integer" || property.type === "number") {
    return <input type="number" step={property.type === "integer" ? 1 : "any"} min={property.minimum as number} max={property.maximum as number} value={(value as number) ?? ""} onChange={(event) => set(event.target.value === "" ? undefined : event.target.valueAsNumber)} />;
  }
  if (property.type === "array" && (property.items as JsonSchema | undefined)?.type === "string") {
    return <textarea rows={2} placeholder="One per line" value={((value as string[]) ?? []).join("\n")} onChange={(event) => set(event.target.value ? event.target.value.split("\n") : undefined)} />;
  }
  if (property.type === "string" || property.type === undefined) return <input value={String(value ?? "")} onChange={(event) => set(event.target.value || undefined)} />;
  return (
    <textarea
      rows={3}
      className="mono"
      defaultValue={value === undefined ? "" : JSON.stringify(value, null, 2)}
      onChange={(event) => {
        try {
          event.target.setCustomValidity("");
          set(event.target.value.trim() ? JSON.parse(event.target.value) : undefined);
        } catch {
          event.target.setCustomValidity("This is not valid JSON");
        }
      }}
    />
  );
}
