import type { Request, RequestHandler } from 'express';
import type { User } from './store.js';

/** The shared deployment is intentionally unauthenticated on a trusted network. */
export const INTERNAL_USER: User = { id: 'internal', username: 'Tim Internal', role: 'admin' };

declare global {
  namespace Express {
    interface Request { user: User; }
  }
}

export type InternalRequest = Request;

/** Every route is available to the internal team; retained as a named hook. */
export const internalAccess: RequestHandler = (_req, _res, next) => next();
