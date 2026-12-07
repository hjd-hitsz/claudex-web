import { executionEnvironment } from "./environment.mjs";
import { preflightAgy } from "./agy-preflight.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivateFile } from "../private-file.mjs";
import { runtimeRevision } from "../runtime-revision.mjs";
import { createBackendConfiguration } from "../backends/configuration.mjs";
import { acquireLease } from "./lease.mjs";
import { cliIdentity, digest } from "./identity.mjs";

const loadedRevision = runtimeRevision(fileURLToPath(import.meta.url));
export const ipcVersions = { worker: 1, conversation: 1, exchange: 2 };
export const targetPath = (config) =>
  join(config.configDir, "updates", "target.json");
export async function readTarget(config) {
  try {
    const target = JSON.parse(await readFile(targetPath(config), "utf8"));
    if (
      target.schema !== 1 ||
      !Number.isSafeInteger(target.generation) ||
      target.generation < 1 ||
      target.integrity !== digest(target.payload)
    )
      throw new Error("部署目标格式或摘要无效");
    return target;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
export function executionConfiguration(config) {
  return {
    environment: executionEnvironment(),
    config: Object.fromEntries(
      Object.entries(config)
        .filter(
          ([key]) =>
            ![
              "version",
              "staticDir",
              "port",
              "host",
              "exchangeLedgerPath",
            ].includes(key),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}
export async function publishTarget(
  config,
  { withdraw = false, locate, expectedGeneration } = {},
) {
  const release = await acquireLease(targetPath(config));
  if (!release) throw new Error("另一部署正在发布目标");
  try {
    const previous = await readTarget(config);
    if (
      expectedGeneration !== undefined &&
      previous?.generation !== expectedGeneration
    )
      throw new Error("部署目标已改变，重新核对后重试");
    if (withdraw) {
      if (!previous) throw new Error("没有可撤回的部署目标");
      const target = {
        ...previous,
        generation: previous.generation + 1,
        withdrawn: true,
      };
      await writePrivateFile(targetPath(config), JSON.stringify(target));
      return target;
    }
    const revision = await runtimeRevision(
      fileURLToPath(new URL("../exchange/service-server.mjs", import.meta.url)),
    );
    if ((await loadedRevision).hash !== revision.hash)
      throw new Error("发布进程加载的构建已变化，请从完整构建重新启动发布命令");
    const { backends } = await createBackendConfiguration(config).read();
    const agy = backends.find((b) => b.id === "agy" && b.enabled);
    const cli = agy ? await cliIdentity(locate) : null;
    const payload = {
      revision,
      configuration: digest(executionConfiguration(config)),
      backends,
      protocols: ipcVersions,
      cli,
      acpVersion: agy ? await preflightAgy(agy, cli.realpath) : null,
    };
    if ((await runtimeRevision(revision.entry)).hash !== revision.hash)
      throw new Error("构建内容在发布期间变化，请完成构建后重试");
    if (cli && digest(await cliIdentity(locate)) !== digest(cli))
      throw new Error("AGY CLI 在发布期间变化");
    if (
      digest((await createBackendConfiguration(config).read()).backends) !==
      digest(backends)
    )
      throw new Error("后端配置在发布期间变化");
    const target = {
      schema: 1,
      generation: (previous?.generation || 0) + 1,
      publishedAt: Date.now(),
      payload,
      integrity: digest(payload),
    };
    await writePrivateFile(targetPath(config), JSON.stringify(target));
    return target;
  } finally {
    await release();
  }
}
export const matchesTarget = (actual, target) =>
  Boolean(
    actual &&
    target &&
    actual.generation === target.generation &&
    actual.integrity === target.integrity,
  );
