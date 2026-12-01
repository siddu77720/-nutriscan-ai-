// backend/middleware/rateLimit.js - LIGHTWEIGHT IN-MEMORY SLIDING WINDOW RATE LIMITER
const buckets = new Map();

/**
 * Create a lightweight IP-based rate limiting middleware (no external dependency).
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 60, message = 'Too many requests. Please try again later.' } = {}) {
  return (req, res, next) => {
    const now = Date.now();
    const forwarded = req.headers['x-forwarded-for'];
    const clientIp = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.ip || 'unknown';
    const key = `${req.baseUrl || ''}:${clientIp}`;

    let entry = buckets.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      entry = { count: 1, windowStart: now };
      buckets.set(key, entry);
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.ceil((entry.windowStart + windowMs - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retryAfterSec)));
      return res.status(429).json({
        success: false,
        error: message
      });
    }

    // Periodic cleanup to keep memory bounded
    if (buckets.size > 5000) {
      for (const [k, v] of buckets.entries()) {
        if (now - v.windowStart >= windowMs) buckets.delete(k);
      }
    }

    return next();
  };
}

module.exports = { createRateLimiter };
