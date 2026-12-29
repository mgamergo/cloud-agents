import type { Me } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useClerk } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, FolderGit2, ListChecks, LogOut, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { Link, NavLink, useNavigate, useOutletContext } from "react-router";
import { getRepos, getTasks, logout, requestMessage } from "../api";
import { clerkConfig } from "../clerk";
import { Button, buttonClass } from "../ui/Button";
import { BrandMark } from "./Brand";

export const NEW_TASK_PATH = "/#new";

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
      // The login page is already mounted and using the public config, so clearing that would strand its query.
      queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== "public-config" });
      queryClient.getMutationCache().clear();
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

const navLink =
  "flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium text-muted transition-colors hover:bg-hover hover:text-ink aria-[current=page]:bg-hover aria-[current=page]:text-ink";

/** Opens the composer from anywhere with a bare "c", unless the person is typing. */
function useNewTaskShortcut() {
  const navigate = useNavigate();
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented)
        return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select")) return;
      event.preventDefault();
      void navigate(NEW_TASK_PATH);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [navigate]);
}

export function AppShell({ children }: { children?: ReactNode }) {
  const me = useOutletContext<Me>();
  const repos = useQuery({ queryKey: ["repos"], queryFn: ({ signal }) => getRepos(signal) });
  const tasks = useQuery({
    queryKey: ["shell-tasks"],
    queryFn: ({ signal }) => getTasks(null, signal),
    // Keep the active count honest while runs are active; stop polling once everything has settled.
    refetchInterval: (query) =>
      query.state.data?.items.some((task) => !isTerminal(task.latestRun.status)) ? 5_000 : false,
  });
  const active = (tasks.data?.items ?? []).filter((task) => !isTerminal(task.latestRun.status)).length;
  const SignOut = clerkConfig ? ClerkSignOut : PlainSignOut;
  useNewTaskShortcut();

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[232px_minmax(0,1fr)]">
      <aside className="sticky top-0 z-30 flex h-12 items-center gap-3 border-b bg-sunken px-4 md:h-dvh md:flex-col md:items-stretch md:gap-4 md:border-r md:border-b-0 md:p-3">
        <Link className="flex h-8 items-center gap-2 font-semibold md:px-2" to="/">
          <BrandMark /> <span className="max-sm:sr-only">Cloud Agents</span>
        </Link>
        <Link className={buttonClass("secondary", "justify-between! max-md:hidden")} to={NEW_TASK_PATH}>
          <span className="flex items-center gap-1.5">
            <Plus size={15} aria-hidden="true" /> New task
          </span>
          <kbd className="rounded border px-1 font-sans text-xs text-muted" title="Keyboard shortcut">
            C
          </kbd>
        </Link>
        <nav className="flex gap-0.5 md:grid" aria-label="Main">
          <NavLink className={navLink} to="/" end>
            <ListChecks size={15} aria-hidden="true" /> Tasks
            {active > 0 && (
              <span className="ml-auto text-xs tabular-nums text-run">
                {active} <span className="max-md:sr-only">active</span>
              </span>
            )}
          </NavLink>
          <NavLink className={navLink} to="/models">
            <Cpu size={15} aria-hidden="true" /> Models
          </NavLink>
        </nav>
        <div className="grid min-h-0 content-start gap-0.5 overflow-auto max-md:hidden">
          <h2 className="px-2 pb-1 text-xs font-medium tracking-normal text-muted">Repositories</h2>
          {(repos.data?.items ?? []).map((repo) => (
            <Link
              key={repo.fullName}
              className="flex h-8 items-center gap-2 rounded-md px-2 text-sm text-muted transition-colors hover:bg-hover hover:text-ink"
              to={`/?repo=${encodeURIComponent(repo.fullName)}#new`}
              title={`New task in ${repo.fullName}`}
            >
              <FolderGit2 size={15} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{repo.fullName}</span>
            </Link>
          ))}
        </div>
        <SignOut>
          {(signOut) => (
            <div className="ml-auto flex items-center gap-2 md:mt-auto md:ml-0 md:border-t md:px-2 md:pt-3">
              <span
                className="grid size-6 shrink-0 place-items-center rounded-full bg-ink text-[10px] font-semibold text-canvas"
                aria-hidden="true"
              >
                {initials(me.name)}
              </span>
              <span className="min-w-0 flex-1 truncate text-sm max-md:sr-only" title={me.name}>
                {me.name}
              </span>
              <Button
                variant="ghost"
                className="w-8 px-0!"
                aria-label="Sign out"
                title="Sign out"
                onClick={() => signOut.mutate()}
                disabled={signOut.isPending}
              >
                <LogOut size={15} aria-hidden="true" />
              </Button>
              {signOut.isError && (
                <span
                  role="alert"
                  className="absolute right-3 bottom-14 left-3 rounded-md border bg-canvas p-2 text-xs text-bad"
                >
                  {requestMessage(signOut.error, "Could not sign out. Try again.")}
                </span>
              )}
            </div>
          )}
        </SignOut>
      </aside>
      <main className="min-w-0">{children}</main>
    </div>
  );
}
