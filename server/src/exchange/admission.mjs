import { randomUUID, createHash } from "node:crypto";
import { bindingId, factId } from "./identity.mjs";
import { snapshotPolicy, permits } from "./policy.mjs";
import { initialDelivery } from "./initial-delivery.mjs";

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function createAdmission({ db, get, put, bind, transaction }) {
  return function admit(request) {
    const {
      from,
      to,
      namespace,
      key,
      body,
      required = [],
      layers,
      fulfillment = "none",
      work = false,
    } = request;
    if (!namespace || !key || typeof body !== "string")
      throw new Error("Invalid Exchange request");
    const actor = request.actor ?? from;
    const owner = bindingId(actor.runtimeId, actor.threadId);
    const fingerprint = digest({
      to:
        request.routeKey ??
        (to && { runtimeId: to.runtimeId, threadId: to.threadId }),
      body,
      required,
      fulfillment,
      work,
      replyTo: request.replyTo ?? null,
    });
    return transaction(() => {
      const previous = db
        .prepare(
          "SELECT * FROM requests WHERE runtime=? AND binding=? AND namespace=? AND key=?",
        )
        .get(actor.runtimeId, owner, namespace, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new Error("Conflicting Exchange idempotency key");
        return get("exchange", previous.exchange_id);
      }
      const policy = snapshotPolicy(layers);
      if (!permits(policy, required))
        throw new Error("Exchange capability denied by policy intersection");
      const id = request.id ?? randomUUID();
      if (get("exchange", id))
        throw new Error("Exchange identity already exists");
      const taskId = request.taskId ?? factId("task", id);
      const task = get("task", taskId);
      const taskOwner = request.taskOwner ?? owner;
      if (task && task.owner !== taskOwner)
        throw new Error("Task owner mismatch");
      const generation = request.generationId ?? null;
      const destination = to
        ? bind(to, request.targetGenerationId ?? null)
        : null;
      if (from) bind(from, generation);
      if (!task)
        put("task", {
          id: taskId,
          owner: taskOwner,
          workVisible: request.workVisible ?? work,
          constraints: policy.layers.task,
          delegated: request.delegated ?? work,
          nativeParent: request.nativeParent ?? null,
        });
      const deliveryId = factId("delivery", id);
      const interactionId = factId("interaction", id);
      const executionWorkId = work ? factId("work", id) : null;
      const exchange = {
        id,
        taskId,
        initiator: owner,
        from: from ? bindingId(from.runtimeId, from.threadId) : null,
        to: destination,
        body,
        replyTo: request.replyTo ?? null,
        acceptedAt: new Date().toISOString(),
        deliveryId,
        interactionId,
        executionWorkId,
        evidenceId: null,
        contract: { fulfillment, required, policySnapshot: policy },
        envelope: request.envelope ?? null,
      };
      put("exchange", exchange);
      put("delivery", initialDelivery(db, put, request, deliveryId, id));
      put("interaction", {
        id: interactionId,
        exchangeId: id,
        phase: fulfillment === "peer_reply" ? "waiting_peer" : "none",
      });
      if (work)
        put("execution_work", {
          id: executionWorkId,
          exchangeId: id,
          phase: "accepted",
        });
      db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?)").run(
        actor.runtimeId,
        owner,
        namespace,
        key,
        fingerprint,
        id,
      );
      return exchange;
    });
  };
}
