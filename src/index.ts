import { app } from "./app";
import { env, features } from "./lib/env";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";
import { startWorker, stopWorker } from "./modules/events/worker";
import { startPolling, stopPolling } from "./modules/google/service";
import { startRenewal, stopRenewal } from "./modules/zoho/crm.service";
import * as salesforce from "./modules/salesforce/service";

const server = app.listen(env.PORT, () => {
  startWorker();
  // Google Sheets and Forms are read on change notifications and by backup checks.
  startPolling();
  // Zoho CRM notification channels expire within a week: checked at start and hourly.
  startRenewal();
  // Salesforce records are found by polling; each connection keeps its own next look.
  salesforce.startPolling();
  logger.info(
    { oauth: features.shopifyOauthEnabled, webhooks: features.webhooksEnabled },
    `Server is running on port ${env.PORT}`,
  );
});
server.requestTimeout = 30_000;

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info(`${signal} received, shutting down`);

  // Stop accepting connections, finish the event in hand, then drain the DB pool.
  server.close((err) => {
    if (err) logger.error({ err }, "Error closing HTTP server");
  });

  try {
    await stopPolling();
  } catch (err) {
    logger.error({ err }, "Error stopping Google polling");
  }

  try {
    await stopRenewal();
  } catch (err) {
    logger.error({ err }, "Error stopping Zoho renewal");
  }

  try {
    await salesforce.stopPolling();
  } catch (err) {
    logger.error({ err }, "Error stopping Salesforce polling");
  }

  try {
    await stopWorker();
  } catch (err) {
    logger.error({ err }, "Error stopping the worker");
  }

  try {
    await prisma.$disconnect();
  } catch (err) {
    logger.error({ err }, "Error disconnecting Prisma");
  }

  process.exit(0);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void shutdown(signal));
}

process.on("unhandledRejection", (reason) => {
  logger.fatal({ reason }, "Unhandled promise rejection");
  void shutdown("unhandledRejection");
});

process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception");
  void shutdown("uncaughtException");
});
