const flatten = (options) =>
  (options || []).flatMap((entry) => entry.options || [entry]);

export function acpConfiguration(response) {
  const options = response.configOptions || [];
  const model = options.find(({ category }) => category === "model");
  const effort = options.find(({ category }) => category === "thought_level");
  const choices = flatten(model?.options);
  const efforts = new Map(
    flatten(effort?.options).map((item) => [item.value, item]),
  );
  const available = response.models?.availableModels;
  const variants = new Map();
  for (const { modelId } of available || []) {
    const family =
      choices.find(({ value }) => value === modelId) ||
      choices
        .filter(({ value }) => modelId.startsWith(value + "-"))
        .sort((a, b) => b.value.length - a.value.length)[0];
    if (!family) continue;
    if (!variants.has(family.value)) variants.set(family.value, []);
    if (family.value !== modelId)
      variants.get(family.value).push(modelId.slice(family.value.length + 1));
  }
  return {
    model: model?.currentValue,
    effort: effort?.currentValue,
    modelOptionId: model?.id,
    effortOptionId: effort?.id,
    mode: options.find(({ category }) => category === "mode"),
    models: choices
      .filter(({ value }) => !Array.isArray(available) || variants.has(value))
      .map(({ value, name, description }) => {
        const current = model.currentValue === value;
        const supported =
          variants.get(value) || (current ? [...efforts.keys()] : []);
        const ordered = [
          ...[...efforts.keys()].filter((id) => supported.includes(id)),
          ...supported.filter((id) => !efforts.has(id)),
        ];
        return {
          id: value,
          model: value,
          displayName: name,
          description,
          isDefault: current,
          supportedReasoningEfforts: ordered.map((id) => ({
            reasoningEffort: id,
            description: efforts.get(id)?.description,
          })),
          defaultReasoningEffort:
            current && supported.includes(effort?.currentValue)
              ? effort.currentValue
              : undefined,
        };
      }),
  };
}

export function updateAcpConfiguration(entry, response) {
  entry.options = response.configOptions || entry.options;
  entry.modelState = response.models || entry.modelState;
  entry.modes = response.modes || entry.modes;
  if (response.currentModeId && entry.modes)
    entry.modes.currentModeId = response.currentModeId;
  entry.config = acpConfiguration({
    configOptions: entry.options,
    models: entry.modelState,
  });
  if (
    response.currentModeId ||
    (entry.modes?.currentModeId && !entry.config.mode)
  )
    entry.config.mode = {
      currentValue: response.currentModeId || entry.modes.currentModeId,
    };
}
export async function applyAcpSelection(entry, input, session) {
  const previous = entry.config;
  const { mode, modelOptionId, models: choices } = previous;
  const setOption = async (configId, value) =>
    updateAcpConfiguration(
      entry,
      await entry.client.call("session/set_config_option", {
        sessionId: entry.nativeId,
        configId,
        value,
      }),
    );
  const modeValue =
    (input.mode ?? session.mode) === "plan" ? "plan" : "default";
  const model = input.model || session.model;
  const selectedEffort =
    input.effort || (model === session.model ? session.effort : "");
  let modelAttempted = false;
  let effortAttempted = false;
  try {
    if (model && model !== previous.model) {
      if (!modelOptionId || !choices?.some((choice) => choice.model === model))
        throw new Error("所选 agy 模型已不可用");
      modelAttempted = true;
      await setOption(modelOptionId, model);
      if (entry.config.model !== model)
        throw new Error(
          `Antigravity 未应用所选模型「${model}」，请刷新模型目录后重试`,
        );
    }
    const { effortOptionId, effort } = entry.config;
    if (selectedEffort && effort !== selectedEffort) {
      if (effortOptionId) {
        effortAttempted = true;
        await setOption(effortOptionId, selectedEffort);
      }
      if (entry.config.effort !== selectedEffort)
        throw new Error(
          `Antigravity 未应用推理档位「${selectedEffort}」，请重新选择档位后发送`,
        );
    }
    if (
      !input.preserveMode &&
      (mode || input.mode || session.mode) &&
      mode?.currentValue !== modeValue
    ) {
      await entry.client.call("session/set_mode", {
        sessionId: entry.nativeId,
        modeId: modeValue,
      });
      entry.config.mode = { ...entry.config.mode, currentValue: modeValue };
    }
  } catch (error) {
    try {
      if (modelAttempted) {
        await setOption(modelOptionId, previous.model);
        if (entry.config.model !== previous.model)
          throw new Error("原模型回读不一致");
      }
      if (
        previous.effort &&
        (effortAttempted ||
          (modelAttempted && entry.config.effort !== previous.effort))
      ) {
        await setOption(
          entry.config.effortOptionId ?? previous.effortOptionId,
          previous.effort,
        );
        if (entry.config.effort !== previous.effort)
          throw new Error("原档位回读不一致");
      }
    } catch (rollback) {
      entry.client.close?.();
      throw new AggregateError(
        [error, rollback],
        error.message + "。恢复原设置失败：" + rollback.message,
      );
    }
    throw error;
  }
}
