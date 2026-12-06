import { useQuery } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { getModels, requestMessage } from "../api";
import { Empty } from "../ui/Empty";

export function ModelsPage() {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  return (
    <div className="models-page">
      <header>
        <div className="eyebrow">Model catalog</div>
        <h1>Choose your agents</h1>
        <p className="text-muted">
          Catalog entries enabled by this deployment. Prices are OpenRouter reference rates; provider routing
          can make cache costs estimates.
        </p>
      </header>
      {models.isPending && (
        <Empty>
          <span role="status">Loading models…</span>
        </Empty>
      )}
      {models.isError && (
        <Empty>
          <span role="alert">{requestMessage(models.error, "Could not load models.")}</span>
        </Empty>
      )}
      {models.data && (
        <div className="model-grid">
          {models.data.items.map((model) => (
            <article className="model-card" key={model.id} style={{ "--c": model.hue } as CSSProperties}>
              <h2>
                <i className="dot" style={{ "--c": model.hue } as CSSProperties} />
                {model.label}
              </h2>
              <p>{model.blurb}</p>
              <div className="price-list">
                <span>
                  <b>${model.inputPerMTok}</b>input / Mtok
                </span>
                <span>
                  <b>${model.outputPerMTok}</b>output / Mtok
                </span>
                <span>
                  <b>${model.cacheReadPerMTok}</b>cache read / Mtok
                </span>
                <span>
                  <b>${model.cacheWritePerMTok}</b>cache write / Mtok
                </span>
              </div>
              <span className={`pill ${model.isDefault ? "ok" : "working"}`}>
                {model.isDefault ? "Default" : "Enabled"}
              </span>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
