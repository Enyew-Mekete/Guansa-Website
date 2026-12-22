import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '.env') });

async function startServer(): Promise<void> {
  const { initializeDatabase } = await import('./backend/server/database.ts');
  const databaseReady = await initializeDatabase();

  const { apiRouter } = await import('./backend/server/routes/api.ts');
  const { createMockApiRouter } = await import('./backend/server/routes/mockApi.ts');

  const app = express();
  const isProduction = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Serve dish/asset photography referenced via /src/assets/images/* in both dev and production builds.
  const assetsImagesDir = path.resolve(__dirname, 'frontend/src/assets/images');
  if (fs.existsSync(assetsImagesDir)) {
    app.use('/src/assets/images', express.static(assetsImagesDir));
  }

  app.get('/health', (_req, res) => {
    res.status(200).json({
      success: true,
      status: 'ok',
      database: databaseReady ? 'connected' : 'in-memory',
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

  const distDir = path.resolve(__dirname, 'frontend/dist');
  const shouldServeStatic = isProduction && fs.existsSync(path.join(distDir, 'index.html'));

  if (shouldServeStatic) {
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      configFile: path.resolve(__dirname, 'frontend/vite.config.ts'),
      server: {
        middlewareMode: true,
        allowedHosts: true,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(
      `[Guansa Ma'ed] Server listening on http://0.0.0.0:${port} (mode: ${shouldServeStatic ? 'production' : 'development'}, database: ${databaseReady ? 'postgresql' : 'in-memory'})`,
    );
  });

  server.once('error', (error) => {
    console.error("[Guansa Ma'ed] Failed to start server:", error);
    process.exit(1);
  });
}

startServer().catch((error: unknown) => {
  console.error("[Guansa Ma'ed] Startup failed:", error);
  process.exit(1);
});
