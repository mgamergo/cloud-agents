export function checkDevLogin(env: { NODE_ENV?: string | undefined; ENABLE_DEV_LOGIN: boolean }): void {
  if (env.NODE_ENV === "production" && env.ENABLE_DEV_LOGIN) {
    throw new Error("invalid environment:\n  ENABLE_DEV_LOGIN: cannot be enabled in production");
  }
}
