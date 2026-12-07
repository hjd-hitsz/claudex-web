// Execution-affecting environment is carried identically across Web, Exchange
// and Worker. Targets persist its digest; launcher option files remain private.
export function executionEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|LANG|LC_ALL|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_(?:FILE|DIR)|(?:HTTP|HTTPS|ALL|NO)_PROXY|(?:http|https|all|no)_proxy|OPENAI_.*|ANTHROPIC_.*|CLAUDE_CODE_.*|CODEX_.*|CLAUDEX_.*|GEMINI_.*|GOOGLE_.*|XDG_.*|DBUS_SESSION_BUS_ADDRESS)$/.test(
        key,
      ),
    ),
  );
}

export function applyExecutionEnvironment(environment) {
  for (const key of Object.keys(executionEnvironment()))
    if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
}
