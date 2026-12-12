#!/usr/bin/env node
/**
 * LAZCAKONG GYM — OTA Preflight Security, Identity & Compatibility Scanner
 *
 * Zero external dependencies. Runs locally and in GitHub Actions before any
 * private-to-public synchronization or OTA staging packaging:
 * 1. Scans repository/changed files for accidentally exposed secrets, private keys,
 *    keystores, or credentials before transfer.
 * 2. Verifies Android package identity (`com.lazcakong.gym`), native `versionCode`,
 *    Capacitor 8 plugin parity with installed APK 7.0.0, and zero cross-project drift.
 * 3. Classifies files into: web_ota, android_native, server_firebase, dependencies_security.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-ota',
  'artifacts-apk',
  '.git',
  'build',
  '.gradle',
  '.idea',
  '.ota-keys',
]);

const FORBIDDEN_FILENAMES = [
  /\.keystore$/i,
  /\.jks$/i,
  /\.p12$/i,
  /^google-services\.json$/i,
  /^\.env(\..+)?$/i,
  /service-?account.*\.json$/i,
  /\.pem$/i,
];

const ALLOWED_ENV_FILES = new Set(['.env.example']);

const SECRET_PATTERNS = [
  { name: 'Private Key PEM', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: 'GitHub Classic PAT', regex: /\bghp_[A-Za-z0-9]{30,}\b/ },
  { name: 'GitHub Fine-Grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: 'OpenAI / Secret sk- Key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Slack Bot Token', regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Firebase Admin Private Key JSON', regex: /"private_key"\s*:\s*"-----BEGIN PRIVATE KEY-----/ },
];

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.yml', '.yaml',
  '.md', '.html', '.css', '.java', '.kt', '.xml', '.gradle', '.sh', '.rules',
]);

const EXPECTED_APK_700_PLUGINS = [
  '@capgo/capacitor-updater',
  '@capacitor/app',
  '@capacitor/haptics',
  '@capacitor/local-notifications',
  '@capacitor/network',
  '@capacitor/splash-screen',
  '@capacitor/status-bar',
  '@capgo/capacitor-social-login',
];

function classifyFile(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  if (
    /^(android\/app\/src\/main\/assets\/|android\/capacitor-cordova-android-plugins\/|ios\/App\/App\/public\/|ios\/capacitor-cordova-ios-plugins\/)/i.test(
      norm
    )
  ) {
    return 'android_generated_assets';
  }
  if (/^(android\/|ios\/|capacitor\.config\.)/i.test(norm)) {
    return 'android_native';
  }
  if (/^(server\.ts|src\/server\/)/i.test(norm)) {
    return 'server';
  }
  if (/^(firestore\.rules|contingency_firestore\.rules|firebase-blueprint\.json|firebase\.json|firebase\.contingency\.json|firebase-applet-config\.json)/i.test(norm)) {
    return 'firebase';
  }
  if (/^(package\.json|package-lock\.json|bun\.lock)$/i.test(norm)) {
    return 'dependencies';
  }
  if (/^(\.github\/|scripts\/|\.env\.example$|\.gitignore$|docs\/aistudio-bridge-state\.json$)/i.test(norm)) {
    return 'security_ci';
  }
  return 'web_ota';
}

function walkFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (rel === 'android/app/build' || rel.startsWith('android/app/build/')) continue;
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push({ full, rel, name: entry.name });
    }
  }
  return out;
}

function parseArgs(argv) {
  const opts = { json: false, requireWebOnly: false, changedFiles: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') opts.json = true;
    else if (token === '--require-web-only') opts.requireWebOnly = true;
    else if (token === '--changed-files' && argv[i + 1]) {
      opts.changedFiles = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return opts;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const violations = [];
  const warnings = [];

  const allFiles = walkFiles(ROOT);
  const filesToScan =
    args.changedFiles.length > 0
      ? args.changedFiles
          .map((rel) => ({ full: path.resolve(ROOT, rel), rel, name: path.basename(rel) }))
          .filter((f) => fs.existsSync(f.full) && fs.statSync(f.full).isFile())
      : allFiles;

  const classification = {
    web_ota: [],
    android_native: [],
    android_generated_assets: [],
    server: [],
    firebase: [],
    dependencies: [],
    security_ci: [],
  };

  for (const file of filesToScan) {
    // 0. Block AI Studio diagnostic directory & diagnostic screenshots from OTA sync
    const isAiStudioDiagnostic =
      /(^|\/)public\/assets\/aistudio(\/|$)/i.test(file.rel) ||
      /(^|\/)assets\/aistudio(\/|$)/i.test(file.rel) ||
      /(^|\/)(?:screenshot|screen_shot|captura)[_-][^/]+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(file.rel) ||
      /(^|\/)(?:lazcakong_correccion_[^/]+|[^/]+_base64_[a-f0-9]+)\.txt$/i.test(file.rel);

    if (isAiStudioDiagnostic) {
      if (args.changedFiles.length === 0) {
        warnings.push(`Adjunto diagnóstico local excluido del build/OTA (no debe distribuirse): ${file.rel}`);
      } else {
        violations.push(`Adjunto diagnóstico prohibido en paquete OTA o sincronización: ${file.rel}`);
      }
      continue;
    }

    classification[classifyFile(file.rel)].push(file.rel);

    // 1. Check forbidden committed files (keystores, .env, google-services.json, PEM)
    if (!ALLOWED_ENV_FILES.has(file.name)) {
      const forbiddenMatch = FORBIDDEN_FILENAMES.find((rx) => rx.test(file.name));
      if (forbiddenMatch) {
        // Note: local .env in AI Studio sandbox is gitignored; flag as warning locally unless explicitly staged/passed
        if (file.name === '.env' && args.changedFiles.length === 0) {
          warnings.push(`Archivo local sensible presente (debe permanecer gitignored, nunca subir a GitHub): ${file.rel}`);
        } else {
          violations.push(`Archivo sensible prohibido para sincronización pública: ${file.rel}`);
        }
        continue;
      }
    }

    // 2. Scan text content for secret patterns
    const ext = path.extname(file.name).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) continue;
    // Skip this scanner script itself from matching its own regex literals
    if (file.rel === 'scripts/ota-preflight-check.mjs') continue;

    let content = '';
    try {
      const stat = fs.statSync(file.full);
      if (stat.size > 2 * 1024 * 1024) continue;
      content = fs.readFileSync(file.full, 'utf8');
    } catch {
      continue;
    }

    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(content)) {
        // Allow synthetic ephemeral keypair tests using crypto.generateKeyPairSync or fixture comments
        if (file.rel.includes('__tests__') && pat.name === 'Private Key PEM') continue;
        violations.push(`Posible secreto detectado (${pat.name}) en ${file.rel}`);
      }
    }

    if (/squash\s*match\s*girls/i.test(content)) {
      violations.push(`Referencia indebida a Squash Match Girls detectada en ${file.rel}`);
    }

    if (
      (file.rel === 'index.html' || file.rel.startsWith('src/')) &&
      !file.rel.includes('__tests__') &&
      /assets\/aistudio\//i.test(content)
    ) {
      violations.push(`Referencia prohibida a assets/aistudio/ en código de runtime: ${file.rel}`);
    }
  }

  // 3. Verify Android app identity & installed APK 7.0.0 plugin parity
  const gradlePath = path.resolve(ROOT, 'android/app/build.gradle');
  if (fs.existsSync(gradlePath)) {
    const gradle = fs.readFileSync(gradlePath, 'utf8');
    if (!gradle.includes('applicationId "com.lazcakong.gym"')) {
      violations.push('android/app/build.gradle perdió applicationId "com.lazcakong.gym"');
    }
    if (!gradle.includes(': 70000')) {
      warnings.push('android/app/build.gradle cambió el versionCode base 70000 (requeriría nueva APK si sube minNativeVersionCode)');
    }
  }

  const capConfigPath = path.resolve(ROOT, 'capacitor.config.ts');
  if (fs.existsSync(capConfigPath)) {
    const capCfg = fs.readFileSync(capConfigPath, 'utf8');
    if (!capCfg.includes("appId: 'com.lazcakong.gym'")) {
      violations.push("capacitor.config.ts perdió appId: 'com.lazcakong.gym'");
    }
    if (!capCfg.includes('autoUpdate: false')) {
      violations.push('capacitor.config.ts debe mantener autoUpdate: false para control seguro OTA');
    }
  }

  const pluginsJsonPath = path.resolve(ROOT, 'android/app/src/main/assets/capacitor.plugins.json');
  let pluginsParity = false;
  if (fs.existsSync(pluginsJsonPath)) {
    try {
      const plugins = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      const pkgs = Array.isArray(plugins) ? plugins.map((p) => p.pkg) : [];
      const missing = EXPECTED_APK_700_PLUGINS.filter((p) => !pkgs.includes(p));
      const extra = pkgs.filter((p) => !EXPECTED_APK_700_PLUGINS.includes(p));
      if (missing.length > 0) {
        violations.push(`Faltan plugins esperados de APK 7.0.0: ${missing.join(', ')}`);
      }
      if (extra.length > 0) {
        warnings.push(`Plugins adicionales detectados respecto a APK 7.0.0: ${extra.join(', ')}`);
      }
      pluginsParity = missing.length === 0 && extra.length === 0;
    } catch {
      violations.push('android/app/src/main/assets/capacitor.plugins.json inválido');
    }
  }

  if (args.requireWebOnly && classification.android_native.length > 0) {
    violations.push(
      `Modo --require-web-only rechazó cambios nativos: ${classification.android_native.join(', ')}`
    );
  }

  const report = {
    ok: violations.length === 0,
    scannedFiles: filesToScan.length,
    pluginsParityWithApk700: pluginsParity,
    counts: {
      web_ota: classification.web_ota.length,
      android_native: classification.android_native.length,
      android_generated_assets: classification.android_generated_assets.length,
      server: classification.server.length,
      firebase: classification.firebase.length,
      dependencies: classification.dependencies.length,
      security_ci: classification.security_ci.length,
      server_firebase: classification.server.length + classification.firebase.length,
      dependencies_security: classification.dependencies.length + classification.security_ci.length,
    },
    warnings,
    violations,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[OTA PREFLIGHT] Archivos escaneados: ${report.scannedFiles}`);
    console.log(
      `[OTA PREFLIGHT] Clasificación -> web_ota=${report.counts.web_ota}, android_native=${report.counts.android_native}, generated=${report.counts.android_generated_assets}, server=${report.counts.server}, firebase=${report.counts.firebase}, deps=${report.counts.dependencies}, security_ci=${report.counts.security_ci}`
    );
    console.log(`[OTA PREFLIGHT] Paridad de 8 plugins con APK 7.0.0: ${pluginsParity ? 'OK' : 'DIFERENCIAS'}`);
    for (const w of warnings) console.warn(`⚠️  ${w}`);
    for (const v of violations) console.error(`❌ ${v}`);
    if (report.ok) {
      console.log('✅ [OTA PREFLIGHT] Verificación de seguridad, identidad y compatibilidad aprobada.');
    }
  }

  if (!report.ok) {
    process.exit(1);
  }
}

main();
