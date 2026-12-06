import { ClerkProvider } from "@clerk/react";
import type { ReactNode } from "react";

export function ClerkAppProvider({
  publishableKey,
  children,
}: {
  publishableKey: string;
  children: ReactNode;
}) {
  return (
    <ClerkProvider
      publishableKey={publishableKey}
      telemetry={false}
      appearance={{
        variables: {
          colorPrimary: "#4B3BFF",
          colorBackground: "transparent",
          fontFamily: "Geist, sans-serif",
          borderRadius: "14px",
        },
      }}
    >
      {children}
    </ClerkProvider>
  );
}
