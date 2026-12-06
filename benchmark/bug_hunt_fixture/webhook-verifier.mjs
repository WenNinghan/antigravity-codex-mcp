import crypto from 'node:crypto';

export class WebhookVerifier {
  constructor({ secret, toleranceSec = 300 } = {}) {
    if (!secret) throw new Error('Webhook secret is required');
    this.secret = secret;
    this.toleranceSec = toleranceSec;
  }

  sign(timestampSec, payload) {
    const raw = `${timestampSec}.${payload}`;
    return crypto.createHmac('sha256', this.secret).update(raw).digest('hex');
  }

  verify({ timestampSec, signature, payload, deliveryId }, nowMs = Date.now()) {
    const ts = Number(timestampSec);
    if (!Number.isFinite(ts)) {
      return { valid: false, reason: 'invalid_timestamp' };
    }

    if (Math.abs(nowMs - ts) > this.toleranceSec) {
      return { valid: false, reason: 'timestamp_out_of_window' };
    }

    const expected = this.sign(ts, payload);
    if (typeof signature !== 'string' || signature !== expected) {
      return { valid: false, reason: 'signature_mismatch' };
    }

    return { valid: true, deliveryId: deliveryId || null };
  }
}
