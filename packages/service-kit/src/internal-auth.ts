import crypto from 'node:crypto';

export interface GatewayPrincipal {
  userId?: string | null;
  username?: string | null;
  displayName?: string | null;
  isPlatformAdmin?: boolean;
  companyId?: string | null;
  employeeId?: string | null;
  employeeCode?: string | null;
  orgRole?: string | null;
  roleType?: string | null;
  authSource: 'session' | 'service_token' | 'demo';
}

export const GATEWAY_PRINCIPAL_HEADER = 'x-agenment-principal';
export const GATEWAY_TS_HEADER = 'x-agenment-gateway-ts';
export const GATEWAY_SIG_HEADER = 'x-agenment-gateway-sig';

function getInternalSecret(): string {
  return (
    process.env.INTERNAL_SERVICE_SECRET?.trim() ||
    process.env.MASTER_SECRET_KEY?.trim() ||
    'agenment-internal-gateway-dev-secret'
  );
}

export function signGatewayAssertion(principal: GatewayPrincipal, nowMs = Date.now()): Record<string, string> {
  const payloadB64 = Buffer.from(JSON.stringify(principal), 'utf8').toString('base64url');
  const ts = String(Math.floor(nowMs / 1000));
  const sig = crypto
    .createHmac('sha256', getInternalSecret())
    .update(`${ts}.${payloadB64}`)
    .digest('hex');
  return {
    [GATEWAY_PRINCIPAL_HEADER]: payloadB64,
    [GATEWAY_TS_HEADER]: ts,
    [GATEWAY_SIG_HEADER]: sig
  };
}

export function verifyGatewayAssertion(
  headers: Record<string, string | string[] | undefined>,
  maxSkewSec = 120
): GatewayPrincipal | null {
  const rawPayload = headers[GATEWAY_PRINCIPAL_HEADER];
  const rawTs = headers[GATEWAY_TS_HEADER];
  const rawSig = headers[GATEWAY_SIG_HEADER];
  const payloadB64 = Array.isArray(rawPayload) ? rawPayload[0] : rawPayload;
  const ts = Array.isArray(rawTs) ? rawTs[0] : rawTs;
  const sig = Array.isArray(rawSig) ? rawSig[0] : rawSig;
  if (!payloadB64 || !ts || !sig) return null;

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > maxSkewSec) return null;

  const expected = crypto
    .createHmac('sha256', getInternalSecret())
    .update(`${ts}.${payloadB64}`)
    .digest('hex');

  const sigBuf = Buffer.from(sig, 'hex');
  const expBuf = Buffer.from(expected, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as GatewayPrincipal;
  } catch {
    return null;
  }
}
