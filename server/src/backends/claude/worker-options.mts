import type {
  WorkerBackend,
  WorkerConfig,
  WorkerOptions,
} from "./worker-protocol.d.mts";
import { networkProxyEnvironment } from "../network-proxy.mjs";

export function createWorkerOptions(
  backend: WorkerBackend,
  config: WorkerConfig,
): WorkerOptions {
  return {
    generation: Date.now(),
    backend,
    runtimeEnv: {
      ...Object.fromEntries(
        [
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_BASE_URL",
          "ANTHROPIC_MODEL",
          "ANTHROPIC_CUSTOM_HEADERS",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "CLAUDE_CODE_EFFORT_LEVEL",
          "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "ALL_PROXY",
          "NO_PROXY",
          "http_proxy",
          "https_proxy",
          "all_proxy",
          "no_proxy",
          "SSL_CERT_FILE",
          "SSL_CERT_DIR",
          "NODE_EXTRA_CA_CERTS",
          "NODE_USE_ENV_PROXY",
          "LANG",
          "LC_ALL",
        ]
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      ),
      ...networkProxyEnvironment(backend.proxy),
    },
    config: {
      codexHome: config.codexHome,
      claudeHome: config.claudeHome,
      configDir: config.configDir,
      backendsFile: config.backendsFile,
      defaultCwd: config.defaultCwd,
      projectlessRoot: config.projectlessRoot,
    },
  };
}
