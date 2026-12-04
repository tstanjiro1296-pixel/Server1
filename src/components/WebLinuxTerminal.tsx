import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';

interface ServerMessage {
  type: 'ready' | 'output' | 'exit' | 'error' | 'pong';
  data?: string;
  message?: string;
  mode?: string;
  isReconnect?: boolean;
}

interface SessionResponse {
  sessionToken: string;
  wsTicket: string;
}

export function WebLinuxTerminal() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sessionTokenRef = useRef<string | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let reconnectAttempts = 0;
    let rapidExitCount = 0;
    let connectedAt = 0;
    let hasConnectedOnce = false;
    let rafResize = 0;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily:
        "'Ubuntu Mono', 'JetBrains Mono', 'Fira Code', 'DejaVu Sans Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 14,
      lineHeight: 1.28,
      letterSpacing: 0,
      scrollback: 5000,
      convertEol: false,
      allowProposedApi: true,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      theme: {
        background: '#0a0d12',
        foreground: '#e6edf3',
        cursor: '#4ade80',
        cursorAccent: '#0a0d12',
        selectionBackground: 'rgba(59, 130, 246, 0.35)',
        black: '#161b22',
        red: '#ef4444',
        green: '#22c55e',
        yellow: '#eab308',
        blue: '#3b82f6',
        magenta: '#a855f7',
        cyan: '#06b6d4',
        white: '#e6edf3',
        brightBlack: '#6e7681',
        brightRed: '#f87171',
        brightGreen: '#4ade80',
        brightYellow: '#facc15',
        brightBlue: '#60a5fa',
        brightMagenta: '#c084fc',
        brightCyan: '#22d3ee',
        brightWhite: '#ffffff',
      },
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);
    fitAddon.fit();
    term.focus();

    const sendJson = (payload: Record<string, unknown>) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    // Custom keybindings: Ctrl+Shift+C (copy), Ctrl+Shift+V (paste), Cmd+C (copy if selected)
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== 'keydown') return true;

      const isCopyShortcut =
        (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'c') ||
        (event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'c' && term.hasSelection());

      if (isCopyShortcut) {
        const selected = term.getSelection();
        if (selected && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(selected).catch(() => {});
        }
        return false;
      }

      const isPasteShortcut =
        event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'v';

      if (isPasteShortcut) {
        if (navigator.clipboard?.readText) {
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text) {
                sendJson({ type: 'input', data: text });
              }
            })
            .catch(() => {});
        }
        return false;
      }

      return true;
    });

    const dataDisposable = term.onData((data) => {
      sendJson({ type: 'input', data });
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      sendJson({ type: 'resize', cols, rows });
    });

    const handleFit = () => {
      if (disposed) return;
      if (rafResize) cancelAnimationFrame(rafResize);
      rafResize = requestAnimationFrame(() => {
        if (disposed) return;
        try {
          fitAddon.fit();
        } catch {
          // Ignore transient layout measurements
        }
      });
    };

    const resizeObserver = new ResizeObserver(handleFit);
    resizeObserver.observe(container);
    window.addEventListener('resize', handleFit);

    const scheduleReconnect = (delayMs: number) => {
      if (disposed) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delayMs);
    };

    const connect = async (resetSession = false) => {
      if (disposed) return;

      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        };
        if (sessionTokenRef.current && !resetSession) {
          headers.Authorization = `Bearer ${sessionTokenRef.current}`;
        }

        const res = await fetch('/api/terminal/session', {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({ reset: resetSession }),
        });

        if (!res.ok) {
          throw new Error(`Session initialization failed (HTTP ${res.status})`);
        }

        const data = (await res.json()) as SessionResponse;
        sessionTokenRef.current = data.sessionToken;

        if (disposed) return;

        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${window.location.host}/ws/terminal?ticket=${encodeURIComponent(
          data.wsTicket,
        )}&cols=${term.cols}&rows=${term.rows}`;

        const socket = new WebSocket(wsUrl);
        ws = socket;

        socket.addEventListener('open', () => {
          if (disposed) {
            socket.close();
            return;
          }
          reconnectAttempts = 0;
          connectedAt = Date.now();
          hasConnectedOnce = true;
          fitAddon.fit();
          sendJson({ type: 'resize', cols: term.cols, rows: term.rows });
          term.focus();

          if (pingTimer !== null) window.clearInterval(pingTimer);
          pingTimer = window.setInterval(() => {
            sendJson({ type: 'ping' });
          }, 20_000);
        });

        socket.addEventListener('message', (event) => {
          if (disposed) return;
          let msg: ServerMessage;
          try {
            msg = JSON.parse(String(event.data)) as ServerMessage;
          } catch {
            return;
          }

          if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data);
          } else if (msg.type === 'error' && msg.message) {
            term.write(`\r\n\x1b[1;31m[WebLinux Error]\x1b[0m ${msg.message}\r\n`);
          } else if (msg.type === 'exit') {
            if (msg.message) {
              term.write(msg.message);
            }
            const aliveMs = Date.now() - connectedAt;
            rapidExitCount = aliveMs < 2000 ? rapidExitCount + 1 : 0;
            const restartDelay =
              rapidExitCount === 0
                ? 400
                : Math.min(10_000, 1000 * Math.pow(2, Math.min(rapidExitCount - 1, 3)));
            socket.close(1000, 'Restarting shell');
            scheduleReconnect(restartDelay);
          }
        });

        socket.addEventListener('close', (event) => {
          if (pingTimer !== null) {
            window.clearInterval(pingTimer);
            pingTimer = null;
          }
          if (disposed || event.code === 1000) return;

          reconnectAttempts += 1;
          const delay = Math.min(10_000, 1000 * Math.pow(2, Math.min(reconnectAttempts - 1, 3)));
          if (hasConnectedOnce) {
            term.write(
              `\r\n\x1b[33m[Connection lost. Reconnecting to Linux PTY in ${Math.round(
                delay / 1000,
              )}s...]\x1b[0m\r\n`,
            );
          }
          scheduleReconnect(delay);
        });

        socket.addEventListener('error', () => {
          // Handled cleanly by close listener
        });
      } catch (err) {
        if (disposed) return;
        reconnectAttempts += 1;
        const delay = Math.min(10_000, 1000 * Math.pow(2, Math.min(reconnectAttempts - 1, 3)));
        const message = err instanceof Error ? err.message : 'Unable to reach WebLinux backend';
        term.write(
          `\r\n\x1b[1;31m[WebLinux Connection Error]\x1b[0m ${message}. Retrying in ${Math.round(
            delay / 1000,
          )}s...\r\n`,
        );
        scheduleReconnect(delay);
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (rafResize) cancelAnimationFrame(rafResize);
      resizeObserver.disconnect();
      window.removeEventListener('resize', handleFit);
      dataDisposable.dispose();
      resizeDisposable.dispose();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close(1000, 'Unmount');
      }
      term.dispose();
    };
  }, []);

  return (
    <main
      className="w-screen h-screen bg-[#0a0d12] p-2 overflow-hidden select-text"
      onMouseDown={() => {
        const textarea = containerRef.current?.querySelector('textarea');
        textarea?.focus();
      }}
    >
      <div ref={containerRef} className="w-full h-full" />
    </main>
  );
}
