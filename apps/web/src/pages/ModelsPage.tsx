import { useQuery } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { getModels, requestMessage } from "../api";
import { Empty } from "../ui/Empty";

export function ModelsPage() {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  return (
    <div className="models-page">
      <header>
        <h1>Models</h1>
        <p className="text-muted">
          The models agents can use on this deployment. Choose one or more when you start a task. Prices are
          in US dollars per million tokens; cache prices are estimates because they depend on the provider.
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
                  <b>${model.inputPerMTok}</b>input
                </span>
                <span>
                  <b>${model.outputPerMTok}</b>output
                </span>
                <span>
                  <b>${model.cacheReadPerMTok}</b>cached input
                </span>
                <span>
                  <b>${model.cacheWritePerMTok}</b>cache write
                </span>
              </div>
              {model.isDefault && <span className="pill ok">Default</span>}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
