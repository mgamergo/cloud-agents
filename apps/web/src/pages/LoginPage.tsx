import type { Me } from "@ca/contracts";
import { DevLoginBody } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router";
import { devLogin, getPublicConfig, meQuery, requestMessage } from "../api";
import { clerkConfig } from "../clerk";
import { BrandMark } from "../components/Brand";
import { Button } from "../ui/Button";
import { Field, inputClass } from "../ui/Field";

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
    <main className="grid min-h-dvh place-items-center px-4 py-12">
      <section className="grid w-full max-w-sm gap-6" aria-labelledby="login-title">
        <div className="grid gap-4">
          <BrandMark size={28} />
          <h1 id="login-title" className="text-xl">
            Sign in to Cloud Agents
          </h1>
        </div>
        {clerkConfig && (
          <Suspense fallback={<p role="status">Loading sign-in…</p>}>
            <ClerkLogin jwtTemplate={clerkConfig.jwtTemplate} onLoggedIn={completeLogin} />
          </Suspense>
        )}
        {clerkConfig && devEnabled && (
          <p className="border-t pt-6 text-sm text-muted">Or use development sign-in.</p>
        )}
        {devEnabled && (
          <form
            className="grid gap-4"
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
              hint="Development sign-in needs no password."
              error={validationError}
            >
              <input
                id="display-name"
                className={inputClass}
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
              <p role="alert" className="text-sm text-bad">
                {requestMessage(login.error, "Could not sign in. Try again.")}
              </p>
            )}
            <Button
              className="h-9 w-full"
              type="submit"
              variant="primary"
              loading={login.isPending}
              disabled={!name.trim()}
            >
              {login.isPending ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        )}
        {config.isPending && !clerkConfig && (
          <p role="status" className="text-sm text-muted">
            Loading sign-in…
          </p>
        )}
        {config.isError && !clerkConfig && (
          <div className="grid justify-items-start gap-3">
            <p role="alert" className="text-sm text-bad">
              {requestMessage(config.error, "Could not load sign-in.")}
            </p>
            <Button onClick={() => void config.refetch()} loading={config.isFetching}>
              Try again
            </Button>
          </div>
        )}
        {config.data && !devEnabled && !clerkConfig && (
          <p className="text-sm text-muted">
            Sign-in isn't set up on this deployment. Configure Clerk or enable development sign-in.
          </p>
        )}
      </section>
    </main>
  );
}
