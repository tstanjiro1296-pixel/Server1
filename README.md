# WebLinux

Browser-based full-screen Linux terminal connected to a real Linux kernel PTY over WebSocket (`xterm.js` + `node-pty` + `Express` + `ws` + `Docker`).

## Architecture

```
Browser (xterm.js)
      │
      │ WebSocket (/ws/terminal)
      ▼
Node.js Backend (server.ts + backend/websocket.ts + backend/terminal.ts)
      │
      │ node-pty
      ▼
Isolated Ubuntu 24.04 LTS Docker Container (or Local Linux PTY when Docker is absent)
      │
      ▼
Real Bash Shell & Linux Userspace
```

## Project Structure

- `server.ts` — Express HTTP server, session bootstrap (`/api/terminal/session`), health check (`/api/health`), WebSocket upgrade attachment, and Vite/static serving
- `backend/config.ts` — Environment configuration and container resource limits
- `backend/security.ts` — HMAC-signed session cookies, short-lived WebSocket tickets, origin validation
- `backend/container.ts` — Docker Engine API (`dockerode`) container & persistent volume lifecycle manager + local Linux PTY environment setup
- `backend/terminal.ts` — `node-pty` session pool, scrollback replay buffer, resize (`SIGWINCH`), `SIGINT`/`SIGTERM` cleanup
- `backend/websocket.ts` — Bidirectional WebSocket bridge with ping/pong heartbeats
- `src/components/WebLinuxTerminal.tsx` — Full-viewport `xterm.js` terminal (`@xterm/addon-fit`, `@xterm/addon-web-links`, copy/paste shortcuts, auto-reconnect)
- `docker/Dockerfile` & `docker/entrypoint.sh` — Hardened Ubuntu 24.04 LTS container image with compilers, runtimes, networking tools, and editors
- `docker-compose.yml` — Multi-service orchestration building `weblinux-ubuntu:24.04` and running `weblinux-server`
- `deploy/nginx-weblinux.conf` — Production Nginx reverse proxy with HTTPS/TLS and WebSocket support

---

## Local Development

### Prerequisites
- Node.js 22+
- Build tools (`gcc`, `g++`, `make`, `python3`) for `node-pty`
- Optional: Docker Engine (for per-session isolated Ubuntu 24.04 containers)

### Setup & Run
```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`.

### Build & Production Start
```bash
npm run build
NODE_ENV=production node server.ts
```

---

## Docker-Based Deployment (Recommended for Public Hosting)

1. Build the Ubuntu 24.04 LTS sandbox image and start WebLinux:
```bash
export SESSION_SECRET=$(openssl rand -hex 32)
docker compose up -d --build
```

2. Verify the Ubuntu sandbox image and running server:
```bash
docker images weblinux-ubuntu:24.04
curl -s http://127.0.0.1:3000/api/health
```

Each browser session automatically receives an isolated, non-privileged `weblinux-ubuntu:24.04` container with:
- Persistent Docker volumes mounted at `/workspace` and `/root`
- `Privileged: false`, `CapDrop: ALL`, `no-new-privileges:true`
- Memory (`WEBLINUX_CONTAINER_MEMORY_MB`), CPU (`WEBLINUX_CONTAINER_CPUS`), and PIDs (`WEBLINUX_CONTAINER_PIDS_LIMIT`) limits

---

## Ubuntu 24.04 VPS Deployment + Nginx + HTTPS

### 1. Install Docker Engine & Nginx on Ubuntu VPS
```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y ca-certificates curl gnupg nginx certbot python3-certbot-nginx

# Install Docker Engine
curl -fsSL https://get.docker.com | sudo sh
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
```

### 2. Clone & Configure WebLinux
```bash
git clone <your-repo-url> /opt/weblinux
cd /opt/weblinux
cp .env.example .env
echo "SESSION_SECRET=$(openssl rand -hex 32)" >> .env
```

Build the sandbox container and start via Docker Compose:
```bash
docker compose up -d --build
```

### 3. Configure Nginx Reverse Proxy & SSL
```bash
sudo cp /opt/weblinux/deploy/nginx-weblinux.conf /etc/nginx/sites-available/weblinux
# Replace weblinux.example.com with your domain
sudo sed -i 's/weblinux.example.com/terminal.yourdomain.com/g' /etc/nginx/sites-available/weblinux
sudo ln -sf /etc/nginx/sites-available/weblinux /etc/nginx/sites-enabled/weblinux
sudo rm -f /etc/nginx/sites-enabled/default

# Obtain Let's Encrypt TLS certificate
sudo certbot --nginx -d terminal.yourdomain.com

# Test and reload Nginx
sudo nginx -t && sudo systemctl reload nginx
```

---

## Security Notes
- The Docker socket (`/var/run/docker.sock`) is never exposed to the browser or mounted inside user terminal containers.
- Host environment secrets (`GEMINI_API_KEY`, `SESSION_SECRET`, etc.) are stripped from spawned shell environments.
- WebSocket connections validate `Origin` headers and require a short-lived HMAC-signed ticket issued by `/api/terminal/session`.
- Optional token gate: set `WEBLINUX_ACCESS_TOKEN` in `.env` to require `x-weblinux-token` header on session creation.
