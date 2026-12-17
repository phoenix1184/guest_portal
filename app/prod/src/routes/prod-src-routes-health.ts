import type { FastifyInstance } from "fastify";

export async function healthRoutes(app: FastifyInstance) {
  const healthResponse = {
    status: "ok",
    service: "guest-portal"
  };

  app.get("/health", async () => healthResponse);
  app.get("/healthz", async () => healthResponse);
}
