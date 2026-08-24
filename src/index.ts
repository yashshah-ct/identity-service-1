import express from "express";
import authRoutes from "./routes/auth";
import adminRoutes from "./routes/admin";
import passwordResetRoutes from "./routes/passwordReset";
import webhookRoutes from "./routes/webhooks";
import { initSchema, pool } from "./db";
import { config } from "./config";
import { rateLimit } from "./middleware/rateLimit";

let shuttingDown = false;

async function main(): Promise<void> {
  await initSchema();
  const app = express();
  app.set("trust proxy", 1);

  app.use((req, _res, next) => {
    let data = "";
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf-8");
    });
    req.on("end", () => {
      (req as express.Request & { rawBody?: string }).rawBody = data;
      next();
    });
  });

  app.use(express.json({ limit: "256kb" }));
  app.use(rateLimit(parseInt(process.env.RATE_LIMIT_PER_MINUTE || "200", 10)));

  app.get("/health", async (_req, res) => {
    if (shuttingDown) {
      res.status(503).json({ status: "shutting_down", service: "identity-service" });
      return;
    }
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", service: "identity-service" });
    } catch {
      res.status(503).json({ status: "unhealthy", service: "identity-service" });
    }
  });

  app.get("/ready", async (_req, res) => {
    if (shuttingDown) {
      res.status(503).json({ ready: false });
      return;
    }
    try {
      await pool.query("SELECT 1");
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  app.use("/v1/auth", authRoutes);
  app.use("/v1/auth/password-reset", passwordResetRoutes);
  app.use("/v1/admin", adminRoutes);
  app.use("/v1/webhooks", webhookRoutes);

  const server = app.listen(config.port, () => {
    process.stdout.write(`identity-service listening on ${config.port}\n`);
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`identity-service received ${signal}, shutting down gracefully\n`);
    server.close(async () => {
      try {
        await pool.end();
      } catch (e) {
        process.stderr.write(`Error closing pool: ${e}\n`);
      }
      process.exit(0);
    });
    setTimeout(() => {
      process.stderr.write("identity-service forced shutdown after timeout\n");
      process.exit(1);
    }, 10_000);
  };

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

main().catch((e) => {
  process.stderr.write(String(e));
  process.exit(1);
});
