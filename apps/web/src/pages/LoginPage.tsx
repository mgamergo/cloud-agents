import type { Me } from "@ca/contracts";
import { DevLoginBody } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router";
import { devLogin, getPublicConfig, meQuery, requestMessage } from "../api";
import { clerkConfig } from "../clerk";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";

const ClerkLogin = lazy(() => import("./ClerkLogin").then((module) => ({ default: module.ClerkLogin })));

export function LoginPage() {
  const config = useQuery({ queryKey: ["public-config"], queryFn: ({ signal }) => getPublicConfig(signal) });
  const devEnabled = config.data?.devLoginEnabled ?? false;
  const [name, setName] = useState("");
  const [validationError, setValidationError] = useState<string>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  function completeLogin(user: Me) {
    queryClient.clear();
    queryClient.setQueryData(meQuery.queryKey, user);
    void navigate("/", { replace: true });
  }

  const login = useMutation({
    mutationFn: devLogin,
    onSuccess: completeLogin,
  });

  return (
    <main className="login-page">
      <section className="panel login-panel" aria-labelledby="login-title">
        <h1 id="login-title">Cloud Agents</h1>
        <p className="text-muted">Sign in to hand coding tasks to agents.</p>
        {clerkConfig && (
          <Suspense fallback={<p role="status">Loading sign-in…</p>}>
            <ClerkLogin jwtTemplate={clerkConfig.jwtTemplate} onLoggedIn={completeLogin} />
          </Suspense>
        )}
        {clerkConfig && devEnabled && <div className="login-divider">Development sign-in</div>}
        {devEnabled && (
          <form
            className="grid gap-6"
            onSubmit={(event) => {
              event.preventDefault();
              if (login.isPending) return;
              const input = DevLoginBody.safeParse({ name });
              if (!input.success) {
                setValidationError("Use letters, digits, spaces, periods, hyphens or underscores.");
                return;
              }
              login.mutate(input.data.name);
            }}
          >
            <Field
              id="display-name"
              label="Display name"
              hint="This development sign-in only asks for a display name."
              error={validationError}
            >
              <input
                id="display-name"
                name="name"
                autoComplete="name"
                aria-describedby={
                  validationError ? "display-name-hint display-name-error" : "display-name-hint"
                }
                aria-invalid={Boolean(validationError)}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setValidationError(undefined);
                }}
                required
                maxLength={64}
              />
            </Field>
            {login.isError && (
              <p role="alert">{requestMessage(login.error, "Could not sign in. Try again.")}</p>
            )}
            <Button
              className="w-full"
              type="submit"
              variant="primary"
              loading={login.isPending}
              disabled={!name.trim()}
            >
              {login.isPending ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        )}
        {!devEnabled && !clerkConfig && (
          <p className="text-muted">
            Sign-in isn't set up on this deployment. Configure Clerk or enable development sign-in.
          </p>
        )}
      </section>
    </main>
  );
}
