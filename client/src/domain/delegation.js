export const delegationLabels = {
  accepted: "已受理",
  starting: "正在启动",
  running: "运行中",
  waiting: "等待确认",
  completed: "执行已结束",
  failed: "执行失败",
  interrupted: "已停止",
  stopped_by_user: "已停止",
  unknown: "待核对",
};

export function acceptsDelegation(state, backendId) {
  return state.delegationSettings?.delegates?.[backendId]?.enabled === true;
}

export function nativeDelegationTarget(state) {
  if (!state.nativeDelegation || state.backendId === "agy") return null;
  const peer = state.backendId === "codex" ? "claude" : "codex";
  return state.backends.find(({ id }) => id === peer);
}

export function canUseNativeDelegation(state) {
  return (
    Boolean(nativeDelegationTarget(state)) &&
    !delegationUnavailableReason(state)
  );
}

export function delegationUnavailableReason(state) {
  const target = nativeDelegationTarget(state);
  if (!target) return "委派执行端不可用";
  if (!state.delegationSettings)
    return state.deployment?.phase === "failed"
      ? "委派配置同步失败，请在设置中重试服务更新"
      : "委派配置尚未取得，请重新连接；仍无法读取时在设置中重试服务更新";
  if (!target.enabled) return `${target.name} 后端未启用`;
  if (!acceptsDelegation(state, target.id))
    return `启用 ${target.name} 的接收委派后可用`;
  if (target.ready !== true) return `${target.name} 尚未连接`;
  return "";
}
