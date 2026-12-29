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
          colorPrimary: "var(--ink)",
          colorPrimaryForeground: "var(--canvas)",
          colorForeground: "var(--ink)",
          colorMutedForeground: "var(--muted)",
          colorBackground: "var(--canvas)",
          colorInput: "var(--canvas)",
          colorInputForeground: "var(--ink)",
          colorNeutral: "var(--ink)",
          fontFamily: "Geist, sans-serif",
          borderRadius: "6px",
        },
      }}
    >
      {children}
    </ClerkProvider>
  );
}
