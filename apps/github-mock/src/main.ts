import { createLogger, onShutdown } from "@ca/server-kit";
import { seedFixtures } from "./seed.ts";
import { createGithubMock } from "./server.ts";

const port = Number(process.env.PORT ?? 8090);
const reposDir = process.env.REPOS_DIR ?? "/repos";
const fixturesDir = process.env.FIXTURES_DIR ?? "/app/fixtures";

const log = createLogger("github-mock");
const shutdown = onShutdown(log);
await seedFixtures(reposDir, fixturesDir);
if (shutdown.stopping) process.exit(0);
const mock = createGithubMock({ reposDir, log: (message) => console.info(message) });
shutdown.add(() => mock.close());
await mock.listen(port);
