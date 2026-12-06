import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { isApiStatus } from "./api";
import { clerkConfig } from "./clerk";

import { router } from "./routes";
import "./styles.css";

const ClerkAppProvider = lazy(() =>
  import("./ClerkAppProvider").then((module) => ({ default: module.ClerkAppProvider })),
);

function handleUnauthorized(error: unknown) {
  if (isApiStatus(error, 401) && router.state.location.pathname !== "/login") {
    void router.navigate("/login", { replace: true }).then(() => queryClient.clear());
  }
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handleUnauthorized }),
  mutationCache: new MutationCache({ onError: handleUnauthorized }),
  defaultOptions: { queries: { retry: false } },
});

const root = document.getElementById("root");
if (!root) throw new Error("App root is missing.");

const app = (
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>
);

createRoot(root).render(
  <StrictMode>
    {clerkConfig ? (
      <Suspense fallback={null}>
        <ClerkAppProvider publishableKey={clerkConfig.publishableKey}>{app}</ClerkAppProvider>
      </Suspense>
    ) : (
      app
    )}
  </StrictMode>,
);
