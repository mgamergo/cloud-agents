import { useQuery } from "@tanstack/react-query";
import { createBrowserRouter, Navigate, Outlet } from "react-router";
import { isApiStatus, meQuery, requestMessage } from "./api";
import { AppShell } from "./components/AppShell";
import { BrandMark } from "./components/Brand";
import { LoginPage } from "./pages/LoginPage";
import { ModelsPage } from "./pages/ModelsPage";
import { TaskRedirect } from "./pages/TaskRedirect";
import { TasksPage } from "./pages/TasksPage";
import { Button } from "./ui/Button";

function AuthGuard() {
  const session = useQuery(meQuery);
  if (isApiStatus(session.error, 401)) return <Navigate to="/login" replace />;
  if (session.data) return <Outlet context={session.data} />;

  return (
    <main className="grid min-h-dvh place-content-center justify-items-center gap-4 px-4 text-center">
      <BrandMark size={28} />
      <h1 className="sr-only">Cloud Agents</h1>
      {session.isPending && (
        <p role="status" className="text-sm text-muted">
          Checking your session…
        </p>
      )}
      {session.isError && (
        <>
          <p role="alert">{requestMessage(session.error, "Could not check your session.")}</p>
          <Button onClick={() => void session.refetch()} loading={session.isFetching}>
            Try again
          </Button>
        </>
      )}
    </main>
  );
}

export const router = createBrowserRouter([
  { path: "/login", element: <LoginPage /> },
  {
    element: <AuthGuard />,
    // Shown only while the run page's code loads on a direct visit.
    HydrateFallback: () => null,
    children: [
      {
        element: (
          <AppShell>
            <Outlet />
          </AppShell>
        ),
        children: [
          { path: "/", element: <TasksPage /> },
          { path: "/models", element: <ModelsPage /> },
          { path: "/tasks/:taskId", element: <TaskRedirect /> },
          {
            path: "/runs/:runId",
            lazy: { Component: async () => (await import("./pages/RunPage")).RunPage },
          },
        ],
      },
    ],
  },
]);
