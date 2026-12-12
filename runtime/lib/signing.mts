// Zero-dependency Ed25519 registry manifest signing and JWKS verification via node:crypto.
import crypto from 'node:crypto';

export interface PublicJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
  readonly kid: string;
  readonly use: 'sig';
  readonly alg: 'EdDSA';
}

export interface PublicJwks {
  readonly keys: readonly PublicJwk[];
}

export interface RegistryKeypair {
  readonly kid: string;
  readonly algorithm: 'Ed25519';
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly publicJwk: PublicJwk;
}

export interface PublicKeyEntry {
  readonly kid: string;
  readonly publicKeyPem: string;
}

export interface ManifestSignature {
  readonly spiVersion: '0.2';
  readonly kid: string;
  readonly alg: 'EdDSA';
  readonly target: string;
  readonly payloadSha256: string;
  readonly signature: string;
  readonly signedAt: string;
}

export interface SignatureVerifyResult {
  readonly ok: boolean;
  readonly kid?: string;
  readonly error?: string;
}

function sha256Hex(payload: string): string {
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function toEd25519PublicJwk(publicKeyPem: string, kid: string): PublicJwk {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const rawJwk = keyObj.export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string };
  if (rawJwk.kty !== 'OKP' || rawJwk.crv !== 'Ed25519' || typeof rawJwk.x !== 'string' || !rawJwk.x) {
    throw new Error(`Expected Ed25519 public key for kid "${kid}"`);
  }
  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: rawJwk.x,
    kid,
    use: 'sig',
    alg: 'EdDSA',
  };
}

/**
 * Generates an Ed25519 keypair for signing static registry integrity manifests.
 */
export function generateRegistryKeypair(kid?: string): RegistryKeypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const resolvedKid =
    kid && kid.trim()
      ? kid.trim()
      : `ed25519-${sha256Hex(publicKeyPem).slice(0, 12)}`;
  const publicJwk = toEd25519PublicJwk(publicKeyPem, resolvedKid);
  return {
    kid: resolvedKid,
    algorithm: 'Ed25519',
    publicKeyPem,
    privateKeyPem,
    publicJwk,
  };
}

/**
 * Exports one or more Ed25519 public keys as a standard JWK Set (`PublicJwks`).
 */
export function exportPublicJwks(keys: readonly PublicKeyEntry[]): PublicJwks {
  const exported: PublicJwk[] = keys.map((entry) => toEd25519PublicJwk(entry.publicKeyPem, entry.kid));
  return { keys: exported };
}

/**
 * Signs an integrity manifest payload string using an Ed25519 private key in PEM format.
 */
export function signPayload(payload: string, privateKeyPem: string, kid: string): ManifestSignature {
  const resolvedKid = kid.trim();
  if (!resolvedKid) {
    throw new Error('Signing key id (kid) must be non-empty');
  }
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const sigBytes = crypto.sign(null, Buffer.from(payload, 'utf8'), keyObj);
  return {
    spiVersion: '0.2',
    kid: resolvedKid,
    alg: 'EdDSA',
    target: '/v0.1/integrity.json',
    payloadSha256: sha256Hex(payload),
    signature: sigBytes.toString('base64url'),
    signedAt: new Date().toISOString(),
  };
}

/**
 * Verifies a `ManifestSignature` over `payload` against a `PublicJwks` keyset.
 */
export function verifyPayloadSignature(
  payload: string,
  sig: ManifestSignature,
  jwks: PublicJwks,
): SignatureVerifyResult {
  if (!sig || typeof sig !== 'object') {
    return { ok: false, error: 'Missing signature object' };
  }
  const sigAny = sig as ManifestSignature & { readonly algorithm?: string; readonly curve?: string };
  const alg = sigAny.alg ?? sigAny.algorithm;
  if (alg !== 'EdDSA' || (sigAny.curve !== undefined && sigAny.curve !== 'Ed25519')) {
    return { ok: false, kid: sig.kid, error: `Unsupported signature algorithm "${String(alg)}"` };
  }
  if (!sig.kid || typeof sig.kid !== 'string') {
    return { ok: false, error: 'Signature missing key id (kid)' };
  }
  if (!sig.signature || typeof sig.signature !== 'string') {
    return { ok: false, kid: sig.kid, error: 'Signature missing base64url signature value' };
  }
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    return { ok: false, kid: sig.kid, error: 'JWKS contains no public keys' };
  }

  const jwk = jwks.keys.find((k) => k.kid === sig.kid);
  if (!jwk) {
    return { ok: false, kid: sig.kid, error: `No matching public key found in JWKS for kid "${sig.kid}"` };
  }
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || !jwk.x) {
    return { ok: false, kid: sig.kid, error: `Invalid Ed25519 JWK for kid "${sig.kid}"` };
  }

  const actualSha = sha256Hex(payload);
  if (sig.payloadSha256 && sig.payloadSha256 !== actualSha) {
    return {
      ok: false,
      kid: sig.kid,
      error: `Payload SHA-256 mismatch (expected ${sig.payloadSha256}, got ${actualSha})`,
    };
  }

  try {
    const publicKey = crypto.createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
      format: 'jwk',
    });
    const verified = crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      publicKey,
      Buffer.from(sig.signature, 'base64url'),
    );
    if (!verified) {
      return { ok: false, kid: sig.kid, error: 'Ed25519 signature verification failed' };
    }
    return { ok: true, kid: sig.kid };
  } catch (err) {
    return {
      ok: false,
      kid: sig.kid,
      error: `Signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
