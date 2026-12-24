import { parseKeyValues, stringifyKeyValues } from "@common/sdk";
import type { JsonObject, KeyValues } from "@common/sdk";
import { child, field } from "./steam.ts";

/** Reads and edits Hammer's .vmf map source. Objects are addressed by Hammer id or targetname. */

export interface EditOperation {
  op: string;
  target?: string;
  type?: string;
  name?: string;
  properties?: Record<string, unknown>;
  parent?: string;
  signal?: string;
  receiver?: string;
  method?: string;
}

export function describeMap(source: string): JsonObject {
  const map = parseKeyValues(source);
  const world = child(map, "world");
  const materials = new Map<string, number>();
  for (const { key, value } of world) {
    if (key !== "solid" || typeof value === "string") continue;
    for (const side of value) if (side.key === "side" && typeof side.value !== "string") materials.set(field(side.value, "material") ?? "", (materials.get(field(side.value, "material") ?? "") ?? 0) + 1);
  }
  return {
    world: { ...plain(world), solids: world.filter((entry) => entry.key === "solid").length, materials: Object.fromEntries([...materials].sort((a, b) => b[1] - a[1]).slice(0, 60)) },
    entities: map
      .filter((entry) => entry.key === "entity" && typeof entry.value !== "string")
      .map(({ value }) => {
        const entity = value as KeyValues;
        const solids = entity.filter((entry) => entry.key === "solid").length;
        const outputs = child(entity, "connections").map((entry) => ({ output: entry.key, to: String(entry.value).replace(/\u001b/g, ",") }));
        return { ...plain(entity), ...(solids ? { solids } : {}), ...(outputs.length ? { outputs } : {}) };
      }),
  };
}

function plain(entries: KeyValues): JsonObject {
  return Object.fromEntries(entries.filter((entry) => typeof entry.value === "string").map((entry) => [entry.key, entry.value]));
}

const EMPTY_WORLD = (): KeyValues => [
  { key: "versioninfo", value: [{ key: "editorversion", value: "400" }, { key: "mapversion", value: "1" }, { key: "formatversion", value: "100" }, { key: "prefab", value: "0" }] },
  { key: "world", value: [{ key: "id", value: "1" }, { key: "mapversion", value: "1" }, { key: "classname", value: "worldspawn" }, { key: "skyname", value: "sky_day01_01" }] },
];

export function editMap(source: string | null, operations: EditOperation[]): string {
  const map = source === null ? EMPTY_WORLD() : parseKeyValues(source);
  if (!map.some((entry) => entry.key === "world")) throw new Error("The file is not a VMF map");
  // World, entities, solids and sides share one id space.
  let last = 0;
  const visit = (entries: KeyValues) => {
    for (const { key, value } of entries) {
      if (typeof value !== "string") visit(value);
      else if (key === "id") last = Math.max(last, Number(value) || 0);
    }
  };
  visit(map);
  const nextId = () => String(++last);
  operations.forEach((operation, index) => {
    try {
      apply(map, operation, nextId);
    } catch (error) {
      throw new Error(`Operation ${index} (${operation.op}): ${(error as Error).message} Nothing was saved.`);
    }
  });
  return stringifyKeyValues(map);
}

function find(map: KeyValues, target: string | undefined): KeyValues {
  const wanted = target ?? "world";
  if (wanted === "world" || wanted === ".") return child(map, "world");
  const matches = map.filter((entry) => entry.key === "entity" && typeof entry.value !== "string" && (field(entry.value, "id") === wanted || field(entry.value, "targetname") === wanted));
  if (!matches.length) throw new Error(`There is no entity ${wanted}.`);
  if (matches.length > 1) throw new Error(`Several entities are named ${wanted}. Use the id.`);
  return matches[0]!.value as KeyValues;
}

function set(entity: KeyValues, properties: Record<string, unknown> = {}): void {
  for (const [key, value] of Object.entries(properties)) {
    const text = Array.isArray(value) ? value.join(" ") : String(value);
    // VMF has no escape for quotes.
    if (/["\r\n]/.test(key + text)) throw new Error(`${key} contains a character that VMF cannot store.`);
    const index = entity.findIndex((entry) => entry.key === key && typeof entry.value === "string");
    if (value === null) {
      if (index >= 0) entity.splice(index, 1);
    } else if (index >= 0) entity[index]!.value = text;
    else {
      const block = entity.findIndex((entry) => typeof entry.value !== "string");
      entity.splice(block < 0 ? entity.length : block, 0, { key, value: text });
    }
  }
}

function apply(map: KeyValues, operation: EditOperation, nextId: () => string): void {
  switch (operation.op) {
    case "add": {
      const { mins, maxs, material, ...properties } = operation.properties ?? {};
      const type = operation.type ?? "";
      const box = mins !== undefined && maxs !== undefined ? solid(numbers(mins), numbers(maxs), String(material ?? "DEV/DEV_MEASUREGENERIC01B"), nextId) : null;
      if (type === "solid" || type === "world") {
        if (!box) throw new Error("A brush needs mins and maxs.");
        find(map, "world").push(box);
        return;
      }
      if (!/^\w+$/.test(type)) throw new Error("Name an entity class such as light or info_player_start.");
      const entity: KeyValues = [{ key: "id", value: nextId() }, { key: "classname", value: type }];
      if (operation.name) set(entity, { targetname: operation.name });
      set(entity, box ? properties : { origin: "0 0 0", ...properties });
      if (box) entity.push(box);
      const cameras = map.findIndex((entry) => entry.key === "cameras");
      map.splice(cameras < 0 ? map.length : cameras, 0, { key: "entity", value: entity });
      return;
    }
    case "remove": {
      const entity = find(map, operation.target);
      const index = map.findIndex((entry) => entry.value === entity);
      if (map[index]?.key !== "entity") throw new Error("The world cannot be removed.");
      map.splice(index, 1);
      return;
    }
    case "set": {
      const entity = find(map, operation.target);
      if (operation.name) set(entity, { targetname: operation.name });
      set(entity, operation.properties);
      return;
    }
    case "move":
      set(find(map, operation.target), { parentname: operation.parent && operation.parent !== "." ? operation.parent : null });
      return;
    case "connect": {
      if (!operation.signal || !operation.receiver || !operation.method) throw new Error("An output needs signal, receiver and method.");
      const entity = find(map, operation.target);
      let connections = entity.find((entry) => entry.key === "connections");
      if (!connections) entity.push((connections = { key: "connections", value: [] }));
      const { parameter = "", delay = 0, once = false } = operation.properties ?? {};
      (connections.value as KeyValues).push({ key: operation.signal, value: [operation.receiver, operation.method, parameter, delay, once ? 1 : -1].join(",") });
      return;
    }
  }
  throw new Error("Source maps do not support this edit.");
}

function numbers(value: unknown): [number, number, number] {
  const parts = Array.isArray(value) ? value.map(Number) : String(value).split(/[\s,]+/).map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) throw new Error(`Expected three numbers, got ${String(value)}.`);
  return parts as [number, number, number];
}

/** Axis-aligned box brush. Three points on each plane, clockwise when seen from outside. */
function solid(mins: [number, number, number], maxs: [number, number, number], material: string, nextId: () => string): KeyValues[number] {
  const [x0, y0, z0] = mins;
  const [x1, y1, z1] = maxs;
  if (x0 >= x1 || y0 >= y1 || z0 >= z1) throw new Error("mins must be smaller than maxs.");
  const planes: [string, string, string][] = [
    [`(${x0} ${y1} ${z1}) (${x1} ${y1} ${z1}) (${x1} ${y0} ${z1})`, "[1 0 0 0] 0.25", "[0 -1 0 0] 0.25"],
    [`(${x0} ${y0} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y1} ${z0})`, "[1 0 0 0] 0.25", "[0 -1 0 0] 0.25"],
    [`(${x0} ${y1} ${z1}) (${x0} ${y0} ${z1}) (${x0} ${y0} ${z0})`, "[0 1 0 0] 0.25", "[0 0 -1 0] 0.25"],
    [`(${x1} ${y1} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y0} ${z1})`, "[0 1 0 0] 0.25", "[0 0 -1 0] 0.25"],
    [`(${x1} ${y1} ${z1}) (${x0} ${y1} ${z1}) (${x0} ${y1} ${z0})`, "[1 0 0 0] 0.25", "[0 0 -1 0] 0.25"],
    [`(${x1} ${y0} ${z0}) (${x0} ${y0} ${z0}) (${x0} ${y0} ${z1})`, "[1 0 0 0] 0.25", "[0 0 -1 0] 0.25"],
  ];
  return {
    key: "solid",
    value: [
      { key: "id", value: nextId() },
      ...planes.map(([plane, uaxis, vaxis]) => ({
        key: "side",
        value: [
          { key: "id", value: nextId() },
          { key: "plane", value: plane },
          { key: "material", value: material },
          { key: "uaxis", value: uaxis },
          { key: "vaxis", value: vaxis },
          { key: "rotation", value: "0" },
          { key: "lightmapscale", value: "16" },
          { key: "smoothing_groups", value: "0" },
        ],
      })),
    ],
  };
}
