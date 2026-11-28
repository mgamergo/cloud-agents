import { seedFixtures } from "./seed.ts";
import { createGithubMock } from "./server.ts";

const port = Number(process.env.PORT ?? 8090);
const reposDir = process.env.REPOS_DIR ?? "/repos";
const fixturesDir = process.env.FIXTURES_DIR ?? "/app/fixtures";

await seedFixtures(reposDir, fixturesDir);
const mock = createGithubMock({ reposDir, log: (message) => console.info(message) });
await mock.listen(port);
process.once("SIGTERM", () => {
  void mock.close().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
});
