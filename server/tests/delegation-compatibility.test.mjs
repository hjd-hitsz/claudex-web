import test from "node:test";
import assert from "node:assert/strict";
import { delegationSnapshot } from "../src/exchange/delegation-snapshot.mjs";
import { canUseNativeDelegation } from "../../client/src/domain/delegation.js";

test("旧Exchange缺字段时顶层有效配置立即开放委派", () => {
  const backends = ["codex", "claude"].map((id) => ({
    id,
    enabled: true,
    ready: true,
  }));
  const configured = {
    delegates: { codex: { enabled: true }, claude: { enabled: true } },
  };
  const legacy = { params: { backends, nativeDelegation: true } };
  const compatible = delegationSnapshot(legacy, configured);
  assert.equal(compatible.params.delegationSettings, configured);
  assert.equal(compatible.params.delegationSettingsStatus, "ready");
  for (const backendId of ["codex", "claude"])
    assert.equal(
      canUseNativeDelegation({ ...compatible.params, backendId }),
      true,
    );
  assert.equal(legacy.params.delegationSettings, undefined);
  const native = { params: { delegationSettings: configured } };
  assert.equal(delegationSnapshot(native, {}), native);
  assert.equal(
    delegationSnapshot(legacy, undefined).params.delegationSettingsStatus,
    "unavailable",
  );
});
