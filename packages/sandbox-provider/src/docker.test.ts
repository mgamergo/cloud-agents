import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { json } from "node:stream/consumers";
import Docker from "dockerode";
import { expect, it } from "vitest";
import { DockerProvider } from "./docker.ts";

async function withDocker(
  handler: RequestListener,
  use: (provider: DockerProvider) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Docker test server failed to bind");
    const docker = new Docker({ host: "127.0.0.1", port: address.port, protocol: "http" });
    await use(new DockerProvider({ docker }));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

it("rejects an unregistered runtime using the Docker daemon runtime list", async () => {
  await withDocker(
    (req, res) => {
      expect(req.url).toBe("/info");
      res.setHeader("content-type", "application/json").end(JSON.stringify({ Runtimes: { runc: {} } }));
    },
    async (provider) => {
      await expect(provider.validateRuntime("runsc", "image")).rejects.toThrow(/runsc.*registered/);
    },
  );
});

it("retries a dropped daemon connection instead of failing startup", async () => {
  let infos = 0;
  await withDocker(
    (req, res) => {
      if (req.url === "/info" && ++infos === 1) {
        req.socket.destroy();
        return;
      }
      // An unregistered runtime is Docker's answer, so the second attempt fails without retrying.
      res.setHeader("content-type", "application/json").end(JSON.stringify({ Runtimes: { runc: {} } }));
    },
    async (provider) => {
      await expect(provider.validateRuntime("runsc", "image")).rejects.toThrow(
        /at info \(attempt 2\).*registered/,
      );
    },
  );
  expect(infos).toBe(2);
});

it.each([
  { runtime: "runc", startError: false },
  { runtime: "runsc", startError: false },
  { runtime: "runsc", startError: true },
])(
  "probes $runtime and removes the container (start error: $startError)",
  async ({ runtime, startError }) => {
    let inspects = 0;
    const requests: (string | undefined)[] = [];
    let createPayload: unknown;
    await withDocker(
      async (req, res) => {
        requests.push(req.url);
        res.setHeader("content-type", "application/json");
        switch (new URL(req.url ?? "", "http://localhost").pathname) {
          case "/info":
            res.end(JSON.stringify({ Runtimes: { [runtime]: {} } }));
            return;
          case "/containers/create":
            createPayload = await json(req);
            res.writeHead(201).end(JSON.stringify({ Id: "probe" }));
            return;
          case "/containers/probe/start":
            if (startError) res.writeHead(500).end(JSON.stringify({ message: "runsc binary not found" }));
            else res.writeHead(204).end();
            return;
          case "/containers/probe/json":
            // Running on the first inspect, so the probe has to poll until the container exits.
            inspects += 1;
            res.end(JSON.stringify({ State: { Status: inspects > 1 ? "exited" : "running", ExitCode: 0 } }));
            return;
          default:
            res.writeHead(req.method === "DELETE" ? 204 : 404).end();
        }
      },
      async (provider) => {
        const validation = provider.validateRuntime(runtime, "image");
        if (startError) await expect(validation).rejects.toThrow(/SANDBOX_RUNTIME.*runsc.*binary not found/);
        else await expect(validation).resolves.toBeUndefined();
        expect(createPayload).toMatchObject({
          Image: "image",
          Entrypoint: ["/bin/true"],
          HostConfig: { Runtime: runtime, NetworkMode: "none" },
        });
        expect(requests.at(-1)).toMatch(/^\/containers\/probe\?.*force=true/);
      },
    );
  },
);
