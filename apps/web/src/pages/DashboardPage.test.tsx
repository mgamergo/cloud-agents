import type { TaskList } from "@ca/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { expect, it } from "vitest";
import { DashboardPage } from "./DashboardPage";

it("disables Load more while a dashboard refresh is in flight", async () => {
  const client = new QueryClient();
  const queryKey = ["tasks"];
  const firstPage: TaskList = { items: [], nextCursor: "next" };
  client.setQueryData(queryKey, { pages: [firstPage], pageParams: [null] });

  let release: (page: TaskList) => void = () => {};
  const refresh = client.fetchInfiniteQuery({
    queryKey,
    initialPageParam: null,
    getNextPageParam: (page) => page.nextCursor,
    queryFn: () =>
      new Promise<TaskList>((resolve) => {
        release = resolve;
      }),
  });

  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Routes>
            <Route element={<Outlet context={{ id: "dev:viewer", name: "Viewer" }} />}>
              <Route index element={<DashboardPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/<button [^>]*disabled=""[^>]*>Load more<\/button>/);
  } finally {
    release(firstPage);
    await refresh;
    client.clear();
  }
});
