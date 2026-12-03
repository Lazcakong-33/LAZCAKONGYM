#!/usr/bin/env node
// Read-only staging pilot. Node 22; no dependencies or GitHub write credentials.
// node scripts/ota-staging-preflight.mjs --self-test
// node scripts/ota-staging-preflight.mjs manifest.staging.json bundle.zip ota-public-key.pem
// The second command requires a short-lived admin session in OTA_ADMIN_ID_TOKEN.
// Never paste the token into a command line, source file, CI log or shared chat.
// No command here publishes, authorizes an OTA, or changes a service.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';

const AUTHORIZED = '12cfccb5e41accd3819cc39c99e7adde561da743b4b53949f85f0b5d9686452e';
const REVOKED = new Set([
  '87d431e1901b7c79cf75e11ce353d3782ffbba010c518ca4e1fdb636525e94ef',
  '603d08a67bcf2efdf4f3207b6064d12ce9e787edf5cf92fd994bcd094174cd7e',
]);
const NATIVE_VERSION = 70000;
const CAPACITOR_MAJOR = 8;
const ASSET_BASE = 'https://github.com/Lazcakong-33/LAZCAKONGYM/releases/download/';
const ADMIN_STATUS = 'https://lazcakongym.ai.studio/api/admin/ota/status';
const WEB_SCOPES = new Set(['ui', 'library', 'react_ts', 'assets']);

function requireCheck(condition, code) {
  if (!condition) throw new Error(code);
}

function fingerprint(key) {
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}

// Wire format matches buildCanonicalManifestSigningPayload in otaUpdateController.ts.
function canonical(m) {
  return Buffer.from([m.version, m.buildId, m.channel, m.url, m.checksum.toLowerCase(),
    m.contentsPolicy, m.minNativeVersionCode, m.capacitorMajor,
    m.requiresApkUpdate ? '1' : '0', m.urgency === 'critical' ? 'critical' : 'optional',
  ].join('|'), 'utf8');
}

function validateCandidate(m, pem, zipHash, trustedFingerprint = AUTHORIZED) {
  requireCheck(m && typeof m === 'object' && !Array.isArray(m), 'MANIFIESTO_INVALIDO');
  const version = typeof m.version === 'string' && /^([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})$/.exec(m.version);
  requireCheck(version && version.slice(1).every(part => String(Number(part)) === part), 'VERSION_INVALIDA');
  const [major, minor, patch] = version.slice(1).map(Number);
  requireCheck(major > 7 || (major === 7 && (minor > 0 || patch >= 20)), 'VERSION_REVOCADA_O_ANTIGUA');
  requireCheck(m.channel === 'staging', 'CANAL_NO_ES_STAGING');
  requireCheck(typeof m.buildId === 'string' && /^[\w.-]{1,128}$/.test(m.buildId), 'BUILD_ID_INVALIDO');
  requireCheck(m.url === ASSET_BASE + 'ota-staging-v' + m.version +
    '/lazcakongym-ota-' + m.version + '.zip', 'URL_HTTPS_STAGING_NO_COINCIDE');
  requireCheck(m.contentsPolicy === 'web_assets_only' &&
    (m.requiresApkUpdate === undefined || m.requiresApkUpdate === false), 'REQUIERE_CAMBIO_NATIVO');
  requireCheck(m.changedScopes === undefined || (Array.isArray(m.changedScopes) &&
    m.changedScopes.every(scope => WEB_SCOPES.has(scope))), 'ALCANCE_NO_WEB');
  requireCheck(Number.isInteger(m.minNativeVersionCode) && m.minNativeVersionCode > 0 &&
    m.minNativeVersionCode <= NATIVE_VERSION && m.capacitorMajor === CAPACITOR_MAJOR &&
    (m.maxNativeVersionCode === undefined ||
      (Number.isInteger(m.maxNativeVersionCode) && m.maxNativeVersionCode >= NATIVE_VERSION)),
  'APK_70000_INCOMPATIBLE');
  requireCheck(m.urgency === undefined || ['optional', 'critical'].includes(m.urgency), 'URGENCIA_INVALIDA');
  requireCheck(typeof m.checksum === 'string' && /^[a-f0-9]{64}$/i.test(m.checksum) &&
    zipHash === m.checksum.toLowerCase(), 'SHA256_ZIP_NO_COINCIDE');
  requireCheck(typeof pem === 'string' && /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pem),
    'SE_REQUIERE_CLAVE_PUBLICA_PEM');
  let key;
  try { key = createPublicKey(pem); } catch { throw new Error('CLAVE_PUBLICA_INVALIDA'); }
  requireCheck(key.asymmetricKeyType === 'ed25519', 'CLAVE_NO_ES_ED25519');
  const fp = fingerprint(key);
  requireCheck(!REVOKED.has(fp), 'CLAVE_PUBLICA_REVOCADA');
  requireCheck(fp === trustedFingerprint, 'HUELLA_PUBLICA_NO_AUTORIZADA');
  requireCheck(m.signatureAlgorithm === 'ed25519' && typeof m.signature === 'string' &&
    /^[A-Za-z0-9+/]{86}==$/.test(m.signature), 'FIRMA_ED25519_AUSENTE_O_INVALIDA');
  const signature = Buffer.from(m.signature, 'base64');
  requireCheck(signature.toString('base64') === m.signature &&
    verify(null, canonical(m), key, signature), 'FIRMA_ED25519_NO_VERIFICA');
  return fp;
}

function validateServer(status, expectedFingerprint) {
  requireCheck(status?.success === true &&
    typeof status.hasEd25519PublicKey === 'boolean' &&
    Object.hasOwn(status, 'ed25519PublicKeyFingerprint') &&
    typeof status.ed25519PublicKeyRevoked === 'boolean', 'ESTADO_SERVIDOR_NO_VERIFICABLE');
  requireCheck(status.ed25519PublicKeyRevoked !== true, 'SERVIDOR_TIENE_CLAVE_REVOCADA');
  requireCheck(status.hasEd25519PublicKey === true, 'SERVIDOR_SIN_CLAVE_PUBLICA_VALIDA');
  requireCheck(status.ed25519PublicKeyFingerprint === expectedFingerprint, 'HUELLA_SERVIDOR_NO_COINCIDE');
  requireCheck(status.supportedCapacitorMajor === CAPACITOR_MAJOR, 'CAPACITOR_SERVIDOR_NO_COINCIDE');
}

async function liveStatus() {
  const token = process.env.OTA_ADMIN_ID_TOKEN?.trim();
  requireCheck(token, 'FALTA_SESION_ADMIN_PARA_VERIFICAR_SERVIDOR');
  let res;
  try {
    res = await fetch(ADMIN_STATUS, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', 'cache-control': 'no-cache' },
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
  } catch { throw new Error('ESTADO_SERVIDOR_INACCESIBLE'); }
  requireCheck(res.status !== 401 && res.status !== 403, 'SESION_ADMIN_SIN_ACCESO_AL_ESTADO');
  requireCheck(res.ok, 'ESTADO_SERVIDOR_HTTP_' + res.status);
  try {
    const { success, hasEd25519PublicKey, ed25519PublicKeyFingerprint,
      ed25519PublicKeyRevoked, supportedCapacitorMajor } = await res.json();
    return { success, hasEd25519PublicKey, ed25519PublicKeyFingerprint,
      ed25519PublicKeyRevoked, supportedCapacitorMajor };
  } catch { throw new Error('ESTADO_SERVIDOR_NO_VERIFICABLE'); }
}

async function zipSha256(path) {
  const hash = createHash('sha256');
  let first = true;
  for await (const chunk of createReadStream(path)) {
    if (first) {
      requireCheck(chunk.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4])), 'ZIP_INVALIDO');
      first = false;
    }
    hash.update(chunk);
  }
  requireCheck(!first, 'ZIP_INVALIDO');
  return hash.digest('hex');
}

function selfTest() {
  // Disposable fixture only. Does not generate, load or replace any real signing key.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const fp = fingerprint(publicKey);
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const hash = createHash('sha256').update('fixture').digest('hex');
  const m = {
    version: '7.0.20', buildId: 'fixture', channel: 'staging',
    url: ASSET_BASE + 'ota-staging-v7.0.20/lazcakongym-ota-7.0.20.zip',
    checksum: hash, contentsPolicy: 'web_assets_only', changedScopes: ['assets'],
    minNativeVersionCode: NATIVE_VERSION, capacitorMajor: CAPACITOR_MAJOR,
    requiresApkUpdate: false, urgency: 'optional', signatureAlgorithm: 'ed25519',
  };
  m.signature = sign(null, canonical(m), privateKey).toString('base64');
  const server = { success: true, hasEd25519PublicKey: true, ed25519PublicKeyFingerprint: fp,
    ed25519PublicKeyRevoked: false, supportedCapacitorMajor: CAPACITOR_MAJOR };
  const candidate = (overrides = {}, zip = hash, allowed = fp) =>
    validateCandidate({ ...m, ...overrides }, pem, zip, allowed);
  assert.equal(candidate(), fp);
  assert.doesNotThrow(() => validateServer(server, fp));
  assert.throws(() => candidate({}, 'f'.repeat(64)), /SHA256_ZIP_NO_COINCIDE/);
  assert.throws(() => candidate({ buildId: 'alterado' }), /FIRMA_ED25519_NO_VERIFICA/);
  assert.throws(() => candidate({ signature: '' }), /FIRMA_ED25519_AUSENTE_O_INVALIDA/);
  assert.throws(() => candidate({ minNativeVersionCode: 70001 }), /APK_70000_INCOMPATIBLE/);
  assert.throws(() => candidate({ changedScopes: ['android_java'] }), /ALCANCE_NO_WEB/);
  assert.throws(() => candidate({ requiresApkUpdate: true }), /REQUIERE_CAMBIO_NATIVO/);
  assert.throws(() => candidate({ version: '7.0.19' }), /VERSION_REVOCADA_O_ANTIGUA/);
  assert.throws(() => candidate({ channel: 'production' }), /CANAL_NO_ES_STAGING/);
  assert.throws(() => candidate({ url: m.url.replace('https:', 'http:') }), /URL_HTTPS_STAGING_NO_COINCIDE/);
  assert.throws(() => candidate({}, hash, AUTHORIZED), /HUELLA_PUBLICA_NO_AUTORIZADA/);
  assert.throws(() => validateServer({}, fp), /ESTADO_SERVIDOR_NO_VERIFICABLE/);
  assert.throws(() => validateServer({ ...server, hasEd25519PublicKey: false }, fp), /SERVIDOR_SIN_CLAVE_PUBLICA_VALIDA/);
  assert.throws(() => validateServer({ ...server, ed25519PublicKeyFingerprint: AUTHORIZED }, fp), /HUELLA_SERVIDOR_NO_COINCIDE/);
  assert.throws(() => validateServer({ ...server, ed25519PublicKeyRevoked: true }, fp), /SERVIDOR_TIENE_CLAVE_REVOCADA/);
  console.log('PREFLIGHT_SELF_TEST_OK: 16 comprobaciones aisladas; sin publicación.');
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--self-test') {
    selfTest();
  } else {
    requireCheck(args.length === 3 && args.every(arg => !arg.startsWith('--')),
      'USO: manifest.staging.json bundle.zip ota-public-key.pem | --self-test');
    // Fail before hashing or rebuilding anything if the live server rejects the key.
    validateServer(await liveStatus(), AUTHORIZED);
    const [manifestPath, zipPath, publicKeyPath] = args;
    let manifest;
    let pem;
    try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
    catch { throw new Error('MANIFIESTO_ILEGIBLE_O_INVALIDO'); }
    try { pem = await readFile(publicKeyPath, 'utf8'); }
    catch { throw new Error('ARCHIVO_DE_CLAVE_PUBLICA_ILEGIBLE'); }
    validateCandidate(manifest, pem, await zipSha256(zipPath));
    console.log('PREFLIGHT_OK: servidor, firma, SHA-256 y compatibilidad declarada. Nada se publicó.');
  }
} catch (error) {
  const message = error?.message ?? '';
  console.error('PREFLIGHT_BLOQUEADO: ' +
    (/^[A-Z0-9_]+$/.test(message) || message.startsWith('USO:') ? message : 'ERROR_DE_VALIDACION_O_LECTURA'));
  process.exitCode = 1;
}

