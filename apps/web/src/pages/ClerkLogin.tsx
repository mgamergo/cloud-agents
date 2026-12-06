import type { Me } from "@ca/contracts";
import { SignIn, useAuth } from "@clerk/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { oidcLogin, requestMessage } from "../api";
import { Button } from "../ui/Button";

type ClerkLoginProps = {
  jwtTemplate: string;
  onLoggedIn: (user: Me) => void;
};

export function ClerkLogin({ jwtTemplate, onLoggedIn }: ClerkLoginProps) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const exchangeStarted = useRef(false);
  const login = useMutation({
    mutationFn: async () => {
      const token = await getToken({ template: jwtTemplate });
      if (!token) throw new Error("Clerk did not return a session token.");
      return oidcLogin(token);
    },
    onSuccess: onLoggedIn,
  });

  useEffect(() => {
    if (!isLoaded || !isSignedIn || exchangeStarted.current || login.isSuccess) return;
    exchangeStarted.current = true;
    login.mutate();
  }, [isLoaded, isSignedIn, login]);

  if (!isLoaded) {
    return <p role="status">Loading sign-in…</p>;
  }

  return (
    <section className="clerk-login" aria-labelledby="clerk-login-title">
      <h2 id="clerk-login-title">Sign in with Clerk</h2>
      {isSignedIn ? (
        <div className="grid gap-4">
          {login.isPending && <p role="status">Completing sign-in…</p>}
          {login.isError && (
            <>
              <p role="alert">
                {requestMessage(login.error, "Could not complete Clerk sign-in. Try again.")}
              </p>
              <Button
                onClick={() => {
                  exchangeStarted.current = false;
                  login.reset();
                }}
              >
                Try again
              </Button>
            </>
          )}
        </div>
      ) : (
        <SignIn
          routing="hash"
          fallbackRedirectUrl="/login"
          signUpFallbackRedirectUrl="/login"
          appearance={{
            variables: {
              colorPrimary: "#4B3BFF",
              fontFamily: "Geist, sans-serif",
              borderRadius: "14px",
            },
          }}
        />
      )}
    </section>
  );
}
