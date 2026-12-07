import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgyWorkerAdapter } from "../src/backends/agy/worker-client.mjs";
import { workerEntry } from "../src/backends/agy/worker-launcher.mjs";
import { runtimeRevision } from "../src/runtime-revision.mjs";
import {
  privateDirectory,
  receiveIpc,
  sendIpc,
  workerLocation,
} from "../src/backends/agy/worker-ipc.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "agy-upgrade-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = root;
  const location = workerLocation(join(root, "state"));
  const revision = await runtimeRevision(workerEntry);
  const ready = { method: "lan/state", params: { ready: true, questions: [] } };
  const current = { ...ready, params: { ...ready.params, revision } };
  const sockets = new Set();
  const requests = [];
  let snapshot = ready;
  let error;
  let rejectShutdown = false;
  const events = [];
  let changed = Promise.withResolvers();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    receiveIpc(socket, ({ id, method, params }) => {
      requests.push({ method, params });
      if (method === "shutdown") {
        if (rejectShutdown) {
          rejectShutdown = false;
          return sendIpc(socket, {
            id,
            error: "agy 仍有执行中的会话或委派任务",
          });
        }
        snapshot = current;
        sendIpc(socket, { id, result: {} });
        for (const peer of sockets) peer.end();
      } else if (error) sendIpc(socket, { id, error });
      else sendIpc(socket, { id, result: snapshot });
    });
  });
  const adapter = createAgyWorkerAdapter({
    backend: { stateDir: join(root, "state") },
    broadcast(event) {
      events.push(event);
      changed.resolve();
      changed = Promise.withResolvers();
    },
  });
  t.after(async () => {
    adapter.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await privateDirectory(location.directory);
  server.listen(location.socket);
  await once(server, "listening");
  await chmod(location.socket, 0o600);
  return {
    adapter,
    requests,
    events,
    revision,
    set(value) {
      snapshot = value;
    },
    fail(value) {
      error = value;
    },
    race() {
      rejectShutdown = true;
    },
    async updated() {
      while (adapter.state().params.revision?.hash !== revision.hash)
        await changed.promise;
    },
  };
}

test(
  "agy replaces an idle worker without a code revision and reconnects to the current generation",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    await f.adapter.connect();
    assert.equal(f.adapter.ready, true);
    assert.deepEqual(
      f.requests.map(({ method }) => method),
      ["state", "shutdown", "state"],
    );
    assert.equal(f.requests[1].params.revision.hash, f.revision.hash);
    assert.equal(f.adapter.state().params.revision.hash, f.revision.hash);
  },
);

test(
  "agy preserves busy work and replaces the worker after its idle snapshot",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    f.set({
      method: "lan/state",
      params: { ready: true, activeTurns: { fixture: "turn" } },
    });
    await f.adapter.connect();
    assert.equal(
      f.requests.some(({ method }) => method === "shutdown"),
      false,
    );
    assert.equal(f.adapter.ready, true);
    f.set({ method: "lan/state", params: { ready: true } });
    await f.updated();
    assert.equal(
      f.requests.filter(({ method }) => method === "shutdown").length,
      1,
    );
  },
);

test(
  "agy retries a replacement rejected by an atomic busy check",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    f.race();
    await f.adapter.connect();
    assert.equal(f.adapter.ready, true);
    await f.updated();
    assert.equal(
      f.requests.filter(({ method }) => method === "shutdown").length,
      2,
    );
  },
);

test(
  "an older bridge keeps a newer agy worker",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    f.set({
      method: "lan/state",
      params: {
        ready: true,
        revision: { hash: "newer", loadedAt: f.revision.loadedAt + 60000 },
      },
    });
    await f.adapter.connect();
    assert.equal(f.adapter.state().params.revision.hash, "newer");
    assert.equal(
      f.requests.some(({ method }) => method === "shutdown"),
      false,
    );
  },
);

test(
  "agy preserves a state failure through socket close and recovers on reconnect",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    f.fail("Unsupported legacy execution: undefined");
    await assert.rejects(
      f.adapter.connect(),
      /Unsupported legacy execution: undefined/,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      f.adapter.state().params.error,
      "Unsupported legacy execution: undefined",
    );
    f.fail(undefined);
    await f.updated();
    assert.equal(f.adapter.ready, true);
    assert.equal(f.adapter.state().params.error, undefined);
  },
);
