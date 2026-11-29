import React from "react";
import { ChevronDown } from "lucide-react";
import {
  useStoreSelector,
  selectModel,
  selectModelChoice,
  report,
} from "../../store.js";
import {
  isModelChoiceHidden,
  modelChoiceLabel,
  modelProviderName,
} from "../../domain/backends.js";

const key = (choice) =>
  JSON.stringify([choice.backendId, choice.providerId, choice.model]);
export const ModelSelect = React.memo(function ModelSelect() {
  const backends = useStoreSelector((state) => state.backends);
  const modelChoices = useStoreSelector((state) => state.modelChoices);
  const models = useStoreSelector((state) => state.models);
  const modelId = useStoreSelector((state) => state.model);
  const backendId = useStoreSelector((state) => state.backendId);
  const catalogue = useStoreSelector((state) =>
    state.backendId === "agy" ? state.agyCatalogueStatus : undefined,
  );
  const providerId = useStoreSelector((state) => state.providerId);
  const active = useStoreSelector((state) =>
    Boolean(state.active[state.current?.id]),
  );
  const locked = useStoreSelector((state) => state.busy || state.loading);
  const backend = backends.find((entry) => entry.id === backendId);
  const choices = (modelChoices || []).filter(
    (choice) =>
      choice.backendId === backendId && !isModelChoiceHidden(backend, choice),
  );
  const selected = modelChoices?.find(
    (choice) =>
      choice.backendId === backendId &&
      choice.providerId === providerId &&
      choice.model === modelId,
  );
  const hidden = isModelChoiceHidden(
    backend,
    selected || {
      ...models.find((model) => model.model === modelId),
      model: modelId,
      providerId,
    },
  );
  const current = hidden ? undefined : selected;
  const providerName = modelProviderName(modelChoices, backendId, providerId);
  const modelLabel = (model) => modelChoiceLabel({ providerName, ...model });
  const selectedLabel = selected
    ? modelChoiceLabel(selected)
    : modelLabel(
        models.find((model) => model.model === modelId) || { model: modelId },
      );
  const unavailable = modelId
    ? hidden
      ? `当前模型已隐藏：${selectedLabel}`
      : `当前模型不可用：${selectedLabel}`
    : choices.length
      ? "请选择模型"
      : "暂无可选模型";
  const catalogueAvailable =
    choices.length > 0 || hidden || backendId === "agy";
  const label =
    catalogue?.status === "failed"
      ? "模型目录读取失败"
      : current
        ? selectedLabel
        : catalogueAvailable
          ? unavailable
          : selectedLabel || "请选择模型";
  return (
    <label className="select-control model-select" title={catalogue?.error}>
      <span className="model-select-value" aria-hidden="true">
        {label}
        {catalogue?.status === "stale" ? " · 目录待更新" : ""}
      </span>
      <select
        aria-label="模型"
        value={current ? key(current) : modelId}
        disabled={locked}
        onChange={(event) => {
          const choice = choices.find(
            (choice) => key(choice) === event.target.value,
          );
          if (choice) selectModelChoice(choice).catch(report);
          else {
            const model = models.find(
              (model) => model.model === event.target.value,
            );
            if (model) selectModel(model);
          }
        }}
      >
        {catalogueAvailable ? (
          <>
            {!current && (
              <option value={modelId} disabled>
                {unavailable}
              </option>
            )}
            {choices.map((choice) => (
              <option
                key={key(choice)}
                value={key(choice)}
                disabled={active && choice.providerId !== providerId}
              >
                {modelChoiceLabel(choice)}
              </option>
            ))}
          </>
        ) : (
          models
            .filter(
              (model) =>
                !isModelChoiceHidden(backend, { ...model, providerId }),
            )
            .map((model) => (
              <option key={model.id} value={model.model}>
                {modelLabel(model)}
              </option>
            ))
        )}
      </select>
      <ChevronDown size={12} />
    </label>
  );
});
