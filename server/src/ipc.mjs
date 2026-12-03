import { lstat, mkdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { MAX_RPC_MESSAGE_BYTES } from "../../shared/rpc-limits.mjs";

export async function privateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error("执行服务 IPC 目录须由当前用户持有且权限为 0700");
}

export function receiveIpc(
  socket,
  receive,
  maxBytes = MAX_RPC_MESSAGE_BYTES * 2,
) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > maxBytes && !buffer.includes("\n")) {
      socket.destroy(new Error("执行服务 IPC 消息超过大小限制"));
      return;
    }
    let end;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > maxBytes) {
        socket.destroy(new Error("执行服务 IPC 消息超过大小限制"));
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy(new Error("执行服务 IPC 消息无效"));
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        socket.destroy(new Error("执行服务 IPC 消息无效"));
        return;
      }
      receive(message);
    }
    if (Buffer.byteLength(buffer) > maxBytes)
      socket.destroy(new Error("执行服务 IPC 消息超过大小限制"));
  });
}
export function sendIpc(socket, packet) {
  if (!socket.destroyed) socket.write(JSON.stringify(packet) + "\n");
}

export async function connectIpc(path, event) {
  const info = await lstat(path);
  if (!info.isSocket() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error("执行服务 IPC socket 须由当前用户持有且权限为 0600");
  const socket = createConnection(path);
  const pending = new Map();
  let nextId = 0;
  receiveIpc(socket, (packet) => {
    if (packet.event) return event?.(packet.event);
    const call = pending.get(packet.id);
    if (!call) return;
    pending.delete(packet.id);
    clearTimeout(call.timer);
    if (packet.error) call.reject(new Error(packet.error));
    else call.resolve(packet.result);
  });
  socket.on("error", () => {});
  socket.once("close", () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("执行服务连接已断开"));
    }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    call(method, params, timeout = 30000) {
      return new Promise((resolve, reject) => {
        if (socket.destroyed) return reject(new Error("执行服务连接已断开"));
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("执行服务请求超时"));
        }, timeout);
        pending.set(id, { resolve, reject, timer });
        sendIpc(socket, { id, method, params });
      });
    },
    close: () => socket.destroy(),
  };
}
