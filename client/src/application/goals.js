import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { isCompacting } from "../domain/compaction.js";
import {
  codeLineContext,
  sameDraftText,
} from "../domain/code-line-reference.js";

// 后端持有目标事实；请求代次与持久修订防止迟到读取覆盖新投影。
export function createGoals({ get, set, rpc, navigation, onEvent }) {
  const revisions = new Map();
  const pending = new Map();
  const goalVersions = new Map();
  function apply(id, goal, version = goal?.revision) {
    if (Number.isSafeInteger(version)) {
      if (version < (goalVersions.get(id) ?? 0)) return;
      goalVersions.set(id, version);
    }
    set({
      goals: { ...get().goals, [id]: goal },
      ...(Number.isSafeInteger(version) && {
        goalRevisions: { ...get().goalRevisions, [id]: version },
      }),
      goalErrors: { ...get().goalErrors, [id]: "" },
    });
  }
  onEvent(({ method, params: p = {} }) => {
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      revisions.set(p.threadId, (revisions.get(p.threadId) || 0) + 1);
      apply(p.threadId, p.goal ?? null, p.revision);
    }
  });
  async function refreshGoal(id = get().current?.id) {
    if (!id || pending.has(id)) return;
    const revision = (revisions.get(id) || 0) + 1;
    revisions.set(id, revision);
    try {
      const { goal, revision: goalRevision } = await rpc("thread/goal/get", {
        threadId: id,
      });
      if (revisions.get(id) === revision) {
        apply(id, goal, goalRevision);
        set({ goalErrors: { ...get().goalErrors, [id]: "" } });
      }
    } catch (error) {
      if (revisions.get(id) === revision)
        set({ goalErrors: { ...get().goalErrors, [id]: error.message } });
    }
  }
  async function updateGoal(id, params, clear = false) {
    if (pending.has(id)) return false;
    const s = get();
    if (
      !s.connected ||
      s.loading ||
      isCompacting(s.compactions[id]) ||
      s.busy ||
      (s.threadAccess?.threadId === id && s.threadAccess.status !== "ready")
    )
      throw new Error("请等待连接和当前操作就绪后修改目标。");
    pending.set(id, true);
    set({ goalBusy: { ...get().goalBusy, [id]: true } });
    const revision = (revisions.get(id) || 0) + 1;
    revisions.set(id, revision);
    try {
      const result = await rpc(
        clear ? "thread/goal/clear" : "thread/goal/set",
        {
          threadId: id,
          origin: "user",
          ...(resourceTarget(id).backendId === "agy" && {
            expectedRevision:
              s.goalRevisions?.[id] ?? s.goals[id]?.revision ?? 0,
            expectedGoalId: s.goals[id]?.id ?? null,
            mutationId: crypto.randomUUID(),
          }),
          ...params,
        },
      );
      if (result.conflict) {
        apply(id, result.goal ?? null, result.revision);
        throw Object.assign(new Error(result.error.message), {
          code: result.error.code,
        });
      }
      if (revisions.get(id) === revision)
        apply(id, result.goal ?? null, result.revision);
      set({ goalErrors: { ...get().goalErrors, [id]: "" } });
      return true;
    } finally {
      pending.delete(id);
      set({ goalBusy: { ...get().goalBusy, [id]: false } });
    }
  }
  let submitting = false;
  async function submitGoal(confirmed = false) {
    const s = get();
    if (
      submitting ||
      s.busy ||
      s.loading ||
      (!s.draft.trim() && !s.attachments.length)
    )
      return false;
    if (!confirmed && s.current && s.goals[s.current.id]) {
      set({
        modal: {
          type: "command",
          view: "goal-replace",
          thread: s.current,
          draft: s.draft,
        },
      });
      return false;
    }
    if (s.draft.trim().length > 4000)
      throw new Error("任务目标最多 4000 个字符。");
    submitting = true;
    try {
      const thread = await navigation.ensureThread();
      if (get().current?.id !== thread.id) return false;
      let objective = s.draft.trim();
      for (const attachment of s.attachments) {
        if (attachment.kind === "code-line") {
          objective += "\n\n" + codeLineContext(attachment);
          continue;
        }
        if (!attachment.path) {
          const result = await rpc("fs/uploadAttachment", {
            name: attachment.name,
            dataBase64: attachment.dataUrl.slice(
              attachment.dataUrl.indexOf(",") + 1,
            ),
          });
          attachment.path = result.path;
        }
        objective += `\n[${attachment.name}](${attachment.path})`;
      }
      if (objective.length > 4000)
        throw new Error("目标及附件引用最多 4000 个字符。");
      const saved = await updateGoal(thread.id, {
        objective,
        status: "active",
        ...(resourceTarget(thread.id).backendId === "agy" && {
          replace: Boolean(s.goals[thread.id]),
        }),
      });
      if (saved && get().current?.id === thread.id) {
        set({ goalMode: false });
        if (sameDraftText(get().draft, s.draft)) {
          set({
            draft: "",
            attachments: get().attachments.filter(
              (a) => a.kind !== "code-line" && !s.attachments.includes(a),
            ),
          });
          localStorage.removeItem("cx-draft-" + thread.id);
        }
      }
      return saved;
    } finally {
      submitting = false;
    }
  }
  return { refreshGoal, updateGoal, submitGoal };
}
