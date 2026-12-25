import express from "express";
import logger from "./logger";

/**
 * Client request-body error handling for the central error middleware.
 *
 * WHY: express.json() runs on body-parser 2.x (Express 5), which decompresses
 * request bodies for Content-Encoding: br / gzip / deflate / zstd. Internet
 * scanners repeatedly POST garbage to the server (often straight to the bare
 * droplet IP) with a Content-Encoding header and a body that is not valid
 * compressed data. zlib fails with a RAW error ("Decompression failed",
 * code Z_DATA_ERROR) that carries NO HTTP status, so it fell through to the
 * central error handler and was answered as a 500 AND captured to Sentry —
 * turning scanner noise into high-priority production alerts (Sentry issue
 * "Error POST / — Decompression failed", 2026-12-25).
 *
 * These are CLIENT errors: answer 4xx, log a warn (so ops can still see the
 * traffic), and do NOT capture to Sentry. Only body-parser's own wrapped
 * errors carry a status/type; raw zlib errors are classified by code/message.
 */

/** body-parser error types that are always the client's fault. */
const CLIENT_BODY_PARSER_TYPES = new Set([
  "entity.parse.failed", // malformed JSON/XML body
  "entity.verify.failed", // verify callback (raw-body signature check) failed
  "entity.too.large", // 413
  "request.size.invalid",
  "encoding.unsupported", // 415 — e.g. Content-Encoding: x-strange
]);

/**
 * True when the error came from decoding a malformed request body (zlib /
 * brotli / body-parser client-class errors). Returns the HTTP status the
 * client should get, or null when the error is NOT client-side (real app
 * bug → keep the 500 + Sentry path).
 */
export function classifyClientRequestError(err: any): { status: number } | null {
  if (!err || typeof err !== "object") return null;

  const code = typeof err.code === "string" ? err.code : "";
  const type = typeof err.type === "string" ? err.type : "";

  // Raw zlib/brotli stream failures — body-parser 2 passes these through
  // unwrapped (no status). Covers "Decompression failed" (br), bad gzip and
  // truncated streams. ERR_CONTENT_DECODING_FAILED comes from undici-style
  // decoders; Z_* codes from node:zlib.
  if (err.message === "Decompression failed") return { status: 400 };
  if (code.startsWith("Z_") || code === "ERR_CONTENT_DECODING_FAILED") {
    return { status: 400 };
  }

  // body-parser's own wrapped client errors carry a 4xx status.
  if (CLIENT_BODY_PARSER_TYPES.has(type)) {
    const status = Number(err.status ?? err.statusCode);
    return { status: Number.isInteger(status) && status >= 400 && status < 500 ? status : 400 };
  }

  return null;
}

interface ErrorHandlerOptions {
  /** Called for genuine server errors (index.ts: Sentry.captureException). */
  onUnhandled?: (err: unknown) => void;
}

/**
 * The central Express error handler. Client-side request-body failures get a
 * clean 4xx (no Sentry); everything else keeps the legacy behavior: error
 * log + onUnhandled (Sentry) + 500.
 */
export function clientRequestErrorHandler(
  options: ErrorHandlerOptions = {},
): express.ErrorRequestHandler {
  return (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    const clientError = classifyClientRequestError(err);
    if (clientError) {
      // Warn, don't error-log or page: scanner noise, not an app fault.
      logger.warn("Malformed request body (client error)", {
        path: req.path,
        method: req.method,
        status: clientError.status,
        code: err?.code,
        type: err?.type,
        message: err?.message,
      });
      if (res.headersSent) return next(err);
      return res.status(clientError.status).json({
        error: "Malformed Request",
        message: "Malformed request body",
        path: req.path,
      });
    }

    logger.error("❌ Unhandled Error:", err);
    options.onUnhandled?.(err);
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({
      error: "Internal Server Error",
      message: "Internal Server Error",
      path: req.path,
    });
  };
}
