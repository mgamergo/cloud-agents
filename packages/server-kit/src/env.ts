import { z } from "zod";

/**
 * Validates process.env against a schema at boot. A missing or malformed variable crashes the process
 * immediately with a readable message, instead of failing on the first request that needs it.
 */
export function loadEnv<S extends z.ZodRawShape>(
  shape: S,
  source: NodeJS.ProcessEnv = process.env,
): z.infer<z.ZodObject<S>> {
  const parsed = z.object(shape).safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid environment:\n${lines.join("\n")}`);
  }
  return parsed.data;
}

/** Common building blocks for env schemas. */
export const envs = {
  url: () => z.url(),
  port: (fallback: number) => z.coerce.number().int().min(1).max(65535).default(fallback),
  secret: () => z.string().min(32, "must be at least 32 characters"),
  int: (fallback: number) => z.coerce.number().int().default(fallback),
  bool: (fallback: boolean) =>
    z
      .enum(["true", "false", "1", "0"])
      .default(fallback ? "true" : "false")
      .transform((v) => v === "true" || v === "1"),
} as const;
