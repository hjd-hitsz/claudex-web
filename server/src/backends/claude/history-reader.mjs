import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claudeRuntimeEnvironment } from "./provider-environment.mjs";

// 一个读取进程只属于一个后端环境；空闲时释放，失败后下一次读取重新启动。
export function createSessionReader(backend) {
  let child;
  let sequence = 0;
  let idle;
  const pending = new Map();
  function reference(active) {
    for (const handle of [child, child?.stdin, child?.stdout, child?.stderr])
      handle?.[active ? "ref" : "unref"]?.();
  }
  function close(error = new Error("Claude 历史读取已取消")) {
    clearTimeout(idle);
    const previous = child;
    child = undefined;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    previous?.kill();
  }
  function launch() {
    const process = spawn(
      globalThis.process.execPath,
      [fileURLToPath(new URL("./session-worker.mjs", import.meta.url))],
      {
        env: claudeRuntimeEnvironment(backend),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child = process;
    let buffer = "",
      stderr = "";
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    process.stdin.on("error", () => {});
    process.on("error", (error) => {
      if (child === process) close(error);
    });
    process.on("close", () => {
      if (child === process)
        close(new Error(stderr || "Claude 历史读取进程已退出"));
    });
    process.stdout.on("data", (chunk) => {
      if (child !== process) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 128 * 1024 * 1024) {
        close(new Error("Claude 历史响应超过读取限制"));
        return;
      }
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          close(error);
          return;
        }
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.result);
      }
      if (!pending.size) {
        reference(false);
        idle = setTimeout(() => close(), 30000);
        idle.unref();
      }
    });
  }
  const read = (operation, ...args) =>
    new Promise((resolve, reject) => {
      clearTimeout(idle);
      if (!child) launch();
      reference(true);
      const id = ++sequence;
      const timer = setTimeout(
        () => close(new Error("读取 Claude 历史超时，请重试读取")),
        30000,
      );
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, operation, args }) + "\n");
    });
  read.close = close;
  return read;
}
