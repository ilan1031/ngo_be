import express, { type RequestHandler } from 'express';

const MAX_JSON_BYTES = 100 * 1024;

/** Parses a JSON object body with a size cap. Parser failures reach the handler in errors.ts. */
export function jsonBody(maxBytes = MAX_JSON_BYTES): RequestHandler {
  const parse = express.json({ limit: maxBytes, strict: false, type: () => true });
  return (req, res, next) => {
    parse(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      if (req.body === undefined) {
        res.status(400).json({ error: 'Malformed JSON body.' });
        return;
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({ error: 'Expected a JSON object.' });
        return;
      }
      next();
    });
  };
}
