import crypto from 'node:crypto';
import { AppError } from '../errors.js';

export const ROLES = Object.freeze(['customer', 'restaurant', 'rider', 'admin']);

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function base64UrlDecode(input) {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padding), 'base64').toString('utf8');
}

export function signJwt(payload, secret, ttlSeconds = 86400) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSeconds
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  return `${signingInput}.${signature}`;
}

export function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing authentication token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed JWT token');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed JWT header');
  }
  if (header?.alg !== 'HS256') {
    throw new AppError(401, 'INVALID_TOKEN', 'Unsupported JWT algorithm');
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

  const sigBuf = Buffer.from(encodedSignature);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid JWT signature');
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed JWT payload');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp <= nowSec) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'JWT token has expired');
  }

  if (!payload.sub || !ROLES.includes(payload.role)) {
    throw new AppError(401, 'INVALID_TOKEN', 'JWT missing required claims');
  }

  return {
    id: payload.sub,
    role: payload.role,
    email: payload.email || null,
    name: payload.name || null
  };
}

export function extractBearerToken(req, query = null) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (query && query.get('token')) {
    return query.get('token').trim();
  }
  return null;
}

export function requireAuth(req, secret, query = null) {
  const token = extractBearerToken(req, query);
  return verifyJwt(token, secret);
}

export function requireRole(actor, allowedRoles) {
  if (!actor || !allowedRoles.includes(actor.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${actor?.role || 'anonymous'}' is not allowed to perform this action`,
      { allowed_roles: allowedRoles }
    );
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}
