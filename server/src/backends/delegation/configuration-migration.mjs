import { readFile, mkdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { writePrivateFile } from "../../private-file.mjs";
import { validateDelegationSettings } from "./settings.mjs";

export function migratedDelegationSettings(agy = {}) {
  const { agy: removed, ...sources } = agy.delegationSourcePrompts || {};
  return validateDelegationSettings({
    ...agy,
    ...(agy.delegationSourcePrompts && { delegationSourcePrompts: sources }),
  });
}
export function normalizeDelegationConfiguration(data) {
  const legacyKeys = [
    "delegates",
    "delegationPrompts",
    "delegationSourcePrompts",
    "secretaryPromptId",
  ];
  const agy = data.backends.find(({ id }) => id === "agy");
  if (!agy || !legacyKeys.some((key) => Object.hasOwn(agy, key))) return data;
  return {
    ...data,
    delegation: data.delegation ?? migratedDelegationSettings(agy),
    backends: data.backends.map((backend) =>
      backend === agy
        ? Object.fromEntries(
            Object.entries(backend).filter(
              ([key]) => !legacyKeys.includes(key),
            ),
          )
        : backend,
    ),
  };
}
export async function migrateDelegationRole(configDir) {
  const previous = join(configDir, "backends", "agy", "secretary.md"),
    directory = join(configDir, "delegation"),
    next = join(directory, "secretary.md");
  let content;
  try {
    content = await readFile(previous, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    const current = await readFile(next, "utf8");
    if (current !== content) {
      const digest = createHash("sha256").update(content).digest("hex");
      await writePrivateFile(
        join(directory, `secretary.legacy-${digest}.md`),
        content,
      );
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writePrivateFile(next, content);
  }
  await rm(previous, { force: true });
}
