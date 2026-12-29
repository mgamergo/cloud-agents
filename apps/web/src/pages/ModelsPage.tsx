import { useQuery } from "@tanstack/react-query";
import { getModels, requestMessage } from "../api";
import { Page } from "../components/Page";
import { formatPrice } from "../models";
import { Empty } from "../ui/Empty";

export function ModelsPage() {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  return (
    <Page title="Models" bar={<h1 className="text-sm font-medium">Models</h1>}>
      <div className="grid gap-4">
        <p className="max-w-[75ch] text-sm text-muted">
          Choose one of these models when you start or retry a task. Prices are in US dollars per million
          tokens. Cache prices are estimates because they depend on the provider.
        </p>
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
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-left text-sm">
              <thead className="bg-sunken text-xs text-muted [&_th]:h-9 [&_th]:px-3 [&_th]:font-normal sm:[&_th]:px-4">
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col" className="text-right">
                    Input
                  </th>
                  <th scope="col" className="text-right">
                    Output
                  </th>
                  <th scope="col" className="text-right max-sm:hidden">
                    Cache read
                  </th>
                  <th scope="col" className="text-right max-sm:hidden">
                    Cache write
                  </th>
                </tr>
              </thead>
              <tbody>
                {models.data.items.map((model) => (
                  <tr
                    key={model.id}
                    className="border-t [&_td]:px-3 [&_td]:text-right sm:[&_td]:px-4 [&_td]:tabular-nums"
                  >
                    <th scope="row" className="px-3 py-2.5 font-normal sm:px-4">
                      <span className="flex items-center gap-2 font-medium">
                        {model.label}
                        {model.isDefault && (
                          <span className="rounded border px-1.5 text-xs font-normal text-muted">
                            Default
                          </span>
                        )}
                      </span>
                      <span className="text-muted">{model.blurb}</span>
                    </th>
                    <td>{formatPrice(model.inputPerMTok)}</td>
                    <td>{formatPrice(model.outputPerMTok)}</td>
                    <td className="max-sm:hidden">
                      {model.cacheReadPerMTok ? formatPrice(model.cacheReadPerMTok) : "–"}
                    </td>
                    <td className="max-sm:hidden">
                      {model.cacheWritePerMTok ? formatPrice(model.cacheWritePerMTok) : "–"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Page>
  );
}
