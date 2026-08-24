import { Router, Request, Response } from "express";
import { pool } from "../db";
import { webhookAuth, requireEventScope, WebhookRequest } from "../middleware/webhookAuth";

const router = Router();
router.use(webhookAuth);

router.post("/identity", async (req: Request, res: Response) => {
  const wreq = req as WebhookRequest;
  const body = req.body as { type?: string; data?: Record<string, unknown> };
  const eventType = String(body.type || "");

  if (!/^[a-z]+\.[a-z_]+$/.test(eventType)) {
    res.status(400).json({ error: "invalid_event_type" });
    return;
  }

  if (!wreq.webhookScopes?.includes(eventType)) {
    res.status(403).json({ error: "event_type_not_authorized" });
    return;
  }

  const idempotencyKey = req.headers["x-idempotency-key"];
  if (idempotencyKey && typeof idempotencyKey === "string") {
    if (!/^[a-f0-9-]{36}$/.test(idempotencyKey)) {
      res.status(400).json({ error: "invalid_idempotency_key" });
      return;
    }
    const existing = await pool.query(
      `SELECT id FROM identity_webhook_events WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey]
    );
    if (existing.rowCount && existing.rowCount > 0) {
      res.status(202).json({ accepted: true, idempotent: true, eventType });
      return;
    }
  }

  await pool.query(
    `INSERT INTO identity_webhook_events (source, event_type, payload, correlation_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      wreq.webhookSource,
      eventType,
      JSON.stringify(body.data || {}),
      wreq.correlationId,
      typeof idempotencyKey === "string" ? idempotencyKey : null,
    ]
  );

  res.status(202).json({ accepted: true, eventType, correlationId: wreq.correlationId });
});

export default router;
