import type { FastifyInstance } from "fastify";
import { pool } from "../db/prod-src-db-index.js";
import { logSafeFailure } from "../lib/prod-src-lib-http-errors.js";

export async function dbHealthRoutes(app: FastifyInstance) {
  app.get("/db-health", async (request, reply) => {
    try {
      const result = await pool.query("select 1 as ok");
      return reply.send({
        status: "ok",
        database: "connected",
        result: result.rows[0]
      });
    } catch (error) {
      logSafeFailure(request.log, "guest_database_health_failed", error, 500);
      return reply.status(500).send({
        status: "error",
        database: "disconnected"
      });
    }
  });
}
