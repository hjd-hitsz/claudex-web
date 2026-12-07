// Isolated Worker IPC harness for native hook and goal execution evidence.
import { createServer } from "node:net";
import { readFile, chmod } from "node:fs/promises";
import { createAgyAdapter } from "../../server/src/backends/agy/adapter.mjs";
import {
  receiveIpc,
  sendIpc,
} from "../../server/src/backends/agy/worker-ipc.mjs";
const [socket, path] = process.argv.slice(2);
const options = JSON.parse(await readFile(path, "utf8"));
Object.assign(process.env, options.runtimeEnv);
process.umask(0o077);
const peers = new Set();
const service = createAgyAdapter({
  ...options,
  socket,

  emit: (event) => {
    for (const peer of peers) sendIpc(peer, { event });
  },
});
const server = createServer((peer) => {
  peers.add(peer);
  peer.on("error", () => {});
  peer.on("close", () => peers.delete(peer));
  receiveIpc(peer, (r) => {
    Promise.resolve()
      .then(async () => {
        if (r.method === "state") {
          await ready;
          return service.state();
        }
        if (r.method === "rpc")
          return service.request(r.params.method, r.params.params);
        if (r.method === "mcp/list") return service.execution.list(r.params);
        if (r.method === "mcp/ready")
          return service.execution.mcpReady(r.params);
        if (r.method === "mcp/call") return service.execution.invoke(r.params);
        if (r.method === "goal/hook") {
          const result = await service.goalRuntime.hook(r.params);
          console.log(
            JSON.stringify({
              hook: r.params.event,
              nativeId: r.params.nativeId,
              terminationReason: r.params.terminationReason,
              fullyIdle: r.params.fullyIdle,
              result,
            }),
          );
          return result;
        }
        if (r.method === "goal/hookFault")
          return service.goalRuntime.fault(r.params);
        if (r.method === "fixture/background")
          return service.goalRuntime.observeBackground(
            r.params.threadId,
            r.params.task,
          );
        if (r.method === "shutdown") {
          setImmediate(async () => {
            await service.close();
            for (const p of peers) p.destroy();
            server.close();
          });
          return {};
        }
        throw new Error("Unknown isolated Worker method");
      })
      .then(
        (result) => sendIpc(peer, { id: r.id, result }),
        (e) => sendIpc(peer, { id: r.id, error: e.message }),
      );
  });
});
server.listen(socket);
await new Promise((r) => server.once("listening", r));
await chmod(socket, 0o600);
const ready = service.connect();
