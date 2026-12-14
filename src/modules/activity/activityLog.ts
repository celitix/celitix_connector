// Activity log: what happened to an account's connections, shown in the panel.
import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";

export type LogLevel = "info" | "warn" | "error";

export interface StoreRef {
  id: number;
  userSrno: string;
  shopDomain: string;
}

/** Best effort: a failed log write never fails the action it describes. */
export const addLog = async (
  store: StoreRef,
  level: LogLevel,
  type: string,
  message: string,
): Promise<void> => {
  try {
    await prisma.activityLog.create({
      data: {
        userSrno: store.userSrno,
        storeId: store.id,
        shopDomain: store.shopDomain,
        level,
        type: type.slice(0, 32),
        message: message.slice(0, 500),
      },
    });
  } catch (err) {
    logger.error({ err, storeId: store.id }, "Could not write activity log");
  }
};
