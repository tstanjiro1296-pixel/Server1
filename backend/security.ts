import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import { config } from './config.ts';

const COOKIE_NAME = 'weblinux_sid';
const SESSION_ID_RE = /^[a-f0-9-]{16,64}$/;
const TICKET_TTL_MS = 60_000;

function signValue(payload: string): string {
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payload)
    .digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createSignedSessionToken(sessionId: string): string {
  const sig = signValue(`sid:${sessionId}`);
  return `${sessionId}.${sig}`;
}

export function verifySignedSessionToken(token: string | undefined | null): string | null {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const sessionId = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const expected = signValue(`sid:${sessionId}`);
  return safeEqual(sig, expected) ? sessionId : null;
}

export function createWsTicket(sessionId: string): string {
  const exp = Date.now() + TICKET_TTL_MS;
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = `${sessionId}.${exp}.${nonce}`;
  const sig = signValue(`ws:${payload}`);
  return `${payload}.${sig}`;
}

export function verifyWsTicket(ticket: string | undefined | null): string | null {
  if (!ticket || typeof ticket !== 'string') return null;
  const parts = ticket.split('.');
  if (parts.length !== 4) return null;
  const [sessionId, expStr, nonce, sig] = parts;
  if (!SESSION_ID_RE.test(sessionId) || !nonce || !sig) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  const expected = signValue(`ws:${sessionId}.${expStr}.${nonce}`);
  return safeEqual(sig, expected) ? sessionId : null;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function getSessionIdFromRequest(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const verified = verifySignedSessionToken(auth.slice(7).trim());
    if (verified) return verified;
  }
  const cookies = parseCookies(req.headers.cookie);
  return verifySignedSessionToken(cookies[COOKIE_NAME]);
}

export function isRequestHttps(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

export function setSessionCookie(req: Request, res: Response, signedToken: string): void {
  const isHttps = isRequestHttps(req);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(signedToken)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=86400',
  ];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Non-browser clients or same-origin requests without Origin header
    return true;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  const hostHeader =
    (typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : undefined) || req.headers.host;
  if (!hostHeader) return false;
  if (parsedOrigin.host === hostHeader) return true;

  // Allow localhost/127.0.0.1 mismatches only on localhost dev ports
  const originHostname = parsedOrigin.hostname;
  const reqHostname = hostHeader.split(':')[0];
  if (
    (originHostname === 'localhost' || originHostname === '127.0.0.1') &&
    (reqHostname === 'localhost' || reqHostname === '127.0.0.1')
  ) {
    return true;
  }
  return false;
}

export function verifyAccessTokenIfConfigured(req: IncomingMessage): boolean {
  if (!config.accessToken) return true;
  const headerToken = req.headers['x-weblinux-token'];
  if (typeof headerToken === 'string' && safeEqual(headerToken, config.accessToken)) {
    return true;
  }
  return false;
}

export function sanitizeSessionId(raw: string): string {
  if (!SESSION_ID_RE.test(raw)) {
    throw new Error('Invalid session identifier');
  }
  return raw;
}
