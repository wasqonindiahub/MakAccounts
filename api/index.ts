import type { IncomingMessage, ServerResponse } from 'http';
import type { Express } from 'express';
import { createExpressApp } from '../server/app.ts';

let appPromise: Promise<Express> | null = null;

function getApp(): Promise<Express> {
  if (!appPromise) {
    appPromise = createExpressApp();
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const app = await getApp();
  app(req as never, res as never);
}
