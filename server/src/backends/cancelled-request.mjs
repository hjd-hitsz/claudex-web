// 适配器在异步预处理之后检查调用者生命周期，避免超时读取继续提交到原生服务。
export function checkRequestLifetime(client) {
  client?.signal?.throwIfAborted();
}
