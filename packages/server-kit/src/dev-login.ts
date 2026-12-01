export function checkDevLogin(env: { NODE_ENV?: string | undefined; ENABLE_DEV_LOGIN: boolean }): void {
  if (env.ENABLE_DEV_LOGIN && env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    throw new Error(
      "invalid environment:\n  ENABLE_DEV_LOGIN: requires NODE_ENV=development or NODE_ENV=test",
    );
  }
}
