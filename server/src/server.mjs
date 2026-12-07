import { readTarget, publishTarget } from "./updates/target.mjs";
import { readConfig } from "./config.mjs";
import { readTls } from "./tls.mjs";
import { createAuthentication } from "./auth.mjs";
import { readVersion } from "./version.mjs";
import { createWebApplication } from "./application.mjs";
import { migrateProductConfig } from "./product-config.mjs";
const config = readConfig();
await migrateProductConfig(config);
try {
  if (!(await readTarget(config))) await publishTarget(config);
} catch (error) {
  console.error("执行服务部署目标等待核对：", error.message);
}
const tls = await readTls(config);
const authentication = await createAuthentication(config);
const application = createWebApplication({
  config,
  tls,
  authentication,
  version: readVersion(),
  persistentExchanges: true,
});
try {
  await application.start();
} catch (error) {
  await application.close().catch((closingError) => {
    console.error(closingError);
  });
  throw error;
}
let closing;
function shutdown() {
  closing ||= application.close().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
console.log(
  `Claudex Web listening on https://${config.host}:${application.server.address().port}`,
);
