import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { isAllowedOrigin, verifyWsTicket } from './security.ts';
import {
  attachClientToSession,
  detachClientFromSession,
  getOrCreateTerminalSession,
  resizeSession,
  writeToSession,
  type TerminalSession,
} from './terminal.ts';

interface ClientMessage {
  type: 'input' | 'resize' | 'ping';
  data?: unknown;
  cols?: unknown;
  rows?: unknown;
}

const HEARTBEAT_INTERVAL_MS = 25_000;

export function attachTerminalWebSocketServer(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
  });

  const aliveMap = new WeakMap<WebSocket, boolean>();

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws/terminal') {
      // Allow Vite dev middleware or other non-terminal upgrades if any
      return;
    }

    if (!isAllowedOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const ticket = url.searchParams.get('ticket');
    const sessionId = verifyWsTicket(ticket);
    if (!sessionId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const cols = Number(url.searchParams.get('cols')) || undefined;
    const rows = Number(url.searchParams.get('rows')) || undefined;

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { sessionId, cols, rows });
    });
  });

  wss.on(
    'connection',
    async (
      ws: WebSocket,
      _req: IncomingMessage,
      meta: { sessionId: string; cols?: number; rows?: number },
    ) => {
      aliveMap.set(ws, true);
      ws.on('pong', () => {
        aliveMap.set(ws, true);
      });

      let session: TerminalSession | null = null;
      const pendingInputs: string[] = [];
      let pendingResize: { cols: number; rows: number } | null = null;

      ws.on('message', (raw) => {
        let parsed: ClientMessage;
        try {
          parsed = JSON.parse(raw.toString('utf8')) as ClientMessage;
        } catch {
          return;
        }

        if (!parsed || typeof parsed !== 'object') return;

        if (parsed.type === 'ping') {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          return;
        }

        if (parsed.type === 'input' && typeof parsed.data === 'string') {
          if (session) {
            writeToSession(session, parsed.data);
          } else if (pendingInputs.length < 256) {
            pendingInputs.push(parsed.data);
          }
          return;
        }

        if (
          parsed.type === 'resize' &&
          typeof parsed.cols === 'number' &&
          typeof parsed.rows === 'number'
        ) {
          if (session) {
            resizeSession(session, parsed.cols, parsed.rows);
          } else {
            pendingResize = { cols: parsed.cols, rows: parsed.rows };
          }
        }
      });

      ws.on('close', () => {
        if (session) {
          detachClientFromSession(session, ws);
        }
      });

      ws.on('error', () => {
        if (session) {
          detachClientFromSession(session, ws);
        }
      });

      try {
        const result = await getOrCreateTerminalSession(meta.sessionId, meta.cols, meta.rows);
        if (ws.readyState !== ws.OPEN) {
          return;
        }
        session = result.session;
        attachClientToSession(session, ws, result.isReconnect);

        const queuedResize = pendingResize as { cols: number; rows: number } | null;
        if (queuedResize) {
          resizeSession(session, queuedResize.cols, queuedResize.rows);
        }
        for (const chunk of pendingInputs) {
          writeToSession(session, chunk);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to initialize Linux PTY';
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message }));
          ws.close(1011, 'PTY initialization error');
        }
      }
    },
  );

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (aliveMap.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveMap.set(client, false);
      client.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => {
    clearInterval(heartbeat);
  });

  return wss;
}
