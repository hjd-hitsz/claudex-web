import { fileURLToPath } from "node:url";
import { runtimeRevision } from "../../runtime-revision.mjs";

const current = runtimeRevision(
  fileURLToPath(new URL("./worker-server.mjs", import.meta.url)),
);
export const workerRevision = () => current;
