// backend/middleware/rateLimit.js - MONGODB-BACKED DISTRIBUTED ATOMIC RATE LIMITER
const mongoose = require('mongoose');

const rateLimitSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  policy: { type: String, required: true },
  clientIp: { type: String, required: true },
  count: { type: Number, required: true, default: 0 },
  windowStart: { type: Date, required: true },
  expiresAt: { type: Date, required: true }
}, {
  versionKey: false,
  collection: 'ratelimits'
});

rateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RateLimitModel = mongoose.models.RateLimit || mongoose.model('RateLimit', rateLimitSchema);

const degradedBuckets = new Map();
let lastDegradedLogAt = 0;

function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  let cleaned = ip.trim();
  if (cleaned.startsWith('::ffff:')) {
    cleaned = cleaned.slice(7);
  }
  return cleaned || 'unknown';
}

/**
 * Extract trusted client IP without blindly trusting arbitrary leftmost X-Forwarded-For headers.
 * - Behind Vercel/trusted proxy: prefers Vercel-injected edge headers or rightmost hop via req.ip
 * - Direct local server: uses socket remoteAddress, ignoring spoofed forwarding headers
 */
function extractClientIp(req, options = {}) {
  const isBehindTrustedProxy = Boolean(
    options.trustProxy ?? (process.env.VERCEL === '1' || process.env.TRUST_PROXY === 'true')
  );

  if (isBehindTrustedProxy) {
    const vercelIp = req.headers?.['x-vercel-forwarded-for'];
    if (typeof vercelIp === 'string' && vercelIp.trim()) {
      const parts = vercelIp.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length > 0) return normalizeIp(parts[parts.length - 1]);
    }

    const realIp = req.headers?.['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return normalizeIp(realIp);
    }

    // With Express trust proxy = 1, req.ip resolves the rightmost proxy-appended hop
    if (req.ip) return normalizeIp(req.ip);
  }

  return normalizeIp(
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    req.ip ||
    'unknown'
  );
}

/**
 * Atomically increment the fixed-window counter in MongoDB (safe across concurrent serverless instances).
 */
async function incrementMongoBucket(key, policy, clientIp, windowStartMs, windowMs) {
  const windowStart = new Date(windowStartMs);
  const expiresAt = new Date(windowStartMs + windowMs + 60 * 1000);

  try {
    const doc = await RateLimitModel.findOneAndUpdate(
      { _id: key },
      {
        $inc: { count: 1 },
        $setOnInsert: { policy, clientIp, windowStart, expiresAt }
      },
      { upsert: true, new: true }
    ).lean();
    return doc.count;
  } catch (err) {
    // Handle concurrent first-insert upsert race on _id
    if (err && err.code === 11000) {
      const doc = await RateLimitModel.findOneAndUpdate(
        { _id: key },
        { $inc: { count: 1 } },
        { new: true }
      ).lean();
      if (doc) return doc.count;
    }
    throw err;
  }
}

function incrementDegradedBucket(key, windowStartMs, windowMs) {
  const now = Date.now();
  let entry = degradedBuckets.get(key);
  if (!entry || entry.windowStartMs !== windowStartMs) {
    entry = { count: 1, windowStartMs, expiresAtMs: windowStartMs + windowMs };
    degradedBuckets.set(key, entry);
  } else {
    entry.count += 1;
  }

  if (degradedBuckets.size > 2000) {
    for (const [k, v] of degradedBuckets.entries()) {
      if (now >= v.expiresAtMs) degradedBuckets.delete(k);
    }
  }

  return entry.count;
}

/**
 * Create a MongoDB-backed distributed rate-limiting middleware with explicit degraded fallback.
 */
function createRateLimiter({
  policy = 'default',
  windowMs = 15 * 60 * 1000,
  max = 60,
  message = 'Too many requests. Please try again later.',
  onStoreError = 'degraded-fallback', // 'fail-closed' for sensitive auth, 'degraded-fallback' for guest scan/session routes
  unavailableMessage = 'Rate-limit store temporarily unavailable. Please try again shortly.',
  trustProxy,
  nowFn = () => Date.now(),
  storeReadyFn = () => mongoose.connection.readyState === 1,
  mongoIncrementFn = incrementMongoBucket
} = {}) {
  return async (req, res, next) => {
    const now = nowFn();
    const windowBucket = Math.floor(now / windowMs);
    const windowStartMs = windowBucket * windowMs;
    const resetAtMs = windowStartMs + windowMs;
    const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - now) / 1000));

    const clientIp = extractClientIp(req, { trustProxy });
    const key = `${policy}:${clientIp}:${windowBucket}`;

    let count;
    let mode = 'distributed-mongodb';

    const handleStoreUnavailable = (reasonLabel) => {
      if (onStoreError === 'fail-closed') {
        if (now - lastDegradedLogAt > 60000) {
          lastDegradedLogAt = now;
          console.error(`❌ Distributed rate-limit store ${reasonLabel} (${policy}); failing closed for protected endpoint.`);
        }
        res.setHeader('X-RateLimit-Mode', 'store-unavailable-fail-closed');
        res.setHeader('Retry-After', '30');
        res.status(503).json({
          success: false,
          code: 'RATE_LIMIT_STORE_UNAVAILABLE',
          error: unavailableMessage
        });
        return true;
      }

      mode = 'degraded-fallback';
      if (now - lastDegradedLogAt > 60000) {
        lastDegradedLogAt = now;
        console.warn(`⚠️ Distributed rate-limit store ${reasonLabel} (${policy}); using degraded per-instance fallback.`);
      }
      count = incrementDegradedBucket(key, windowStartMs, windowMs);
      return false;
    };

    if (storeReadyFn()) {
      try {
        count = await mongoIncrementFn(key, policy, clientIp, windowStartMs, windowMs);
      } catch (err) {
        if (handleStoreUnavailable('error')) return;
      }
    } else {
      if (handleStoreUnavailable('unavailable')) return;
    }

    res.setHeader('X-RateLimit-Mode', mode);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAtMs / 1000)));

    if (count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: message
      });
    }

    return next();
  };
}

module.exports = {
  createRateLimiter,
  extractClientIp,
  RateLimitModel,
  incrementMongoBucket
};
