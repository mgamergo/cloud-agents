import type { Me } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useClerk } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, ListChecks, LogOut, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { Link, NavLink, useNavigate, useOutletContext } from "react-router";
import { getModels, getRepos, getTasks, logout, requestMessage } from "../api";
import { clerkConfig } from "../clerk";

export async function endSession(
  signOutIdentity: (() => Promise<void>) | undefined,
  logoutApi: () => Promise<void>,
): Promise<void> {
  // Clear the identity provider first: if it fails, the app session must remain usable for a retry.
  await signOutIdentity?.();
  await logoutApi();
}

function useSignOut(signOutIdentity?: () => Promise<void>) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => endSession(signOutIdentity, logout),
    onSuccess: async () => {
      await navigate("/login", { replace: true });
      queryClient.clear();
    },
  });
}

function ClerkSignOut({ children }: { children: (signOut: ReturnType<typeof useSignOut>) => ReactNode }) {
  const clerk = useClerk();
  const signOut = useSignOut(() => {
    if (!clerk.loaded) return Promise.reject(new Error("Clerk is still loading."));
    return clerk.signOut(() => Promise.resolve());
  });
  return children(signOut);
}

function PlainSignOut({ children }: { children: (signOut: ReturnType<typeof useSignOut>) => ReactNode }) {
  return children(useSignOut());
}

function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}

export function AppShell({ children }: { children?: ReactNode }) {
  const me = useOutletContext<Me>();
  const repos = useQuery({ queryKey: ["repos"], queryFn: ({ signal }) => getRepos(signal) });
  useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const tasks = useQuery({
    queryKey: ["shell-tasks"],
    queryFn: ({ signal }) => getTasks(null, signal),
    // Keep the running count honest while runs are active; stop polling once everything has settled.
    refetchInterval: (query) =>
      query.state.data?.items.some((task) => task.runs.some((run) => !isTerminal(run.status)))
        ? 5_000
        : false,
  });
  const running = (tasks.data?.items ?? []).reduce(
    (count, task) => count + task.runs.filter((run) => !isTerminal(run.status)).length,
    0,
  );
  const SignOut = clerkConfig ? ClerkSignOut : PlainSignOut;

  return (
    <div className="app-shell">
      <aside className="rail">
        <Link className="brand" to="/" aria-label="Cloud Agents home">
          <span className="brand-mark" aria-hidden="true" /> Cloud Agents
        </Link>
        <nav className="rail-nav" aria-label="Main">
          <NavLink to="/" end>
            <Home size={16} aria-hidden="true" /> Home
          </NavLink>
          <NavLink to="/#tasks">
            <ListChecks size={16} aria-hidden="true" /> Tasks
            {running > 0 && <span className="count">{running} running</span>}
          </NavLink>
          <NavLink to="/models">
            <Sparkles size={16} aria-hidden="true" /> Models
          </NavLink>
        </nav>
        <div className="rail-repos">
          <h2>Repositories</h2>
          {(repos.data?.items ?? []).map((repo) => (
            <Link
              key={repo.fullName}
              to={`/?repo=${encodeURIComponent(repo.fullName)}`}
              title={repo.fullName}
            >
              <span>{repo.fullName.split("/")[1] ?? repo.fullName}</span>
              <small>{repo.defaultBranch}</small>
            </Link>
          ))}
        </div>
        <SignOut>
          {(signOut) => (
            <div className="me">
              <span className="avatar" aria-hidden="true">
                {initials(me.name)}
              </span>
              <div className="me-copy" title={me.name}>
                <b>{me.name}</b>
                <small>Signed in</small>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Sign out"
                onClick={() => signOut.mutate()}
                disabled={signOut.isPending}
              >
                <LogOut size={16} aria-hidden="true" />
              </button>
              {signOut.isError && (
                <span role="alert" className="sr-only">
                  {requestMessage(signOut.error, "Could not sign out. Try again.")}
                </span>
              )}
            </div>
          )}
        </SignOut>
      </aside>
      <main className="main-panel">{children}</main>
    </div>
  );
}
