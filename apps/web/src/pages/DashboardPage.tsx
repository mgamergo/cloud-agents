import { lazy, Suspense } from "react";
import { clerkConfig } from "../clerk";
import { DashboardContent } from "./DashboardContent";

const ClerkDashboardPage = lazy(() =>
  import("./ClerkDashboardPage").then((module) => ({ default: module.ClerkDashboardPage })),
);

export function DashboardPage() {
  if (!clerkConfig) return <DashboardContent />;
  return (
    <Suspense fallback={null}>
      <ClerkDashboardPage />
    </Suspense>
  );
}
