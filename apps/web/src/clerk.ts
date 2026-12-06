export type ClerkConfig = {
  publishableKey: string;
  jwtTemplate: string;
};

type ClerkEnv = { readonly [key: string]: unknown };

/** Clerk is opt-in: both the instance key and the API token template must be configured at build time. */
export function clerkConfigFromEnv(env: ClerkEnv): ClerkConfig | null {
  const keyValue = env.VITE_CLERK_PUBLISHABLE_KEY;
  const templateValue = env.VITE_CLERK_JWT_TEMPLATE;
  const publishableKey = typeof keyValue === "string" ? keyValue.trim() : "";
  const jwtTemplate = typeof templateValue === "string" ? templateValue.trim() : "";
  return publishableKey && jwtTemplate ? { publishableKey, jwtTemplate } : null;
}

export const clerkConfig = clerkConfigFromEnv(import.meta.env);
