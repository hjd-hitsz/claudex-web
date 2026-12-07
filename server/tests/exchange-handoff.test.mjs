import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bridge, waitFor } from "../../tests/helpers/bridge.mjs";
import { connectIpc } from "../src/ipc.mjs";
import { exchangeServiceLocation } from "../src/exchange/service-location.mjs";
const execute = promisify(execFile);

test("Exchange replaces during a live turn, drains an admitted read, and preserves native history", async (t) => {
  let held;
  const app = await bridge(t, (request, socket) => {
    const reply = (result) =>
      socket.send(JSON.stringify({ id: request.id, result }));
    if (request.method === "model/list") {
      reply({ data: [{ id: "fixture", model: "fixture" }] });
      return true;
    }
    if (request.method === "account/read") {
      reply({ account: { type: "chatgpt" } });
      return true;
    }
    if (request.method === "thread/read") {
      const result = {
        thread: {
          id: "live",
          status: { type: "active" },
          turns: [
            {
              id: "turn",
              status: "inProgress",
              items: [
                {
                  id: "history",
                  type: "agentMessage",
                  text: "preserved history",
                },
              ],
            },
          ],
        },
      };
      if (request.params.includeTurns && !held) {
        held = { reply: () => reply(result) };
        return true;
      }
      reply(result);
      return true;
    }
  });
  const socket = await app.connect();
  await app.rpc(socket, "thread/resume", { threadId: "live" });
  app.notify("turn/started", {
    threadId: "live",
    turn: { id: "turn", status: "inProgress" },
  });
  const location = exchangeServiceLocation(app.directory);
  const old = await connectIpc(location.socket);
  t.after(() => old.close());
  const before = await old.call("snapshot");
  const pending = app.rpc(socket, "thread/read", {
    threadId: "live",
    includeTurns: true,
  });
  await waitFor(() => held);
  const options = join(app.directory, "exchange-service/options.json");
  await execute(process.execPath, [
    "scripts/publish-deployment-target.mjs",
    "--job",
    options,
  ]);
  const update = app.rpc(socket, "lan/updates/retry");
  // The model remains active while the admitted request gets its original response.
  assert.doesNotThrow(() => process.kill(before.pid, 0));
  held.reply();
  assert.equal(
    (await pending).thread.turns[0].items[0].text,
    "preserved history",
  );
  await update;
  const next = await connectIpc(location.socket);
  t.after(() => next.close());
  const after = await next.call("snapshot");
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.handoffProtocol, 1);
  assert.equal(after.state.params.ready, true);
  const history = await app.rpc(socket, "thread/read", {
    threadId: "live",
    includeTurns: true,
  });
  assert.equal(history.thread.turns[0].items[0].text, "preserved history");
  app.notify("turn/completed", {
    threadId: "live",
    turn: { id: "turn", status: "completed" },
  });
  assert(!(await readFile(options, "utf8")).includes("preserved history"));
});
