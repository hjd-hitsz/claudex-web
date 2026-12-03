import { createHash } from "node:crypto";

// Every layer is explicit: an absent capability grants no authority.
export function snapshotPolicy(layers) {
  const names = ["target", "session", "task", "entry"];
  for (const name of names) {
    const layer = layers?.[name];
    if (!layer?.source || !layer.version || !Array.isArray(layer.allow))
      throw new Error(`Missing policy layer: ${name}`);
    if (layer.allow.some((value) => typeof value !== "string" || !value))
      throw new Error(`Invalid policy capability: ${name}`);
  }
  const frozen = structuredClone(layers);
  const allow = [...new Set(frozen.target.allow)]
    .filter((capability) =>
      names.every((name) => frozen[name].allow.includes(capability)),
    )
    .sort();
  const record = { version: 1, layers: frozen, allow };
  return {
    ...record,
    digest: createHash("sha256").update(JSON.stringify(record)).digest("hex"),
  };
}

export function permits(snapshot, capabilities) {
  return capabilities.every((capability) =>
    snapshot.allow.includes(capability),
  );
}
