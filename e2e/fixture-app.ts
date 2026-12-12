import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function availablePort() {
  await using server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("failed to reserve a browser fixture port");
  return address.port;
}

function exited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

export type FixtureApp = Awaited<ReturnType<typeof startFixtureApp>>;

export async function startFixtureApp({
  snapshot: initialSnapshot,
  binary = "target/debug/herdr-mise",
  skipInitialSource = false,
}: {
  snapshot: unknown;
  binary?: string;
  skipInitialSource?: boolean;
}) {
  const port = await availablePort(),
    directory = await mkdtemp(join(tmpdir(), "mise-test-")),
    socketPath = join(directory, "herdr.sock"),
    appUrl = `http://127.0.0.1:${port}`,
    sockets = new Map<Socket, "pending" | "subscribed">();
  const response = (snapshot: unknown) =>
    JSON.stringify({ result: { snapshot } }) + "\n";
  let snapshotResponse = response(initialSnapshot),
    fixtureServer: Server | undefined,
    app: ChildProcess | undefined,
    diagnostics = "";

  const captureDiagnostics = (chunk: Buffer) => {
    diagnostics = `${diagnostics}${chunk}`.slice(-16_384);
  };

  const stopSource = async () => {
      for (const socket of sockets.keys()) socket.destroy();
      sockets.clear();
      await fixtureServer?.[Symbol.asyncDispose]();
      fixtureServer = undefined;
    },
    startSource = async () => {
      if (fixtureServer) return;
      fixtureServer = createServer((socket) => {
        sockets.set(socket, "pending");
        socket.on("close", () => sockets.delete(socket));
        // A subscriber can disconnect during a write.
        socket.on("error", () => socket.destroy());
        let request = "";
        socket.on("data", (chunk) => {
          request += chunk;
          const newline = request.indexOf("\n");
          if (newline < 0) return;
          const method = JSON.parse(request.slice(0, newline)).method;
          if (method === "session.snapshot") socket.end(snapshotResponse);
          else if (method === "events.subscribe") {
            socket.write('{"result":{"type":"subscription_started"}}\n');
            sockets.set(socket, "subscribed");
          } else socket.end('{"error":"unexpected method"}\n');
        });
      });
      await once(fixtureServer.listen(socketPath), "listening");
    };

  async function close() {
    const child = app;
    if (child?.pid && !exited(child)) {
      const done = once(child, "exit");
      const deadline = setTimeout(() => child.kill("SIGKILL"), 2_000);
      child.kill("SIGTERM");
      await done;
      clearTimeout(deadline);
    }
    await stopSource();
    await rm(directory, { recursive: true, force: true });
  }

  try {
    if (!skipInitialSource) await startSource();
    const child = spawn(binary, [], {
      env: {
        ...process.env,
        HERDR_MISE_PORT: String(port),
        HERDR_SOCKET_PATH: socketPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    app = child;
    child.stdout.on("data", captureDiagnostics);
    child.stderr.on("data", captureDiagnostics);
    await once(child, "spawn");
    const signal = AbortSignal.timeout(30_000);
    while (true) {
      if (exited(app))
        throw new Error(
          `fixture application exited during startup${diagnostics.trim() ? `:\n${diagnostics.trim()}` : ""}`,
        );
      try {
        if ((await fetch(appUrl, { signal })).status === 200) break;
      } catch {
        // Startup races the first loopback request.
      }
      if (signal.aborted)
        throw new Error("fixture application did not become ready");
      await delay(100);
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    appUrl,
    pid: app.pid!,
    setSnapshot(value: unknown) {
      snapshotResponse = response(value);
      for (const [socket, status] of sockets)
        if (status === "subscribed" && socket.writable)
          socket.write('{"event":"snapshot_changed","data":{}}\n');
    },
    startSource,
    stopSource,
    [Symbol.asyncDispose]: close,
  };
}
