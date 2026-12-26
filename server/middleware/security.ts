import { Request, Response, NextFunction } from "express";
import crypto from "crypto";

const rateLimitStore = new Map<string, { count: number; resetTime: number }>();

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
// The key is `${req.path}-${ip}`, so this is a per-PATH, per-IP budget. The
// previous value (100) was far below what a normal polling client consumes:
// the live room alone polls chat every 3s (~300 requests / 15 min per viewer)
// plus stats + heartbeat, and several viewers behind ONE IP (same Wi-Fi, NAT,
// or a localhost test run) share a single bucket — so 3+ people joining a
// livestream instantly tripped "Too many requests. Please try again later."
// and blocked the room. Raised to a level that comfortably supports ~10
// concurrent pollers per path per IP while still throttling real floods.
const RATE_LIMIT_MAX = 3000; // requests per path per IP per window

export function rateLimiter(req: Request, res: Response, next: NextFunction) {
  const ip = req.ip || req.connection.remoteAddress || "unknown";
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  // Clean up old entries
  for (const [key, data] of rateLimitStore) {
    if (data.resetTime < now) {
      rateLimitStore.delete(key);
    }
  }

  const key = `${req.path}-${ip}`;
  let entry = rateLimitStore.get(key);

  if (!entry) {
    entry = { count: 0, resetTime: now + RATE_LIMIT_WINDOW_MS };
    rateLimitStore.set(key, entry);
  }

  entry.count++;

  if (entry.count > RATE_LIMIT_MAX) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please try again later.",
    });
  }

  // Add rate limit headers
  res.setHeader("X-RateLimit-Limit", RATE_LIMIT_MAX.toString());
  res.setHeader("X-RateLimit-Remaining", (RATE_LIMIT_MAX - entry.count).toString());
  res.setHeader("X-RateLimit-Reset", Math.ceil(entry.resetTime / 1000).toString());

  next();
}

export function secureHeaders(req: Request, res: Response, next: NextFunction) {
  // Prevent clickjacking
  res.setHeader("X-Frame-Options", "DENY");
  
  // Prevent MIME sniffing
  res.setHeader("X-Content-Type-Options", "nosniff");
  
  // XSS protection
  res.setHeader("X-XSS-Protection", "1; mode=block");
  
  // Strict Transport Security
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  
  // Content Security Policy
  res.setHeader("Content-Security-Policy", "default-src 'self'");
  
  // Referrer Policy
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  
  // Permissions Policy — camera/mic must stay "(self)": blanket "()"
  // (as once shipped) denies media for every visitor regardless of their
  // browser permission settings, and this API also serves HTML surfaces.
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(self), camera=(self)");

  // VAPT MF-009 fix: deny legacy Adobe cross-domain policy files.
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");

  next();
}

export function sanitizeInput(input: any): any {
  if (typeof input === "string") {
    return input.trim().replace(/[<>&"]/g, (char) => {
      const map: Record<string, string> = {
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
      };
      return map[char] || char;
    });
  } else if (Array.isArray(input)) {
    return input.map(sanitizeInput);
  } else if (input && typeof input === "object") {
    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(input)) {
      sanitized[key] = sanitizeInput(value);
    }
    return sanitized;
  }
  return input;
}

export function sanitizeMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.body) {
    // Use Object.assign to modify in-place instead of replacing the entire object
    const sanitizedBody = sanitizeInput(req.body);
    Object.keys(req.body).forEach(key => delete req.body[key]);
    Object.assign(req.body, sanitizedBody);
  }
  if (req.query) {
    const sanitizedQuery = sanitizeInput(req.query);
    Object.keys(req.query).forEach(key => delete (req.query as any)[key]);
    Object.assign(req.query, sanitizedQuery);
  }
  if (req.params) {
    const sanitizedParams = sanitizeInput(req.params);
    Object.keys(req.params).forEach(key => delete (req.params as any)[key]);
    Object.assign(req.params, sanitizedParams);
  }
  next();
}
