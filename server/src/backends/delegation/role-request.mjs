import { join } from "node:path";
import { readAgyRole, saveAgyRole } from "../agy/role-settings.mjs";

export function delegationRoleRequest(method, directory, content) {
  const role = method.endsWith("/read") ? readAgyRole : saveAgyRole;
  return role(join(directory, "delegation"), content);
}
