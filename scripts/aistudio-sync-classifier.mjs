#!/usr/bin/env node
/**
 * LAZCAKONG GYM — AI Studio -> GitHub Diff Classifier & Immutable Version Allocator
 *
 * Zero external dependencies. Separates pending AI Studio changes cleanly into:
 *   1. web_ota                  -> 100% compatible with Capacitor OTA on APK 7.0.0 (versionCode 70000)
 *   2. android_native           -> Native Java/XML/Gradle/iOS/capacitor.config changes (requires signed APK)
 *   3. android_generated_assets -> Generated `cap sync` assets (auto-excluded; NEVER blocks web OTA)
 *   4. server                   -> Express/Cloud Run backend (`server.ts`, `src/server/**`)
 *   5. firebase                 -> Firestore rules, blueprint, firebase*.json (validated via emulator)
 *   6. dependencies             -> `package.json`, `package-lock.json`, `bun.lock`
 *   7. security_ci              -> `.github/workflows/**`, `scripts/**`, `.env.example`, `.gitignore`, bridge state
 *
 * Guarantees that native Android or Firebase/dependency changes NEVER block independent,
 * web-compatible OTA improvements from shipping automatically to staging.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SYNC_CATEGORIES = [
  'web_ota',
  'android_native',
  'android_generated_assets',
  'server',
  'firebase',
  'dependencies',
  'security_ci',
];

const SENSITIVE_BLOCKED_PATTERNS = [
  /(^|\/)\.env(\..+)?$/i,
  /\.keystore$/i,
  /\.jks$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)google-services\.json$/i,
  /service-?account.*\.json$/i,
  /(^|\/)serviceAccountKey\.json$/i,
  /(^|\/)credentials[^/]*\.json$/i,
  /(^|\/)public\/assets\/aistudio(\/|$)/i,
  /(^|\/)assets\/aistudio(\/|$)/i,
  /(^|\/)(?:screenshot|screen_shot|captura)[_-][^/]+\.(?:png|jpe?g|webp|gif|bmp)$/i,
  /(^|\/)(?:lazcakong_correccion_[^/]+|[^/]+_base64_[a-f0-9]+)\.txt$/i,
  /\.zip$/i,
  /(^|\/)dist\//i,
  /(^|\/)dist-ota\//i,
  /(^|\/)artifacts-apk\//i,
  /(^|\/)node_modules\//i,
];

const ALLOWED_ENV_TEMPLATE = /(^|\/)\.env\.example$/i;

export function normalizeRepoPath(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

export function isSensitiveOrExcludedSyncPath(rawPath) {
  const norm = normalizeRepoPath(rawPath);
  if (!norm) return true;
  if (ALLOWED_ENV_TEMPLATE.test(norm)) return false;
  return SENSITIVE_BLOCKED_PATTERNS.some((rx) => rx.test(norm));
}

export function classifySyncFile(rawPath) {
  const norm = normalizeRepoPath(rawPath);
  if (
    /^android\/app\/src\/main\/assets\//i.test(norm) ||
    /^android\/capacitor-cordova-android-plugins\//i.test(norm) ||
    /^ios\/App\/App\/public\//i.test(norm) ||
    /^ios\/capacitor-cordova-ios-plugins\//i.test(norm)
  ) {
    return 'android_generated_assets';
  }
  if (/^(android\/|ios\/|capacitor\.config\.(ts|js|json)$)/i.test(norm)) {
    return 'android_native';
  }
  if (/^(server\.ts|src\/server\/)/i.test(norm)) {
    return 'server';
  }
  if (
    /^(firestore\.rules|contingency_firestore\.rules|firestore\.rules\.test\.ts|firebase-blueprint\.json|firebase\.json|firebase\.contingency\.json|firebase-applet-config\.json)$/i.test(
      norm
    )
  ) {
    return 'firebase';
  }
  if (/^(package\.json|package-lock\.json|bun\.lock)$/i.test(norm)) {
    return 'dependencies';
  }
  if (/^(\.github\/|scripts\/|\.env\.example$|\.gitignore$|\.dockerignore$|eslint\.config\.|docs\/aistudio-bridge-state\.json$)/i.test(norm)) {
    return 'security_ci';
  }
  return 'web_ota';
}

const RELATIVE_IMPORT_REGEX =
  /(?:from\s+['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]\s*\)|import\s+['"](\.[^'"]+)['"])/g;

const CANDIDATE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.json',
  '.css',
  '/index.ts',
  '/index.tsx',
  '/index.js',
];

/**
 * Resolves transitive relative imports for all `web_ota` files inside `sourceRoot`
 * so that no imported module (such as `src/utils/coachLocalFallback.ts`,
 * `src/data/neckExerciseAdditions.ts`, `src/utils/neckMovementSpec.ts`, or
 * `src/utils/stagingReleaseDiscovery.ts`) is ever left behind when syncing to the public repo.
 */
export function resolveTransitiveWebOtaDependencies(webOtaPaths = [], sourceRoot = process.cwd()) {
  const rootDir = path.resolve(sourceRoot || process.cwd());
  const resolvedSet = new Set((webOtaPaths || []).map((p) => normalizeRepoPath(p)).filter(Boolean));
  const queue = [...resolvedSet];

  while (queue.length > 0) {
    const currentRel = queue.shift();
    if (!currentRel || !/\.(?:ts|tsx|js|jsx|mjs)$/i.test(currentRel)) continue;

    const fullFile = path.join(rootDir, currentRel);
    if (!fs.existsSync(fullFile) || !fs.statSync(fullFile).isFile()) continue;

    let content = '';
    try {
      content = fs.readFileSync(fullFile, 'utf8');
    } catch {
      continue;
    }

    const baseDir = path.posix.dirname(currentRel);
    RELATIVE_IMPORT_REGEX.lastIndex = 0;
    let match;
    while ((match = RELATIVE_IMPORT_REGEX.exec(content)) !== null) {
      const rawImport = (match[1] || match[2] || match[3] || '').trim();
      if (!rawImport.startsWith('.')) continue;

      const joinedPosix = normalizeRepoPath(path.posix.join(baseDir, rawImport));
      const withoutExt = joinedPosix.replace(/\.(?:ts|tsx|js|jsx|mjs)$/i, '');

      for (const ext of CANDIDATE_EXTENSIONS) {
        const candidateRel = ext
          ? `${ext.startsWith('/') ? joinedPosix : withoutExt}${ext}`
          : joinedPosix;
        const normCandidate = normalizeRepoPath(candidateRel);
        if (!normCandidate || resolvedSet.has(normCandidate)) continue;
        if (isSensitiveOrExcludedSyncPath(normCandidate)) continue;
        if (classifySyncFile(normCandidate) !== 'web_ota') continue;

        const candidateAbs = path.join(rootDir, normCandidate);
        if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
          resolvedSet.add(normCandidate);
          queue.push(normCandidate);
          break;
        }
      }
    }
  }

  return Array.from(resolvedSet).sort();
}

export function classifyChangedFileList(filePaths, options = {}) {
  const buckets = {
    web_ota: [],
    android_native: [],
    android_generated_assets: [],
    server: [],
    firebase: [],
    dependencies: [],
    security_ci: [],
    excluded_sensitive: [],
  };

  const seen = new Set();
  for (const raw of filePaths || []) {
    const norm = normalizeRepoPath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    if (isSensitiveOrExcludedSyncPath(norm)) {
      buckets.excluded_sensitive.push(norm);
      continue;
    }
    const cat = classifySyncFile(norm);
    buckets[cat].push(norm);
  }

  const directWebOtaSet = new Set(buckets.web_ota);
  let transitiveDependenciesAdded = [];
  const shouldResolveTransitive =
    Boolean(options?.sourceRoot) || options?.resolveDependencies === true;

  if (buckets.web_ota.length > 0 && shouldResolveTransitive) {
    const expanded = resolveTransitiveWebOtaDependencies(
      buckets.web_ota,
      options?.sourceRoot || process.cwd()
    );
    transitiveDependenciesAdded = expanded.filter((p) => !directWebOtaSet.has(p));
    buckets.web_ota = expanded;
  }

  for (const key of Object.keys(buckets)) {
    buckets[key].sort();
  }

  const canShipWebOta = buckets.web_ota.length > 0;
  const hasPendingNative = buckets.android_native.length > 0;
  const hasPendingNonOta =
    hasPendingNative ||
    buckets.server.length > 0 ||
    buckets.firebase.length > 0 ||
    buckets.dependencies.length > 0;

  return {
    canShipWebOta,
    nativeBlocksWebOta: false, // Architectural guarantee: native changes stay separated and NEVER block independent web OTA
    hasPendingNative,
    hasPendingNonOta,
    transitiveDependenciesAdded,
    counts: {
      web_ota: buckets.web_ota.length,
      android_native: buckets.android_native.length,
      android_generated_assets: buckets.android_generated_assets.length,
      server: buckets.server.length,
      firebase: buckets.firebase.length,
      dependencies: buckets.dependencies.length,
      security_ci: buckets.security_ci.length,
      excluded_sensitive: buckets.excluded_sensitive.length,
    },
    buckets,
  };
}

/**
 * Computes the next strictly greater immutable SemVer (`7.0.X`) above all known tags/releases
 * and an optional minimum floor patch (e.g. 13 -> allocates 7.0.14).
 */
export function computeNextImmutableOtaVersion(existingTagsOrVersions = [], floorPatch = 13) {
  let maxPatch = Math.max(0, Number(floorPatch) || 0);
  const rx = /(?:^|v)7\.0\.(\d+)$/;
  for (const item of existingTagsOrVersions || []) {
    const clean = String(item || '').trim();
    const match = clean.match(rx);
    if (match) {
      const p = parseInt(match[1], 10);
      if (Number.isFinite(p) && p > maxPatch) {
        maxPatch = p;
      }
    }
  }
  let nextPatch = maxPatch + 1;
  while (nextPatch === 20 || nextPatch === 21) {
    nextPatch += 1;
  }
  return {
    version: `7.0.${nextPatch}`,
    stagingTag: `ota-staging-v7.0.${nextPatch}`,
    productionTag: `ota-v7.0.${nextPatch}`,
    patch: nextPatch,
  };
}

function parseCliArgs(argv) {
  const opts = {
    files: [],
    filesFrom: '',
    sourceRoot: process.cwd(),
    json: false,
    webPathsOut: '',
    nextVersionFromTags: '',
    floorPatch: 13,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') opts.json = true;
    else if (token === '--files' && argv[i + 1]) {
      opts.files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (token === '--files-from' && argv[i + 1]) {
      opts.filesFrom = argv[++i];
    } else if (token === '--source-root' && argv[i + 1]) {
      opts.sourceRoot = argv[++i];
    } else if (token === '--web-paths-out' && argv[i + 1]) {
      opts.webPathsOut = argv[++i];
    } else if (token === '--next-version-from-tags' && argv[i + 1]) {
      opts.nextVersionFromTags = argv[++i];
    } else if (token === '--floor-patch' && argv[i + 1]) {
      opts.floorPatch = parseInt(argv[++i], 10) || 13;
    }
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.nextVersionFromTags) {
    const tags = opts.nextVersionFromTags
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const next = computeNextImmutableOtaVersion(tags, opts.floorPatch);
    if (opts.json) {
      console.log(JSON.stringify(next, null, 2));
    } else {
      console.log(next.version);
    }
    return;
  }

  const allFiles = [...opts.files];
  if (opts.filesFrom && fs.existsSync(opts.filesFrom)) {
    const lines = fs
      .readFileSync(opts.filesFrom, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    allFiles.push(...lines);
  }

  const report = classifyChangedFileList(allFiles, {
    sourceRoot: opts.sourceRoot,
    resolveDependencies: Boolean(opts.sourceRoot || opts.webPathsOut),
  });
  if (opts.webPathsOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.webPathsOut)), { recursive: true });
    fs.writeFileSync(opts.webPathsOut, `${report.buckets.web_ota.join('\n')}\n`, 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `[SYNC CLASSIFIER] web_ota=${report.counts.web_ota} | android_native=${report.counts.android_native} | generated=${report.counts.android_generated_assets} | server=${report.counts.server} | firebase=${report.counts.firebase} | deps=${report.counts.dependencies} | security_ci=${report.counts.security_ci} | excluded=${report.counts.excluded_sensitive}`
  );
  console.log(
    `[SYNC CLASSIFIER] Web OTA elegible: ${report.canShipWebOta ? 'SÍ' : 'NO'} (nativos separados sin bloquear OTA)`
  );
}

const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  runCli();
}
