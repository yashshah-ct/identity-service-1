import { Request, Response, NextFunction } from "express";
import { createHmac, timingSafeEqual, randomUUID } from "crypto";
import { pool } from "../db";
import { config } from "../config";

const REPLAY_WINDOW_SEC = 300;
const ALLOWED_SCOPES: Record<string, string[]> = {
  "identity-events": ["user.created", "user.updated", "user.deleted", "password.changed"],
  "compliance-events": ["user.created", "user.deleted", "password.changed"],
};

export interface WebhookRequest extends Request {
  webhookSource?: string;
  webhookScopes?: string[];
  correlationId?: string;
}

function verifyHmac(secret: string, payload: string, signature: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(payload).digest("hex");
  const sigBuf = Buffer.from(signature, "hex");
  const expBuf = Buffer.from(expected, "hex");
  if (sigBuf.length !== expBuf.length) return false;
  try {
    return timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

export async function webhookAuth(
  req: WebhookRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const secret = config.webhookSigningKey;
  if (!secret || secret.length < 32) {
    res.status(500).json({ error: "webhook_signing_key_not_configured" });
    return;
  }

  const signature = String(req.headers["x-signature"] || "");
  const timestamp = String(req.headers["x-timestamp"] || "");
  const nonce = String(req.headers["x-nonce"] || "");
  const source = String(req.headers["x-webhook-source"] || "");

  if (!signature || !timestamp || !nonce || !source) {
    res.status(401).json({ error: "missing_webhook_auth_headers" });
    return;
  }

  if (!/^[a-z0-9-]{1,64}$/.test(source)) {
    res.status(401).json({ error: "invalid_webhook_source" });
    return;
  }

  if (!/^[a-f0-9-]{36}$/.test(nonce)) {
    res.status(401).json({ error: "invalid_nonce_format" });
    return;
  }

  const ts = parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) {
    res.status(401).json({ error: "invalid_timestamp" });
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > REPLAY_WINDOW_SEC) {
    res.status(401).json({ error: "timestamp_out_of_window" });
    return;
  }

  const rawBody = (req as Request & { rawBody?: string }).rawBody;
  if (!rawBody) {
    res.status(400).json({ error: "unable_to_verify_signature" });
    return;
  }

  const signedPayload = `${timestamp}.${nonce}.${rawBody}`;
  if (!verifyHmac(secret, signedPayload, signature)) {
    res.status(401).json({ error: "invalid_signature" });
    return;
  }

  const nonceInsert = await pool.query(
    `INSERT INTO webhook_nonces (nonce, source, expires_at)
     VALUES ($1, $2, NOW() + INTERVAL '10 minutes')
     ON CONFLICT (nonce) DO NOTHING
     RETURNING nonce`,
    [nonce, source]
  );
  if (nonceInsert.rowCount === 0) {
    res.status(409).json({ error: "replay_detected" });
    return;
  }

  const scopes = ALLOWED_SCOPES[source];
  if (!scopes) {
    res.status(403).json({ error: "unauthorized_webhook_source" });
    return;
  }

  req.webhookSource = source;
  req.webhookScopes = scopes;
  req.correlationId = String(req.headers["x-correlation-id"] || randomUUID());
  next();
}

export function requireEventScope(eventType: string) {
  return (req: WebhookRequest, res: Response, next: NextFunction): void => {
    if (!req.webhookScopes?.includes(eventType)) {
      res.status(403).json({ error: "event_type_not_authorized" });
      return;
    }
    next();
  };
}
