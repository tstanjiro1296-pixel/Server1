import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import { config } from './backend/config.ts';
import { getBackendCapabilities } from './backend/container.ts';
import {
  createSignedSessionToken,
  createWsTicket,
  getSessionIdFromRequest,
  isAllowedOrigin,
  setSessionCookie,
  verifyAccessTokenIfConfigured,
} from './backend/security.ts';
import { shutdownAllSessions } from './backend/terminal.ts';
import { attachTerminalWebSocketServer } from './backend/websocket.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.get('/api/health', async (_req, res) => {
    try {
      const capabilities = await getBackendCapabilities();
      res.json({ status: 'ok', ...capabilities });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Backend unavailable';
      res.status(503).json({ status: 'error', message });
    }
  });

  app.post('/api/terminal/session', async (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    if (!verifyAccessTokenIfConfigured(req)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const resetRequested = Boolean(req.body && req.body.reset === true);
    const existingId = resetRequested ? null : getSessionIdFromRequest(req);
    const sessionId = existingId || crypto.randomUUID();
    const signedToken = createSignedSessionToken(sessionId);
    const wsTicket = createWsTicket(sessionId);

    setSessionCookie(req, res, signedToken);
    res.json({
      sessionToken: signedToken,
      wsTicket,
    });
  });

  const httpServer = http.createServer(app);
  attachTerminalWebSocketServer(httpServer);

  if (!config.isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(config.port, '0.0.0.0', () => {
    console.log(`WebLinux listening on http://0.0.0.0:${config.port}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, cleaning up terminal sessions...`);
    await shutdownAllSessions();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Failed to start WebLinux server:', err);
  process.exit(1);
});
