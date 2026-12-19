// Dual-process dev supervisor: runs Deno API server (--watch) + Vite HMR (--host 0.0.0.0)
const server = new Deno.Command(Deno.execPath(), {
  args: ["run", "--watch", "-A", "server/main.ts"],
  stdout: "inherit",
  stderr: "inherit",
}).spawn();

const vite = new Deno.Command(Deno.execPath(), {
  args: ["run", "-A", "npm:vite", "--host", "0.0.0.0", "--port", "5173"],
  stdout: "inherit",
  stderr: "inherit",
}).spawn();

const shutdown = () => {
  try {
    server.kill("SIGTERM");
  } catch {
    // ignore
  }
  try {
    vite.kill("SIGTERM");
  } catch {
    // ignore
  }
};

Deno.addSignalListener("SIGINT", () => {
  shutdown();
  Deno.exit(0);
});
Deno.addSignalListener("SIGTERM", () => {
  shutdown();
  Deno.exit(0);
});

await Promise.race([server.status, vite.status]);
shutdown();
