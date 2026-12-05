import { parentPort } from "node:worker_threads";
import { createFileSearchIndex } from "./file-search-index.mjs";

const search = createFileSearchIndex();
parentPort.on("message", async ({ id, params }) => {
  try {
    parentPort.postMessage({ id, result: await search.search(params) });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: { message: error.message, name: error.name, code: error.code },
    });
  }
});
parentPort.on("close", () => search.close());
