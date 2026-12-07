export function delegationSnapshot(state, configured) {
  if (state.params.delegationSettings) return state;
  return {
    ...state,
    params: {
      ...state.params,
      delegationSettings: configured,
      delegationSettingsStatus: configured ? "ready" : "unavailable",
    },
  };
}
