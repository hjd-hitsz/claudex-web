export function deploymentStatus(workers, exchange) {
  const components = { ...workers.components, exchange };
  const required = [...(workers.required || []), "exchange"];
  const synced =
    Number.isSafeInteger(workers.generation) &&
    workers.phase !== "failed" &&
    required.every(
      (id) =>
        ["synced", "protected"].includes(components[id]?.phase) &&
        components[id]?.generation === workers.generation,
    );
  return {
    generation: workers.generation,
    phase:
      workers.phase === "withdrawn"
        ? "withdrawn"
        : workers.phase === "failed" ||
            required.some(
              (id) =>
                components[id]?.generation === workers.generation &&
                components[id]?.phase === "failed",
            )
          ? "failed"
          : synced
            ? "synced"
            : "updating",
    components,
  };
}
