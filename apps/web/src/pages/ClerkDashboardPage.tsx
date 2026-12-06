import { useAuth, useClerk } from "@clerk/react";
import { DashboardContent } from "./DashboardContent";

export function ClerkDashboardPage() {
  const clerk = useClerk();
  const { isLoaded } = useAuth();
  if (!isLoaded) return null;

  // A callback replaces Clerk's own navigation; the app routes to /login after both sign-outs finish.
  return (
    <DashboardContent
      signOutIdentity={() => {
        if (!clerk.loaded) return Promise.reject(new Error("Clerk is still loading."));
        return clerk.signOut(() => Promise.resolve());
      }}
    />
  );
}
