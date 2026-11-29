const labels = {
  loadSession: "session/load",
  resume: "session/resume",
  close: "session/close",
  appendSystemPrompt: "systemPrompt.append",
};

export function acpCapabilities(response) {
  const agent = response?.agentCapabilities;
  const session = agent?.sessionCapabilities;
  return {
    loadSession: agent?.loadSession === true,
    resume: Boolean(session?.resume),
    close: Boolean(session?.close),
    appendSystemPrompt: [agent?._meta, response?._meta].some(
      (meta) => meta?.antigravity?.systemPrompt?.append === true,
    ),
  };
}

export function requireAcpCapabilities(capabilities, ...keys) {
  const missing = keys.filter((key) => !capabilities[key]);
  if (missing.length)
    throw new Error(
      "Antigravity ACP 缺少所需能力：" +
        missing.map((key) => labels[key]).join("、"),
    );
}
