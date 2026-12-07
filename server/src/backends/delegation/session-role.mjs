export function isSecretarySession(backendId, delegationMode, turn = {}) {
  return (
    !turn.delegation &&
    !turn.review &&
    ["codex", "claude"].includes(backendId) &&
    delegationMode === true
  );
}
