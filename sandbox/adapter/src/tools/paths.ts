import { realpath } from "node:fs/promises";
import path from "node:path";

export class ToolError extends Error {}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/**
 * Resolves a model-supplied path against the workspace root and refuses anything that escapes it,
 * lexically (`../`, absolute paths) or through a symlink. The container is the real boundary; this check
 * turns an escape attempt into an error the model can read and correct, and protects a developer's laptop
 * when the adapter runs outside a container.
 *
 * Symlinks are resolved on the deepest ancestor that exists, so a path to a file that does not exist yet
 * (a `create`) is still checked through any symlinked directory above it.
 */
export async function confine(root: string, p: string): Promise<string> {
  const realRoot = await realpath(root);
  const abs = path.resolve(realRoot, p);
  if (!inside(realRoot, abs)) throw new ToolError(`path escapes the workspace: ${p}`);

  let probe = abs;
  let suffix = "";
  for (;;) {
    try {
      const real = await realpath(probe);
      const resolved = suffix ? path.join(real, suffix) : real;
      if (!inside(realRoot, resolved))
        throw new ToolError(`path escapes the workspace through a symlink: ${p}`);
      return abs;
    } catch (err) {
      if (err instanceof ToolError) throw err;
      const parent = path.dirname(probe);
      if (parent === probe) throw new ToolError(`cannot resolve path: ${p}`);
      suffix = suffix ? path.join(path.basename(probe), suffix) : path.basename(probe);
      probe = parent;
    }
  }
}
