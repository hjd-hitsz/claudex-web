export async function listBackendThreads(
  params,
  { instances, instance, call },
) {
  const ids = [...instances.values()]
    .filter((i) => i.backend.enabled)
    .map((i) => i.backend.id);
  const position = params.cursor
    ? JSON.parse(decodeURIComponent(params.cursor))
    : { index: 0 };
  const errors = [];
  while (position.index < ids.length) {
    const backendId = ids[position.index];
    try {
      const entry = instance(backendId);
      const page = await call(entry, "thread/list", {
        ...params,
        cursor: position.cursor,
      });
      const next = page.nextCursor
        ? { ...position, cursor: page.nextCursor }
        : { index: position.index + 1 };
      return {
        ...page,
        backendErrors: errors,
        nextCursor:
          next.index < ids.length
            ? encodeURIComponent(JSON.stringify(next))
            : null,
      };
    } catch (error) {
      errors.push({ backendId, message: error.message });
      position.index++;
      delete position.cursor;
    }
  }
  return { data: [], nextCursor: null, backendErrors: errors };
}

export async function listReferenceThreads(
  params,
  { instances, call, conversations },
) {
  const [activity, pages] = await Promise.all([
    conversations.listActivity(),
    Promise.allSettled(
      [...instances.values()]
        .filter(
          ({ backend, adapter, changing }) =>
            backend.enabled && adapter?.ready && !changing,
        )
        .map(async (entry) => {
          const { data } = await call(entry, "thread/list", {
            limit: 25,
            archived: false,
            ...(params.query && { searchTerm: params.query.slice(0, 256) }),
          });
          if (instances.get(entry.backend.id) !== entry || entry.changing)
            throw new Error("目标会话运行时已变更");
          return data
            .map((thread) =>
              conversations.catalogRecord(thread, entry.backend.id),
            )
            .filter(({ archived }) => !archived);
        }),
    ),
  ]);
  const byId = new Map(
    activity.activities.map(({ threadId, ...status }) => [threadId, status]),
  );
  return {
    data: pages.flatMap((page) =>
      page.status === "fulfilled"
        ? page.value.map((thread) => ({ ...thread, ...byId.get(thread.id) }))
        : [],
    ),
    complete:
      activity.complete && pages.every(({ status }) => status === "fulfilled"),
  };
}

export function conversationCatalogRequests(
  conversations,
  instances,
  call,
  method,
  params,
) {
  if (method === "lan/conversations/resolve")
    return conversations.resolve(params.address);
  if (method === "lan/conversations/directory")
    return listReferenceThreads(params, { instances, call, conversations });
}
