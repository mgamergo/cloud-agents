import { useQuery } from "@tanstack/react-query";
import { createBrowserRouter, Navigate, Outlet } from "react-router";
import { isApiStatus, meQuery, requestMessage } from "./api";
import { AppShell } from "./components/AppShell";
import { DashboardPage } from "./pages/DashboardPage";
import { LoginPage } from "./pages/LoginPage";
import { ModelsPage } from "./pages/ModelsPage";
import { TaskPage } from "./pages/TaskPage";
import { Button } from "./ui/Button";

function AuthGuard() {
  const session = useQuery(meQuery);
  if (isApiStatus(session.error, 401)) return <Navigate to="/login" replace />;
  if (session.data) return <Outlet context={session.data} />;

  return (
    <main className="page">
      <h1>Cloud Agents</h1>
      {session.isPending && <p role="status">Checking your session…</p>}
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
    children: [
      {
        element: (
          <AppShell>
            <Outlet />
          </AppShell>
        ),
        children: [
          { path: "/", element: <DashboardPage /> },
          { path: "/models", element: <ModelsPage /> },
          { path: "/tasks/:taskId", element: <TaskPage /> },
          {
            path: "/runs/:runId",
            lazy: { Component: async () => (await import("./pages/RunPage")).RunPage },
          },
        ],
      },
    ],
  },
]);
