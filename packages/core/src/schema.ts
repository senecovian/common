import { Ajv } from "ajv";
import type { ValidateFunction } from "ajv";
import type { JsonSchema } from "@common/sdk";

// Plugins and MCP servers send schemas from several drafts, so unknown keywords are not an error.
const ajv = new Ajv({ strict: false, allErrors: true, useDefaults: true, validateFormats: false, addUsedSchema: false });
const cache = new WeakMap<object, ValidateFunction>();

function compile(schema: JsonSchema): ValidateFunction {
  let validate = cache.get(schema);
  if (!validate) {
    // Ajv refuses a $schema it has no meta-schema for. The keywords used in practice are the same.
    const { $schema: _draft, $id: _id, ...rest } = schema;
    validate = ajv.compile(rest);
    cache.set(schema, validate);
  }
  return validate;
}

/** Fills in defaults and returns readable problems. An empty list means the value is valid. */
export function validateSchema(schema: JsonSchema, value: unknown): string[] {
  const validate = compile(schema);
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => {
    const where = error.instancePath ? error.instancePath.slice(1).replaceAll("/", ".") : "input";
    const extra = error.keyword === "additionalProperties" ? `: ${(error.params as { additionalProperty: string }).additionalProperty}` : error.keyword === "enum" ? `: ${(error.params as { allowedValues: unknown[] }).allowedValues.join(", ")}` : "";
    return `${where} ${error.message ?? "is invalid"}${extra}`;
  });
}

/** null when the schema itself is usable. */
export function schemaProblem(schema: JsonSchema): string | null {
  try {
    compile(schema);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
