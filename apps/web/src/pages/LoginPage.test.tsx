import type { Me } from "@ca/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { meQuery } from "../api";
import { LoginPage } from "./LoginPage";

const mutation = vi.hoisted(() => {
  const state: { onSuccess?: (user: Me) => void } = {};
  return state;
});

vi.mock("@tanstack/react-query", async () => ({
  ...(await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query")),
  useMutation(options: { onSuccess: (user: Me) => void }) {
    mutation.onSuccess = options.onSuccess;
    return { isPending: false, isError: false };
  },
}));

it("clears the previous owner's query cache before storing the new dev identity", () => {
  const client = new QueryClient();
  const newOwner = { id: "dev:bob", name: "Bob" };
  client.setQueryData(meQuery.queryKey, { id: "dev:alice", name: "Alice" });
  client.setQueryData(["tasks"], [{ id: "alice-task" }]);
  client.setQueryData(["run", "alice-run"], { id: "alice-run" });

  try {
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const signIn = mutation.onSuccess;
    if (!signIn) throw new Error("missing login callback");
    signIn(newOwner);

    expect(client.getQueryData(meQuery.queryKey)).toEqual(newOwner);
    expect(client.getQueryData(["tasks"])).toBeUndefined();
    expect(client.getQueryData(["run", "alice-run"])).toBeUndefined();
  } finally {
    client.clear();
  }
});
