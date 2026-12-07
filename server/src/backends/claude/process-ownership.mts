import { readFile, readdir } from "node:fs/promises";
import type { ProcessIdentity, SessionRecord } from "./execution-types.d.mts";

async function identity(pid: string | number): Promise<ProcessIdentity | null> {
  try {
    const [stat, bootId] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ]);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      pid: Number(pid),
      parentPid: Number(fields[1]),
      state: fields[0],
      startTime: fields[19],
      bootId: bootId.trim(),
    };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw error;
  }
}
export async function captureNativeProcesses(pid?: number) {
  if (pid === undefined) return { owner: null, children: [] };
  const owner = await identity(pid);
  if (!owner) return { owner: null, children: [] };
  const entries = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const processes = (await Promise.all(entries.map(identity))).filter(
    (entry) => entry !== null,
  );
  const children = [];
  const parents = new Set([Number(pid)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const process of processes)
      if (parents.has(process.parentPid) && !parents.has(process.pid)) {
        parents.add(process.pid);
        children.push(process);
        changed = true;
      }
  }
  return { owner, children };
}
async function alive(expected: ProcessIdentity) {
  const actual = await identity(expected.pid);
  return (
    actual &&
    actual.startTime === expected.startTime &&
    actual.bootId === expected.bootId &&
    !["Z", "X"].includes(actual.state)
  );
}
type OwnedProcesses = Pick<SessionRecord, "nativeProcess" | "nativeChildren">;

export async function nativeProcessesAlive(session: OwnedProcesses) {
  const identities = [
    session.nativeProcess,
    ...(session.nativeChildren || []),
  ].filter((entry): entry is ProcessIdentity => Boolean(entry));
  if (!identities.length) return null;
  return (await Promise.all(identities.map(alive))).some(Boolean);
}
