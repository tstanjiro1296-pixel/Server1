import type { WebSocket } from 'ws';
import pty, { type IPty } from 'node-pty';
import { config } from './config.ts';
import {
  ensureDockerContainer,
  ensureLocalLinuxEnvironment,
  getSanitizedShellEnv,
  isDockerCliAvailable,
  resolveBackendMode,
  stopAndRemoveSessionContainer,
  type ResolvedBackendMode,
} from './container.ts';
import { sanitizeSessionId } from './security.ts';

const MAX_SCROLLBACK_BYTES = 64 * 1024;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

export interface TerminalSession {
  id: string;
  mode: ResolvedBackendMode;
  containerName: string | null;
  ptyProcess: IPty;
  clients: Set<WebSocket>;
  scrollback: string;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  idleTimer: NodeJS.Timeout | null;
  exited: boolean;
}

const sessions = new Map<string, TerminalSession>();

function clampDimensions(cols?: number, rows?: number): { cols: number; rows: number } {
  const safeCols = Math.min(500, Math.max(10, Math.floor(Number(cols) || DEFAULT_COLS)));
  const safeRows = Math.min(200, Math.max(5, Math.floor(Number(rows) || DEFAULT_ROWS)));
  return { cols: safeCols, rows: safeRows };
}

function appendScrollback(session: TerminalSession, chunk: string): void {
  session.scrollback += chunk;
  if (session.scrollback.length > MAX_SCROLLBACK_BYTES) {
    session.scrollback = session.scrollback.slice(session.scrollback.length - MAX_SCROLLBACK_BYTES);
  }
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastOutput(session: TerminalSession, data: string): void {
  appendScrollback(session, data);
  for (const client of session.clients) {
    sendJson(client, { type: 'output', data });
  }
}

function scheduleIdleCleanup(session: TerminalSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  if (session.clients.size > 0) return;

  session.idleTimer = setTimeout(() => {
    void destroySession(session.id);
  }, config.sessionIdleMs);
}

export async function getOrCreateTerminalSession(
  rawSessionId: string,
  initialCols?: number,
  initialRows?: number,
): Promise<{ session: TerminalSession; isReconnect: boolean }> {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existing = sessions.get(sessionId);

  if (existing && !existing.exited) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    existing.lastActivityAt = Date.now();
    return { session: existing, isReconnect: true };
  }

  if (sessions.size >= config.maxSessions) {
    // Evict oldest idle session if limit reached
    let oldestIdle: TerminalSession | null = null;
    for (const s of sessions.values()) {
      if (s.clients.size === 0 && (!oldestIdle || s.lastActivityAt < oldestIdle.lastActivityAt)) {
        oldestIdle = s;
      }
    }
    if (oldestIdle) {
      await destroySession(oldestIdle.id);
    } else {
      throw new Error('Maximum active terminal sessions reached. Try closing unused terminals.');
    }
  }

  const { cols, rows } = clampDimensions(initialCols, initialRows);
  const mode = await resolveBackendMode();

  let containerName: string | null = null;
  let ptyProcess: IPty;

  if (mode === 'docker') {
    const hasCli = await isDockerCliAvailable();
    if (!hasCli) {
      throw new Error('Docker daemon detected, but docker CLI binary is missing on host.');
    }
    containerName = await ensureDockerContainer(sessionId);
    ptyProcess = pty.spawn(
      'docker',
      [
        'exec',
        '-it',
        '-e',
        'TERM=xterm-256color',
        '-e',
        'COLORTERM=truecolor',
        '-w',
        '/root',
        containerName,
        '/bin/bash',
        '-l',
      ],
      {
        name: 'xterm-256color',
        cols,
        rows,
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      },
    );
  } else {
    const setup = await ensureLocalLinuxEnvironment();
    const shellEnv = getSanitizedShellEnv(setup);
    if (setup.useUserMountNs && setup.enterScriptPath) {
      ptyProcess = pty.spawn('unshare', ['-U', '-r', '-m', setup.enterScriptPath], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: setup.homeDir,
        env: shellEnv,
      });
    } else {
      ptyProcess = pty.spawn(setup.bashPath, ['-i'], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: setup.homeDir,
        env: shellEnv,
      });
    }
  }

  const sessionObj: TerminalSession = {
    id: sessionId,
    mode,
    containerName,
    ptyProcess,
    clients: new Set<WebSocket>(),
    scrollback: '',
    cols,
    rows,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    idleTimer: null,
    exited: false,
  };

  ptyProcess.onData((data: string) => {
    sessionObj.lastActivityAt = Date.now();
    broadcastOutput(sessionObj, data);
  });

  ptyProcess.onExit(({ exitCode, signal }) => {
    sessionObj.exited = true;
    const notice = `\r\n\x1b[33m[Process exited (code=${exitCode}, signal=${signal ?? 'none'}). Reinitializing Bash PTY...]\x1b[0m\r\n`;
    for (const client of sessionObj.clients) {
      sendJson(client, { type: 'exit', exitCode, signal, message: notice });
    }
    if (sessionObj.idleTimer) {
      clearTimeout(sessionObj.idleTimer);
    }
    sessions.delete(sessionId);
  });

  sessions.set(sessionId, sessionObj);
  return { session: sessionObj, isReconnect: false };
}

export function attachClientToSession(
  target: TerminalSession,
  ws: WebSocket,
  isReconnect: boolean,
): void {
  if (target.idleTimer) {
    clearTimeout(target.idleTimer);
    target.idleTimer = null;
  }
  target.clients.add(ws);
  target.lastActivityAt = Date.now();

  sendJson(ws, {
    type: 'ready',
    mode: target.mode,
    isReconnect,
    cols: target.cols,
    rows: target.rows,
  });

  if (isReconnect && target.scrollback.length > 0) {
    sendJson(ws, { type: 'output', data: target.scrollback });
  } else if (!isReconnect) {
    sendJson(ws, {
      type: 'output',
      data: '\x1b[1;32mWebLinux OS Connected to Linux Kernel PTY\x1b[0m\r\n\r\n',
    });
  }
}

export function detachClientFromSession(target: TerminalSession, ws: WebSocket): void {
  target.clients.delete(ws);
  target.lastActivityAt = Date.now();
  scheduleIdleCleanup(target);
}

export function writeToSession(target: TerminalSession, data: string): void {
  if (target.exited) return;
  target.lastActivityAt = Date.now();
  target.ptyProcess.write(data);
}

export function resizeSession(target: TerminalSession, cols: number, rows: number): void {
  if (target.exited) return;
  const clamped = clampDimensions(cols, rows);
  if (target.cols === clamped.cols && target.rows === clamped.rows) return;
  target.cols = clamped.cols;
  target.rows = clamped.rows;
  try {
    target.ptyProcess.resize(clamped.cols, clamped.rows);
  } catch {
    // Ignore transient resize errors if process just exited
  }
}

export async function destroySession(rawSessionId: string): Promise<void> {
  const sessionId = sanitizeSessionId(rawSessionId);
  const target = sessions.get(sessionId);
  if (!target) return;

  sessions.delete(sessionId);
  if (target.idleTimer) {
    clearTimeout(target.idleTimer);
    target.idleTimer = null;
  }
  try {
    if (!target.exited) {
      target.ptyProcess.kill('SIGTERM');
    }
  } catch {
    // Ignore if already exited
  }
  for (const client of target.clients) {
    try {
      client.close(1000, 'Session closed');
    } catch {
      // ignore
    }
  }
  target.clients.clear();

  if (target.mode === 'docker') {
    await stopAndRemoveSessionContainer(sessionId);
  }
}

export async function shutdownAllSessions(): Promise<void> {
  const ids = Array.from(sessions.keys());
  await Promise.all(ids.map((id) => destroySession(id)));
}
