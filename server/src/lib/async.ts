// Express 4 does not catch a rejected promise from an async handler: the
// request hangs until the client gives up and the rejection surfaces as a
// process-level event. Wrapping every async handler hands the error to the
// app's error handler instead, so a bad body or a DB hiccup becomes a 500
// (or a body-parser 4xx) within milliseconds rather than a tied-up socket.

import type { NextFunction, Request, RequestHandler, Response } from 'express';

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
