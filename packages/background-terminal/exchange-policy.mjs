import { createHash } from "node:crypto";

const names = ["target", "session", "task", "entry"];
export function snapshotPolicy(layers) {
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
export const permits = (snapshot, capabilities) =>
  capabilities.every((capability) => snapshot.allow.includes(capability));

const capabilities = [
  "execution",
  "workspace.read",
  "workspace.write",
  "network",
  "message.accept",
];
export function executionPolicy(scope, selection = {}, context = {}) {
  const layer = (source, allow, detail) => ({
    source,
    version: 1,
    allow,
    detail,
  });
  const policy = snapshotPolicy({
    target: layer("native-executor-selection", capabilities, selection),
    session: layer("native-task-authorization", capabilities, context),
    task: layer(
      "native-task-scope",
      scope === "research"
        ? ["execution", "workspace.read", "message.accept"]
        : capabilities,
      { scope },
    ),
    entry: layer("execution-entry-v1", capabilities),
  });
  return policy;
}

// Native parameters are compiled from the persisted capability intersection.
// All submitters, including background completion, use this compilation.
export function executionParameters(policy) {
  if (!permits(policy, ["execution", "workspace.read"]))
    throw new Error("Execution denied by policy intersection");
  const writable = permits(policy, ["workspace.write"]);
  const network = permits(policy, ["network"]);
  const { model, effort, providerId } = policy.layers.target.detail ?? {};
  return {
    writable,
    selection: {
      ...(model && { model }),
      ...(effort && { effort }),
      ...(providerId && { providerId }),
    },
    thread: {
      sandbox: writable
        ? network
          ? "danger-full-access"
          : "workspace-write"
        : "read-only",
      approvalPolicy: "never",
    },
    turn: {
      sandboxPolicy: writable
        ? network
          ? { type: "dangerFullAccess" }
          : {
              type: "workspaceWrite",
              writableRoots: [],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            }
        : { type: "readOnly", networkAccess: network },
      approvalPolicy: "never",
    },
    claude: {
      delegation: writable ? "implementation" : "research",
      collaborationMode: { mode: writable ? "default" : "plan" },
    },
    busy: "queue",
    archived: "wait",
  };
}

export function deliveryAvailability(policy, target) {
  if (!permits(policy, ["message.accept"]))
    return "Policy denies message acceptance";
  if (
    !target ||
    target.archived ||
    target.canAcceptDirectInput === false ||
    target.discoverable === false
  )
    return target?.archived ? "Target is archived" : "Target is not writable";
  return null;
}
