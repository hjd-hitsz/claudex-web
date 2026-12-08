import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createBackendConfiguration } from "../backends/configuration.mjs";
import { preflightAgy } from "./agy-preflight.mjs";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { connectIpc, privateDirectory } from "../ipc.mjs";
import { writePrivateFile } from "../private-file.mjs";
import { launchAgyWorker } from "../backends/agy/worker-launcher.mjs";
import { workerLocation } from "../backends/agy/worker-ipc.mjs";
import { readTarget, publishTarget, matchesTarget } from "./target.mjs";
import { cliIdentity, digest } from "./identity.mjs";
import { runtimeRevision } from "../runtime-revision.mjs";
import { acquireLease } from "./lease.mjs";
import { protectedWork } from "./protected-work.mjs";

export function createUpdateCoordinator({
  config,
  version,
  changed = () => {},
  interval = 15000,
  locate,
  launch = launchAgyWorker,
  watchDirectory = watch,
}) {
  let closed = false;
  let timer;
  let watcher;
  let operation;
  let writing = Promise.resolve();
  const persist = () =>
    (writing = writing
      .catch(() => {})
      .then(() => writePrivateFile(statusPath, JSON.stringify(status))));
  let status = { phase: "updating", components: {} };
  const statusPath = join(config.configDir, "updates", "status.json");
  async function save(id, values) {
    const previous = status.components[id];
    status.components[id] = {
      ...(previous && { actual: previous.actual, target: previous.target }),
      ...(id === "agy" && status.diskCli && { diskCli: status.diskCli }),
      ...values,
      since:
        previous && previous.generation === values.generation
          ? previous.since
          : Date.now(),
      checkedAt: Date.now(),
    };
    await persist();
    changed();
  }
  async function agy(target, backend) {
    const location = workerLocation(backend.stateDir);
    const release = await acquireLease(location.socket + ":handoff");
    if (!release) return;
    let peer;
    const base = {
      generation: target.generation,
      target: {
        generation: target.generation,
        integrity: target.integrity,
        revision: target.payload.revision,
        cli: target.payload.cli,
      },
    };
    try {
      if (
        status.components.agy?.phase === "failed" &&
        status.components.agy.generation === target.generation
      )
        return;
      await privateDirectory(location.directory);
      const open = () =>
        connectIpc(location.socket, () => {
          if (!closed) reconcile().catch(() => {});
        }).catch((error) => {
          if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          return null;
        });
      peer = await open();
      if (peer) {
        const snapshot = await peer.call("state");
        const actual = snapshot.params;
        base.actual = {
          revision: actual.revision,
          pid: actual.pid,
          startedAt: actual.startedAt,
          deployment: actual.deployment,
          cli: actual.cli,
          acp: actual.acp,
          acpVersion: actual.acpVersion,
        };
        if (matchesTarget(actual.deployment, target)) {
          if (actual.acpVersion !== target.payload.acpVersion)
            throw new Error("AGY ACP 握手版本与部署目标不一致");
          if (!actual.ready)
            throw new Error(actual.error || "AGY 初始化未就绪");
          if (
            actual.ipcVersion !== target.payload.protocols.worker ||
            actual.conversationProtocol !==
              target.payload.protocols.conversation ||
            actual.exchangeProtocol !== target.payload.protocols.exchange
          )
            throw new Error("AGY 协议与部署目标不一致");
          const previous = status.components.agy;
          if (
            previous?.phase === "synced" &&
            previous.generation === target.generation &&
            previous.target?.integrity === target.integrity &&
            previous.actual?.pid === actual.pid &&
            previous.actual?.startedAt === actual.startedAt &&
            previous.businessRead === true
          )
            return;
          // The gate requires a real application read through this Worker.
          await verifyAgyReads(peer);
          await save("agy", { ...base, phase: "synced", businessRead: true });
          return;
        }
        // Never stop usable work for an unpublished or partially written build.
        if (
          (await runtimeRevision(target.payload.revision.entry)).hash !==
          target.payload.revision.hash
        )
          throw new Error("磁盘构建与已发布目标不一致，等待发布完整构建");
        await preflightAgy(backend, target.payload.cli.realpath);
        if (protectedWork(actual)) {
          if (
            actual.ipcVersion !== 1 ||
            actual.conversationProtocol !== 1 ||
            actual.exchangeProtocol !== 2
          )
            throw new Error(
              "活动 AGY 执行端协议不兼容，需以独立版本 socket 隔离执行所有者",
            );
          await verifyAgyReads(peer);
          await save("agy", {
            ...base,
            businessRead: true,
            phase: "protected",
            protectedNativeExecution: true,
            reason:
              "原生 ACP 由当前执行进程持有；控制服务直接更新，现有调用继续使用原执行端",
            blockers: blockerSummary(actual),
          });
          return;
        }
        await save("agy", {
          ...base,
          phase: "updating",
          blockers: blockerSummary(actual),
        });
        const response =
          actual.updateProtocol === 1
            ? await peer.call("update/prepare", {
                generation: target.generation,
                integrity: target.integrity,
              })
            : await peer.call("shutdown");
        if (response?.waiting || response?.replaced === false) {
          await save("agy", {
            ...base,
            phase: response?.protected ? "protected" : "failed",
            error: response?.protected
              ? undefined
              : "原 Worker 未完成请求交接，保留原进程与请求；需要支持交接协议的执行端",
            blockers: blockerSummary(actual),
            reason: response.reason,
          });
          return;
        }
        for (
          let attempt = 0;
          !peer.socket.destroyed && attempt < 200;
          attempt++
        )
          await delay(50);
        if (!peer.socket.destroyed) throw new Error("AGY 交接停止超时");
        peer.close();
      }
      if (closed) return;
      const latest = await readTarget(config);
      if (
        latest?.withdrawn ||
        latest?.generation !== target.generation ||
        latest?.integrity !== target.integrity
      )
        return;
      if (
        (await runtimeRevision(target.payload.revision.entry)).hash !==
        target.payload.revision.hash
      )
        throw new Error("磁盘构建与已发布目标不一致");
      const cli = await cliIdentity(locate);
      base.diskCli = cli;
      if (digest(cli) !== digest(target.payload.cli))
        throw new Error("磁盘 AGY 身份与目标不一致");
      await launch(
        { ...backend, executable: cli.realpath },
        config,
        version,
        location,
      );
      for (let attempt = 0; !closed && attempt < 200; attempt++) {
        peer = await open();
        if (peer) break;
        await delay(50);
      }
      if (!peer) throw new Error("AGY 后继 Worker 启动超时");
      const actual = (await peer.call("state")).params;
      if (!matchesTarget(actual.deployment, target) || !actual.ready)
        throw new Error(actual.error || "AGY 后继 Worker 身份未通过验收");
      await save("agy", {
        ...base,
        phase: "updating",
        reason: "后继已连接，正在核对业务读取",
        actual: {
          pid: actual.pid,
          revision: actual.revision,
          deployment: actual.deployment,
          cli: actual.cli,
          acp: actual.acp,
          startedAt: actual.startedAt,
        },
      });
    } catch (error) {
      await save("agy", {
        ...base,
        phase: "failed",
        error: error.message,
        failedAt: Date.now(),
      });
    } finally {
      peer?.close();
      await release();
    }
  }
  async function run() {
    let target = await readTarget(config);
    if (closed) return;
    if (!target && config.upstreamUrl)
      target = await publishTarget(config, { locate });
    if (!target) return;
    if (status.generation !== target.generation) status.phase = "updating";
    status.generation = target.generation;
    if (target.withdrawn) {
      status = {
        generation: target.generation,
        phase: "withdrawn",
        components: {},
      };
      const backend = target.payload.backends.find(
        (b) => b.id === "agy" && b.enabled,
      );
      if (backend) {
        const peer = await connectIpc(
          workerLocation(backend.stateDir).socket,
        ).catch(() => null);
        try {
          if (peer && (await peer.call("state")).params.updateProtocol === 1)
            await peer.call("update/cancel");
        } finally {
          peer?.close();
        }
      }
      await persist();
      changed();
      return;
    }
    const configured = await createBackendConfiguration(config).read();
    if (
      digest(configured.backends) !== digest(target.payload.backends) &&
      (await runtimeRevision(target.payload.revision.entry)).hash ===
        target.payload.revision.hash
    )
      target = await publishTarget(config, {
        locate,
        expectedGeneration: target.generation,
      });
    status.required = target.payload.backends
      .filter((b) => b.enabled && b.id === "agy")
      .map((b) => b.id);
    const backend = target.payload.backends.find(
      (b) => b.id === "agy" && b.enabled,
    );
    if (backend) {
      try {
        const cli = await cliIdentity(locate);
        status.diskCli = cli;
        if (
          digest(cli) !== digest(target.payload.cli) &&
          (await runtimeRevision(target.payload.revision.entry)).hash ===
            target.payload.revision.hash
        )
          target = await publishTarget(config, { locate });
        await agy(target, backend);
      } catch (error) {
        await save("agy", {
          generation: target.generation,
          phase: "failed",
          error: error.message,
          failedAt: Date.now(),
        });
      }
    } else delete status.components.agy;
    status.generation = target.generation;
    delete status.error;
    const currentComponents = Object.values(status.components).filter(
      (component) => component.generation === target.generation,
    );
    status.phase = currentComponents.every((s) =>
      ["synced", "protected"].includes(s.phase),
    )
      ? "synced"
      : currentComponents.some((s) => s.phase === "failed")
        ? "failed"
        : "updating";
    await persist();
    changed();
  }
  function reconcile() {
    if (closed) return Promise.resolve();
    if (!operation)
      operation = run()
        .catch(async (error) => {
          status.phase = "failed";
          status.error = error.message;
          await persist();
          changed();
        })
        .finally(() => {
          operation = undefined;
        });
    return operation;
  }
  return {
    state: () => status,
    reconcile,
    retry() {
      for (const component of Object.values(status.components))
        if (component.phase === "failed") component.phase = "updating";
      return reconcile();
    },
    recordComponent: save,
    async start() {
      const saved = await readFile(statusPath, "utf8").catch(() => null);
      if (saved) status = JSON.parse(saved);
      if (timer) return reconcile();
      await mkdir(join(config.configDir, "updates"), {
        recursive: true,
        mode: 0o700,
      });
      try {
        watcher = watchDirectory(
          join(config.configDir, "updates"),
          (_event, file) => {
            if (file === "target.json") reconcile();
          },
        );
        watcher.on("error", () => watcher.close());
      } catch (error) {
        if (!["EMFILE", "ENOSPC"].includes(error.code)) throw error;
        status.watchError = {
          code: error.code,
          message: error.message,
          intervalMs: interval,
        };
      }
      timer = setInterval(() => reconcile(), interval);
      timer.unref();
      await reconcile();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      watcher?.close();
      await operation;
    },
  };
}
export function blockerSummary(state) {
  return Object.fromEntries(
    [
      "activeTurns",
      "backgroundTasks",
      "delegationTasks",
      "queuedInputs",
      "compactions",
      "questions",
      "internalCommands",
    ]
      .map((key) => [
        key,
        Array.isArray(state[key])
          ? state[key].length
          : Object.keys(state[key] || {}).length,
      ])
      .filter(([, count]) => count),
  );
}

async function verifyAgyReads(peer) {
  const models = await peer.call("rpc", {
    method: "model/list",
    params: {},
  });
  const config = await peer.call("rpc", {
    method: "config/read",
    params: {},
  });
  const threads = await peer.call("rpc", {
    method: "thread/list",
    params: { limit: 1 },
  });
  if (
    !Array.isArray(models?.data) ||
    !models.data.length ||
    !config?.config ||
    !Array.isArray(threads?.data)
  )
    throw new Error("AGY 必要业务读取未通过");
}
