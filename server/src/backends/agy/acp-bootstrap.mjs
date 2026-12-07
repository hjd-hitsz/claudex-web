import { acpCapabilities } from "./acp-capabilities.mjs";
import { acpCommands, waitForAcpCommands } from "./acp-events.mjs";
import {
  createAgyModelCatalogue,
  readAcpCatalogue,
} from "./model-catalogue.mjs";
import {
  nativeBinaryIdentity,
  readNativeMetadata,
  saveNativeMetadata,
} from "./native-metadata.mjs";

export function createAcpBootstrap({
  getBackend,
  spawn,
  initialize,
  launchDir,
  readRole,
  emit,
}) {
  let observedBinary,
    startup,
    executable,
    connectionError = "",
    catalogueClient;
  const catalogue = createAgyModelCatalogue({
    read: readCatalogue,
    publish: ({ models, model, effort, catalogue }) =>
      emit({
        method: "lan/agy/models",
        params: { models, model, effort, catalogue },
      }),
  });
  async function readCatalogue() {
    if (!startup) throw new Error(connectionError || "agy ACP 尚未就绪");
    const commandReady = Promise.withResolvers();
    let commands;
    const client = spawn((method, params) => {
      const available =
        method === "session/update" && acpCommands(params.update);
      if (available) {
        commands = available;
        commandReady.resolve();
      }
    });
    catalogueClient = client;
    try {
      const models = await readAcpCatalogue(
        client,
        initialize,
        launchDir(),
        readRole,
        () => waitForAcpCommands(commandReady.promise),
      );
      const result = { ...models, commands };
      // Mock transports need no executable; metadata persistence is optional for them.
      await saveNativeMetadata(
        getBackend(),
        executable,
        startup,
        result,
        observedBinary,
      ).catch(() => {});
      return result;
    } finally {
      client.close();
      catalogueClient = undefined;
    }
  }
  return {
    async connect(path) {
      executable = path;
      observedBinary = await nativeBinaryIdentity(path).catch(() => null);
      const saved = await readNativeMetadata(getBackend(), path);
      if (saved) {
        startup = saved.initialize;
        catalogue.restore(saved.catalogue);
        return startup.agentInfo?.version;
      }
      const client = spawn();
      try {
        startup = await initialize(client);
        connectionError = "";
        catalogue.get().catch(() => {});
      } catch (error) {
        startup = undefined;
        connectionError = error.message;
        throw error;
      } finally {
        client.close();
      }
      return startup.agentInfo?.version;
    },
    catalogue: catalogue.get,
    startupVersion: () => startup?.agentInfo?.version,
    promptCapabilities: () => startup?.agentCapabilities?.promptCapabilities,
    capabilities: () => acpCapabilities(startup),
    error: () => connectionError,
    close() {
      catalogue.close();
      catalogueClient?.close();
    },
  };
}
