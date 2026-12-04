import crypto from 'node:crypto';

export type RuntimeMode = 'auto' | 'docker' | 'local-pty';

export interface WebLinuxConfig {
  port: number;
  isProduction: boolean;
  mode: RuntimeMode;
  dockerImage: string;
  containerMemoryBytes: number;
  containerNanoCpus: number;
  containerPidsLimit: number;
  sessionIdleMs: number;
  maxSessions: number;
  sessionSecret: string;
  accessToken: string | null;
}

const rawMode = (process.env.WEBLINUX_MODE || 'auto').toLowerCase();
const mode: RuntimeMode =
  rawMode === 'docker' || rawMode === 'local-pty' ? rawMode : 'auto';

const memoryMb = Math.max(128, Number(process.env.WEBLINUX_CONTAINER_MEMORY_MB) || 1024);
const cpus = Math.max(0.25, Number(process.env.WEBLINUX_CONTAINER_CPUS) || 1.0);
const pidsLimit = Math.max(32, Number(process.env.WEBLINUX_CONTAINER_PIDS_LIMIT) || 256);

export const config: WebLinuxConfig = {
  port: Number(process.env.PORT) || 3000,
  isProduction: process.env.NODE_ENV === 'production',
  mode,
  dockerImage: process.env.WEBLINUX_DOCKER_IMAGE || 'weblinux-ubuntu:24.04',
  containerMemoryBytes: memoryMb * 1024 * 1024,
  containerNanoCpus: Math.round(cpus * 1e9),
  containerPidsLimit: pidsLimit,
  sessionIdleMs: Math.max(60_000, Number(process.env.WEBLINUX_SESSION_IDLE_MS) || 30 * 60 * 1000),
  maxSessions: Math.max(1, Number(process.env.WEBLINUX_MAX_SESSIONS) || 20),
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  accessToken: process.env.WEBLINUX_ACCESS_TOKEN?.trim() || null,
};
