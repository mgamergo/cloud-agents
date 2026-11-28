import { DevLoginBody } from "@ca/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { devLogin, meQuery, requestMessage } from "../api";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";

export function LoginPage() {
  const [name, setName] = useState("");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const login = useMutation({
    mutationFn: devLogin,
    onSuccess: (me) => {
      queryClient.clear();
      queryClient.setQueryData(meQuery.queryKey, me);
      void navigate("/", { replace: true });
    },
  });

  return (
    <main className="login-page">
      <section className="panel login-panel" aria-labelledby="login-title">
        <h1 id="login-title">Cloud Agents</h1>
        <form
          className="grid gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            if (!login.isPending && DevLoginBody.safeParse({ name }).success) login.mutate(name);
          }}
        >
          <Field
            id="display-name"
            label="Display name"
            hint="This development sign-in only asks for a display name."
          >
            <input
              id="display-name"
              name="name"
              autoComplete="name"
              aria-describedby="display-name-hint"
              value={name}
              onChange={(event) => setName(event.target.value)}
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
      </section>
    </main>
  );
}
