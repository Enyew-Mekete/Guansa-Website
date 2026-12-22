import express from 'express';
import { initializeDatabase } from '../backend/server/database.ts';
import { apiRouter } from '../backend/server/routes/api.ts';
import { createMockApiRouter } from '../backend/server/routes/mockApi.ts';

let activeAppPromise: Promise<express.Express> | null = null;

async function buildApp(): Promise<express.Express> {
  let databaseReady = false;
  try {
    databaseReady = await initializeDatabase();
  } catch (error) {
    console.error(
      '[API] Database initialization failed; falling back to in-memory mode:',
      error instanceof Error ? error.message : error,
    );
    databaseReady = false;
  }

  const app = express();
  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Normalize URL when Vercel rewrites /api/(.*) -> /api/index?__path=$1 or strips /api prefix.
  app.use((req, _res, next) => {
    const rawUrl = req.url || '/';
    const [pathname, search = ''] = rawUrl.split('?');
    if (pathname === '/api/index' || pathname === '/api/index.ts') {
      const params = new URLSearchParams(search);
      const subPath = params.get('__path') || '';
      params.delete('__path');
      const remaining = params.toString();
      const normalized = `/api/${subPath.replace(/^\/+/, '')}`.replace(/\/+$/, '') || '/api';
      req.url = remaining ? `${normalized}?${remaining}` : normalized;
    } else if (!pathname.startsWith('/api')) {
      req.url = `/api${pathname.startsWith('/') ? pathname : `/${pathname}`}${search ? `?${search}` : ''}`;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      success: true,
      status: 'ok',
      restaurant: "Guansa Ma'ed ጓንሳ ማዕድ",
      database: databaseReady ? 'connected' : 'in-memory',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', databaseReady ? apiRouter : createMockApiRouter());

  app.use('/api', (_req, res) => {
    res.status(404).json({
      success: false,
      message: 'API endpoint not found.',
    });
  });

  app.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      console.error(
        '[API Error]:',
        error instanceof Error ? error.message : 'Unknown server error.',
      );
      if (res.headersSent) {
        return;
      }
      res.status(500).json({
        success: false,
        message: 'A server error prevented this request from completing.',
      });
    },
  );

  return app;
}

function getApp(): Promise<express.Express> {
  if (!activeAppPromise) {
    activeAppPromise = buildApp().catch((error) => {
      activeAppPromise = null;
      throw error;
    });
  }
  return activeAppPromise;
}

export default async function handler(
  req: express.Request,
  res: express.Response,
): Promise<void> {
  try {
    const app = await getApp();
    app(req, res);
  } catch (error) {
    console.error(
      '[API Handler Error]:',
      error instanceof Error ? error.message : 'Unknown server error.',
    );
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'The API server failed to initialize.',
      });
    }
  }
}
