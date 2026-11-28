import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function seedFixtures(reposDir: string, fixturesDir: string, owner = "acme"): Promise<void> {
  const ownerDir = join(reposDir, owner);
  await mkdir(ownerDir, { recursive: true });
  const existing = new Set(await readdir(ownerDir));
  for (const fixture of await readdir(fixturesDir, { withFileTypes: true })) {
    const name = `${fixture.name}.git`;
    if (!fixture.isDirectory() || existing.has(name)) continue;

    // Publish the bare repo by rename so a failed seed cannot leave a partial repository in place.
    const temp = await mkdtemp(join(ownerDir, ".seed-"));
    try {
      const work = join(temp, "work");
      const bare = join(temp, name);
      await cp(join(fixturesDir, fixture.name), work, { recursive: true });
      const git = (...args: string[]) => exec("git", args, { cwd: work });
      await git("init", "-b", "main");
      await git("-c", "core.autocrlf=false", "add", "-A");
      await git(
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "-m",
        "Initial commit",
      );
      await git("clone", "--bare", ".", bare);
      await rename(bare, join(ownerDir, name)).catch(async (err: unknown) => {
        if (!(await readdir(ownerDir)).includes(name)) throw err;
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}
