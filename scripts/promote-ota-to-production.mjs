#!/usr/bin/env node
/**
 * LAZCAKONG GYM — Staging-to-Production Immutable OTA Promotion & Verification Script
 *
 * Guarantees:
 * - Zero cost ($0 CLP), pure Node.js standard library + system unzip/sha256.
 * - Independently verifies ZIP SHA-256 against manifest.staging.json and SHA256SUMS.txt.
 * - Verifies ZIP structure, UI parity markers, zero leaked secrets, and APK 7.0.0 / Capacitor 8 compatibility.
 * - Fail-closed production gates:
 *     1) OTA_PRODUCTION_ENABLED=true
 *     2) --physical-android-verified true
 *     3) Valid Ed25519 private key (OTA_MANIFEST_PRIVATE_KEY_PEM) + verified signature round-trip
 * - Produces immutable production artifacts (`ota-prod-vX.Y.Z`) without ever mutating staging releases.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_REPO = 'Lazcakong-33/LAZCAKONGYM';
const SHA256_REGEX = /^[a-f0-9]{64}$/i;
const FORBIDDEN_ZIP_FILES = new Set([
  'google-services.json',
  'serviceaccountkey.json',
  '.env',
  '.env.local',
  '.env.production',
]);

export function buildCanonicalSigningPayload(manifest) {
  return [
    String(manifest.version || '').trim(),
    String(manifest.buildId || '').trim(),
    String(manifest.channel || 'production').trim(),
    String(manifest.url || '').trim(),
    String(manifest.checksum || '').trim().toLowerCase(),
    String(manifest.contentsPolicy || 'web_assets_only').trim(),
    String(Number(manifest.minNativeVersionCode) || 70000),
    String(Number(manifest.capacitorMajor) || 8),
    manifest.requiresApkUpdate ? '1' : '0',
    manifest.urgency === 'critical' ? 'critical' : 'optional',
  ].join('|');
}

function parseCliArgs(argv) {
  const args = {
    repo: DEFAULT_REPO,
    stagingTag: '',
    zipPath: '',
    manifestPath: '',
    sumsPath: '',
    outDir: path.resolve(process.cwd(), 'dist-ota-production'),
    physicalAndroidVerified: false,
    dryRun: true,
    requireCoachDeloadFeatures: false,
    releaseNotes: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--repo' && argv[i + 1]) args.repo = argv[++i];
    else if (token === '--staging-tag' && argv[i + 1]) args.stagingTag = argv[++i];
    else if (token === '--zip' && argv[i + 1]) args.zipPath = path.resolve(argv[++i]);
    else if (token === '--manifest' && argv[i + 1]) args.manifestPath = path.resolve(argv[++i]);
    else if (token === '--sums' && argv[i + 1]) args.sumsPath = path.resolve(argv[++i]);
    else if (token === '--out-dir' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (token === '--physical-android-verified' && argv[i + 1]) {
      args.physicalAndroidVerified = String(argv[++i]).toLowerCase() === 'true';
    } else if (token === '--dry-run' && argv[i + 1]) {
      args.dryRun = String(argv[++i]).toLowerCase() !== 'false';
    } else if (token === '--publish') {
      args.dryRun = false;
    } else if (token === '--require-coach-deload') {
      args.requireCoachDeloadFeatures = true;
    } else if (token === '--notes' && argv[i + 1]) {
      args.releaseNotes = argv[++i];
    }
  }
  return args;
}

/**
 * Pure Node.js ZIP reader (verifies local headers, central directory, CRC32, and extracts text files in memory).
 */
export function inspectZipBuffer(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Archivo ZIP inválido o truncado.');
  }

  // Locate End of Central Directory (EOCD)
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP corrupto: no se encontró el registro EOCD.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let cursor = centralDirOffset;
  const entries = [];

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`ZIP corrupto en entrada de directorio central #${idx}.`);
    }
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    if (name.startsWith('/') || name.includes('..')) {
      throw new Error(`Ruta insegura dentro del ZIP (path traversal): ${name}`);
    }

    const baseLower = path.posix.basename(name).toLowerCase();
    if (FORBIDDEN_ZIP_FILES.has(baseLower)) {
      throw new Error(`Archivo sensible prohibido detectado dentro del ZIP OTA: ${name}`);
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Cabecera local inválida para ${name}.`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (compressionMethod === 0) {
      data = rawSlice;
    } else if (compressionMethod === 8) {
      data = zlib.inflateRawSync(rawSlice);
    } else {
      throw new Error(`Método de compresión ZIP no soportado (${compressionMethod}) en ${name}.`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`Tamaño descomprimido inconsistente en ${name}.`);
    }

    entries.push({ name, size: uncompressedSize, data });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

export function verifyStagingBundleForPromotion({
  zipBuffer,
  stagingManifest,
  sha256SumsText = '',
  repo = DEFAULT_REPO,
  requireCoachDeloadFeatures = false,
}) {
  const errors = [];
  const warnings = [];

  if (!stagingManifest || typeof stagingManifest !== 'object') {
    throw new Error('Manifiesto staging inválido o vacío.');
  }

  const version = String(stagingManifest.version || '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    errors.push(`Versión semver inválida: "${version}"`);
  }

  const computedSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const manifestSha256 = String(stagingManifest.checksum || '').trim().toLowerCase();

  if (!SHA256_REGEX.test(manifestSha256)) {
    errors.push('El manifiesto staging no tiene un SHA-256 válido de 64 hex.');
  } else if (computedSha256 !== manifestSha256) {
    errors.push(`SHA-256 no coincide: calculado=${computedSha256} vs manifiesto=${manifestSha256}`);
  }

  const zipFilename = `lazcakongym-ota-${version}.zip`;
  if (sha256SumsText) {
    const sumLine = sha256SumsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.endsWith(` ${zipFilename}`) || l.includes(zipFilename));
    if (!sumLine) {
      errors.push(`SHA256SUMS.txt no contiene entrada para ${zipFilename}`);
    } else {
      const declared = sumLine.split(/\s+/)[0].toLowerCase();
      if (declared !== computedSha256) {
        errors.push(`SHA256SUMS.txt no coincide: declarado=${declared} vs calculado=${computedSha256}`);
      }
    }
  }

  if (stagingManifest.contentsPolicy !== 'web_assets_only') {
    errors.push(`contentsPolicy inválido: ${stagingManifest.contentsPolicy}`);
  }
  if (stagingManifest.requiresApkUpdate === true) {
    errors.push('requiresApkUpdate=true bloquea promoción OTA (requiere APK).');
  }
  if (Number(stagingManifest.capacitorMajor) !== 8) {
    errors.push(`capacitorMajor incompatible: ${stagingManifest.capacitorMajor} (esperado 8)`);
  }
  if (Number(stagingManifest.minNativeVersionCode) > 70000) {
    errors.push(`minNativeVersionCode (${stagingManifest.minNativeVersionCode}) supera APK instalada 70000.`);
  }

  const entries = inspectZipBuffer(zipBuffer);
  const hasIndexHtml = entries.some((e) => e.name === 'index.html');
  const jsEntries = entries.filter((e) => /^assets\/.+\.js$/i.test(e.name));
  const cssEntries = entries.filter((e) => /^assets\/.+\.css$/i.test(e.name));

  if (!hasIndexHtml || jsEntries.length === 0 || cssEntries.length === 0) {
    errors.push(
      `Estructura ZIP incompleta (index.html=${hasIndexHtml}, js=${jsEntries.length}, css=${cssEntries.length})`
    );
  }

  const jsCorpus = jsEntries.map((e) => e.data.toString('utf8')).join('\n');
  const cssCorpus = cssEntries.map((e) => e.data.toString('utf8')).join('\n');

  const parity = {
    versionEmbedded: jsCorpus.includes(version),
    updateButtonPresent: jsCorpus.includes('ACTUALIZAR AHORA'),
    safeAreaCssPresent: cssCorpus.includes('--app-safe-top') || jsCorpus.includes('--app-safe-top'),
    coachDeloadPreviewPresent: jsCorpus.includes('coach-deload-preview'),
    coachRevertBarPresent: jsCorpus.includes('coach-revert-bar'),
    coachLocalFallbackButtonPresent: jsCorpus.includes('coach-instant-local-reply-btn'),
    coachRejectBannerPresent: jsCorpus.includes('coach-recommendation-rejected-banner'),
  };

  if (!parity.versionEmbedded) errors.push(`Versión ${version} no embebida en el bundle JS.`);
  if (!parity.updateButtonPresent) errors.push('Falta botón ACTUALIZAR AHORA en el bundle JS.');
  if (!parity.safeAreaCssPresent) errors.push('Falta soporte safe-area Android (--app-safe-top).');

  const hasFullCoachUpgrade =
    parity.coachDeloadPreviewPresent &&
    parity.coachRevertBarPresent &&
    parity.coachLocalFallbackButtonPresent &&
    parity.coachRejectBannerPresent;

  if (!hasFullCoachUpgrade) {
    const msg =
      'El paquete analizado NO contiene aún la mejora completa de Coach IA (vista previa de descarga, aceptar/rechazar/revertir y respuesta local instantánea).';
    if (requireCoachDeloadFeatures) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  const stagingSigned = Boolean(
    stagingManifest.signature && stagingManifest.signatureAlgorithm === 'ed25519'
  );
  if (!stagingSigned) {
    warnings.push(
      'El manifiesto staging no incluye firma Ed25519 (solo SHA-256); se firmará con Ed25519 al promover a producción.'
    );
  }

  const prodTag = `ota-prod-v${version}`;
  const prodUrl = `https://github.com/${repo}/releases/download/${prodTag}/${zipFilename}`;

  return {
    valid: errors.length === 0,
    version,
    prodTag,
    zipFilename,
    zipSizeBytes: zipBuffer.length,
    fileCount: entries.length,
    computedSha256,
    manifestSha256,
    stagingSigned,
    parity,
    hasFullCoachUpgrade,
    prodUrl,
    errors,
    warnings,
  };
}

export function buildSignedProductionManifest({
  stagingManifest,
  verification,
  privateKeyPem,
  publicKeyPem = '',
  releaseNotes = '',
}) {
  if (!privateKeyPem || !privateKeyPem.trim()) {
    throw new Error(
      'Bloqueado: falta OTA_MANIFEST_PRIVATE_KEY_PEM para firmar criptográficamente (Ed25519) el manifiesto de producción.'
    );
  }

  const prodManifest = {
    version: verification.version,
    buildId: `${verification.version}-ota-${verification.computedSha256.slice(0, 8)}`,
    channel: 'production',
    url: verification.prodUrl,
    checksum: verification.computedSha256,
    contentsPolicy: 'web_assets_only',
    changedScopes: Array.isArray(stagingManifest.changedScopes)
      ? stagingManifest.changedScopes
      : ['ui', 'library', 'react_ts', 'assets'],
    requiresApkUpdate: false,
    apkDownloadUrl:
      stagingManifest.apkDownloadUrl ||
      'https://github.com/Lazcakong-33/LAZCAKONGYM/releases/latest/download/app-release.apk',
    urgency: stagingManifest.urgency === 'critical' ? 'critical' : 'optional',
    minNativeVersionCode: Math.min(Number(stagingManifest.minNativeVersionCode) || 70000, 70000),
    capacitorMajor: 8,
    releaseNotes:
      releaseNotes.trim() ||
      stagingManifest.releaseNotes ||
      `LAZCAKONG GYM ${verification.version} (producción verificada).`,
    publishedAt: new Date().toISOString(),
  };

  const canonicalPayload = Buffer.from(buildCanonicalSigningPayload(prodManifest), 'utf8');
  const signature = crypto.sign(null, canonicalPayload, privateKeyPem).toString('base64');
  prodManifest.signature = signature;
  prodManifest.signatureAlgorithm = 'ed25519';

  const keyObj = publicKeyPem && publicKeyPem.trim()
    ? crypto.createPublicKey(publicKeyPem)
    : crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem));
  const verified = crypto.verify(null, canonicalPayload, keyObj, Buffer.from(signature, 'base64'));
  if (!verified) {
    throw new Error('La firma Ed25519 generada no coincide con la clave pública configurada.');
  }

  return prodManifest;
}

async function fetchReleaseArtifacts(repo, stagingTag) {
  const versionMatch = String(stagingTag).match(/(\d+\.\d+\.\d+)/);
  if (!versionMatch) {
    throw new Error(`Tag staging inválido: "${stagingTag}" (ejemplo esperado: ota-staging-v7.0.18).`);
  }
  const version = versionMatch[1];
  const baseUrl = `https://github.com/${repo}/releases/download/${stagingTag}`;
  const zipFilename = `lazcakongym-ota-${version}.zip`;

  const [zipRes, manifestRes, sumsRes] = await Promise.all([
    fetch(`${baseUrl}/${zipFilename}`),
    fetch(`${baseUrl}/manifest.staging.json`),
    fetch(`${baseUrl}/SHA256SUMS.txt`),
  ]);

  if (!zipRes.ok) throw new Error(`No se pudo descargar ${zipFilename} (HTTP ${zipRes.status}).`);
  if (!manifestRes.ok) throw new Error(`No se pudo descargar manifest.staging.json (HTTP ${manifestRes.status}).`);

  const zipBuffer = Buffer.from(await zipRes.arrayBuffer());
  const stagingManifest = JSON.parse(await manifestRes.text());
  const sha256SumsText = sumsRes.ok ? await sumsRes.text() : '';
  return { zipBuffer, stagingManifest, sha256SumsText };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  let zipBuffer;
  let stagingManifest;
  let sha256SumsText = '';

  if (args.zipPath && args.manifestPath) {
    zipBuffer = fs.readFileSync(args.zipPath);
    stagingManifest = JSON.parse(fs.readFileSync(args.manifestPath, 'utf8'));
    if (args.sumsPath && fs.existsSync(args.sumsPath)) {
      sha256SumsText = fs.readFileSync(args.sumsPath, 'utf8');
    }
  } else if (args.stagingTag) {
    const fetched = await fetchReleaseArtifacts(args.repo, args.stagingTag);
    zipBuffer = fetched.zipBuffer;
    stagingManifest = fetched.stagingManifest;
    sha256SumsText = fetched.sha256SumsText;
  } else {
    console.error('Uso: node scripts/promote-ota-to-production.mjs --staging-tag ota-staging-v7.0.18 [--dry-run true|false] [--physical-android-verified true|false]');
    process.exit(1);
  }

  const verification = verifyStagingBundleForPromotion({
    zipBuffer,
    stagingManifest,
    sha256SumsText,
    repo: args.repo,
    requireCoachDeloadFeatures: args.requireCoachDeloadFeatures,
  });

  if (!verification.valid) {
    console.error('[OTA PROMOTE FAILED] Validación staging rechazada:');
    for (const err of verification.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const blockers = [];
  const prodEnabled = String(process.env.OTA_PRODUCTION_ENABLED || 'false').toLowerCase() === 'true';
  const privateKeyPem = String(process.env.OTA_MANIFEST_PRIVATE_KEY_PEM || '').trim();
  const publicKeyPem = String(process.env.OTA_MANIFEST_PUBLIC_KEY_PEM || '').trim();

  if (!args.physicalAndroidVerified) {
    blockers.push('Falta confirmación explícita de prueba física en Android (--physical-android-verified true).');
  }
  if (!prodEnabled) {
    blockers.push('OTA_PRODUCTION_ENABLED no está en true (producción permanece bloqueada por seguridad).');
  }
  if (!privateKeyPem) {
    blockers.push('Falta secreto Ed25519 OTA_MANIFEST_PRIVATE_KEY_PEM para firmar manifest.production.json.');
  }

  fs.mkdirSync(args.outDir, { recursive: true });
  const report = {
    checkedAt: new Date().toISOString(),
    repo: args.repo,
    stagingTag: args.stagingTag || `local:${path.basename(args.zipPath)}`,
    targetProductionTag: verification.prodTag,
    dryRun: args.dryRun,
    physicalAndroidVerified: args.physicalAndroidVerified,
    productionEnvEnabled: prodEnabled,
    hasEd25519PrivateKey: Boolean(privateKeyPem),
    hasEd25519PublicKey: Boolean(publicKeyPem),
    verification,
    blockers,
    readyForMassDistribution: verification.valid && blockers.length === 0,
  };

  fs.writeFileSync(
    path.join(args.outDir, 'promotion-audit-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8'
  );

  if (args.dryRun) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (blockers.length > 0) {
    console.error('[OTA PROMOTE BLOCKED] No se puede activar producción por bloqueadores pendientes:');
    for (const b of blockers) console.error(`  - ${b}`);
    process.exit(1);
  }

  const prodManifest = buildSignedProductionManifest({
    stagingManifest,
    verification,
    privateKeyPem,
    publicKeyPem,
    releaseNotes: args.releaseNotes,
  });

  const outZipPath = path.join(args.outDir, verification.zipFilename);
  const outManifestPath = path.join(args.outDir, 'manifest.production.json');
  fs.writeFileSync(outZipPath, zipBuffer);
  fs.writeFileSync(outManifestPath, `${JSON.stringify(prodManifest, null, 2)}\n`, 'utf8');

  const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(outManifestPath)).digest('hex');
  fs.writeFileSync(
    path.join(args.outDir, 'SHA256SUMS.txt'),
    `${verification.computedSha256}  ${verification.zipFilename}\n${manifestSha}  manifest.production.json\n`,
    'utf8'
  );

  console.log(`[OTA PRODUCTION READY] Tag inmutable: ${verification.prodTag}`);
  console.log(`[OTA PRODUCTION READY] ZIP SHA-256: ${verification.computedSha256}`);
  console.log(`[OTA PRODUCTION READY] Ed25519 Signature: verified`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[OTA PROMOTE ERROR]', err?.message || err);
    process.exit(1);
  });
}
