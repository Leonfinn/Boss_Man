import type { FastifyInstance } from "fastify";
import type { Leader } from "./leader.js";

/**
 * BOS-4808: a standby server must never let HTTP keep-alive connections stay pooled against it.
 * On stepping down it closes every idle socket immediately; while standby it adds Connection: close
 * to every HTTP reply so a proxy without `keepalive off` (for example an existing image install that
 * has not yet taken the new compose file) cannot keep reusing sockets to the old copy across a swap.
 * A leading (or single) server is unchanged and keeps reusing connections as normal.
 */
export function attachStandbyConnectionClose(app: FastifyInstance, leader: Pick<Leader, "isLeader" | "onDemote">): void {
  leader.onDemote(() => {
    app.server.closeIdleConnections();
  });
  app.addHook("onSend", async (_req, reply) => {
    if (!leader.isLeader()) reply.header("connection", "close");
  });
}
