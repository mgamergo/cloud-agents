import { useClerk } from "@clerk/react";
import { DashboardContent } from "./DashboardContent";

export function ClerkDashboardPage() {
  const clerk = useClerk();
  return <DashboardContent signOutIdentity={() => clerk.signOut()} />;
}
