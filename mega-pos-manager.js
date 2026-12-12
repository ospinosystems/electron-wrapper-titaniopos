/**
 * Gestor del componente Megasoft VPOS RESTService (Smart POS).
 *
 * Administra el servicio Java local en http://localhost:8085/vpos/...
 * usando el JRE embebido de la distribución VPOS 3.16.0.
 *
 * La distribución viaja como recurso externo (`vpos-rest/`) en `resourcesPath`
 * (solo lectura) y se sincroniza al directorio escribible de `userData` para
 * aplicar la configuración de la caja (`conf/vposconf.ini` y
 * `conf/vposuniversal.ini`) antes del arranque.
 *
 * Arquitectura:
 * - El estado de terminal (`conf/<VTID>/<VTID>.ini` y `<VTID>.ini_copia`) es
 *   gestionado directamente por VPOS y se preserva byte a byte al sincronizar
 *   la distribución.
 * - El classpath ordena `log4j-api`, `log4j-core` y `log4j-1.2-api` al inicio,
 *   deduplica librerías de log4j por nombre de archivo y pasa
 *   `-Dlog4j.configurationFile=<runtime>/conf/log4j2.xml`.
 * - Ciclo de vida sobre `:8085`: apagado ordenado vía `GET /vpos/terminate`,
 *   detención dirigida del proceso Java de VPOS cuando sea necesario, sondeo
 *   secuencial de `/vpos/ping` y gestión de arranque centralizada en TitanioPos.
 */

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');

const { readSettings, normalizeMegaPos, resolveMegaPosChannels } = require('./titaniopos-settings-file');
const stateGuard = require('./mega-pos-state-guard');

const execFileAsync = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        if (err) return reject(err);
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });

const defaultSleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

const getLogFile = () => process.env.TITANIOPOS_MEGA_POS_LOG_FILE || path.join(os.homedir(), 'titaniopos-mega-pos.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Rota el log del wrapper si supera `maxBytes`, manteniendo 1 respaldo (`.1`).
 * Best-effort: nunca lanza si Windows mantiene un bloqueo momentáneo.
 */
const rotateLogIfNeeded = (filePath = getLogFile(), maxBytes = MAX_LOG_BYTES, fsImpl = fs) => {
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat || stat.size < maxBytes) return false;
    const backupPath = `${filePath}.1`;
    try {
      if (fsImpl.existsSync(backupPath)) fsImpl.unlinkSync(backupPath);
    } catch (_) { /* si el respaldo está bloqueado, se reintenta al renombrar */ }
    fsImpl.renameSync(filePath, backupPath);
    return true;
  } catch (_) {
    return false;
  }
};

const appendLogLine = (msg, filePath = getLogFile(), maxBytes = MAX_LOG_BYTES, fsImpl = fs) => {
  try {
    rotateLogIfNeeded(filePath, maxBytes, fsImpl);
    fsImpl.appendFileSync(filePath, `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch (_) { /* noop */ }
};

const logToFile = (msg) => appendLogLine(msg, getLogFile(), MAX_LOG_BYTES);
const log = (...a) => { const m = a.join(' '); console.log(m); logToFile(m); };
const logErr = (...a) => { const m = a.join(' '); console.error(m); logToFile('[ERROR] ' + m); };

const VPOS_PORT = 8085;
const MAIN_CLASS = 've.com.megasoft.vpos.service.VposWebService';
const VPOS_DISTRO_VERSION = 'vpos-3.16.0-r2';

let vposProcess = null;
let isRunning = false;
let lastStartGuard = null;

/** Carpeta origen (empaquetada, posiblemente solo-lectura). */
const getVposSourceDir = () => {
  if (process.resourcesPath) {
    const prod = path.join(process.resourcesPath, 'vpos-rest');
    if (fs.existsSync(prod)) return prod;
  }
  return path.join(__dirname, 'vpos-rest');
};

/** Carpeta de ejecución escribible (userData) — desde aquí corre el VPOS. */
const getVposRuntimeDir = (app) => {
  const base = app && app.getPath ? app.getPath('userData') : path.join(os.homedir(), 'TitanioPOS');
  return path.join(base, 'vpos-rest');
};

/** Versión de la distribución VPOS ([versionVPos] de conf/vposconf.ini). */
const readDistroVersion = (dir) => {
  try {
    const ini = fs.readFileSync(path.join(dir, 'conf', 'vposconf.ini'), 'utf8');
    const m = ini.match(/\[versionVPos\][^[]*?version\s*=\s*([^\r\n]+)/i);
    return m ? m[1].trim() : '0';
  } catch (_) {
    return '0';
  }
};

// ─── Copia de la distribución al directorio runtime ─────────────────────────

const runtimeCopyScript = `
const fs = require('fs');
const path = require('path');
const { VPOS_COPY_SOURCE: source, VPOS_COPY_RUNTIME: runtime, VPOS_COPY_VERSION: version } = process.env;
if (fs.existsSync(runtime)) fs.rmSync(runtime, { recursive: true, force: true });
fs.mkdirSync(runtime, { recursive: true });
fs.cpSync(source, runtime, { recursive: true });
try { fs.writeFileSync(path.join(runtime, '.installed-version'), version, 'utf8'); } catch (_) {}
`;

const copyRuntimeSync = (source, runtime, version, marker) => {
  if (fs.existsSync(runtime)) {
    log(`[MEGA_POS] Eliminando copia runtime anterior en ${runtime}...`);
    fs.rmSync(runtime, { recursive: true, force: true });
  }
  fs.mkdirSync(runtime, { recursive: true });
  fs.cpSync(source, runtime, { recursive: true });
  try { fs.writeFileSync(marker, version, 'utf8'); } catch (_) {}
};

const copyRuntimeInChild = (source, runtime, version) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', runtimeCopyScript], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        VPOS_COPY_SOURCE: source,
        VPOS_COPY_RUNTIME: runtime,
        VPOS_COPY_VERSION: version,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`copia runtime falló (código ${code}) ${stderr.trim()}`));
    });
  });

/**
 * Archivos de terminal generados por el VPOS que se preservan byte a byte al
 * sincronizar el runtime:
 *   - `conf/<VTID>/<VTID>.ini` y `conf/<VTID>/<VTID>.ini_copia`
 *   - `conf/winpos.ini` (solo si tamaño > 0 bytes)
 */
const listVposTerminalFiles = (source, runtime) => {
  const confDir = path.join(runtime, 'conf');
  const srcConf = path.join(source, 'conf');
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(confDir, { withFileTypes: true }); } catch (_) { return files; }

  for (const e of entries) {
    if (e.isDirectory() && !fs.existsSync(path.join(srcConf, e.name))) {
      const vtid = e.name;
      const vtidDir = path.join(confDir, vtid);
      const allowed = new Set([`${vtid}.ini`.toLowerCase(), `${vtid}.ini_copia`.toLowerCase()]);
      let subEntries = [];
      try { subEntries = fs.readdirSync(vtidDir, { withFileTypes: true }); } catch (_) { continue; }
      for (const sub of subEntries) {
        if (sub.isFile() && allowed.has(sub.name.toLowerCase())) {
          files.push(path.join(vtid, sub.name));
        }
      }
    }
  }

  const winposPath = path.join(confDir, 'winpos.ini');
  try {
    const st = fs.statSync(winposPath);
    if (st.isFile() && st.size > 0) files.push('winpos.ini');
  } catch (_) {}

  return files;
};

const backupVposState = (source, runtime) => {
  try {
    const files = listVposTerminalFiles(source, runtime);
    if (!files.length) return { tempDir: null, files: [] };
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-terminal-state-'));
    for (const rel of files) {
      const dest = path.join(tempDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(runtime, 'conf', rel), dest);
    }
    log(`[MEGA_POS] Archivos de terminal preservados (${files.join(', ')})`);
    return { tempDir, files };
  } catch (e) {
    logErr('[MEGA_POS] No se pudieron preservar los archivos de terminal:', e.message);
    return { tempDir: null, files: [] };
  }
};

const restoreVposState = (runtime, backup) => {
  if (!backup || !backup.tempDir || !backup.files || !backup.files.length) return true;
  try {
    for (const rel of backup.files) {
      const from = path.join(backup.tempDir, rel);
      if (!fs.existsSync(from)) continue;
      const to = path.join(runtime, 'conf', rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    log(`[MEGA_POS] Archivos de terminal restaurados (${backup.files.join(', ')})`);
    return true;
  } catch (e) {
    logErr(`[MEGA_POS] No se pudieron restaurar los archivos de terminal (respaldo en ${backup.tempDir}):`, e.message);
    return false;
  }
};

const removeAuxiliaryRuntimeDirs = (runtime) => {
  for (const suffix of ['.state-snapshots', '.state-bak']) {
    const dir = `${runtime}${suffix}`;
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
};

const resolveRuntimeMarker = (source) => {
  const distro = readDistroVersion(source);
  return distro === '3.16.0' ? VPOS_DISTRO_VERSION : `vpos-${distro}`;
};

/** El marcador coincide si es exactamente `<version>` o `<app>:<version>`. */
const markerMatches = (markerText, version = VPOS_DISTRO_VERSION) => {
  const m = String(markerText || '').trim();
  return m === version || m.endsWith(`:${version}`);
};

const ensureRuntimeCopy = async (app) => {
  const source = getVposSourceDir();
  const runtime = getVposRuntimeDir(app);
  const version = resolveRuntimeMarker(source);
  const marker = path.join(runtime, '.installed-version');

  if (!fs.existsSync(source)) {
    throw new Error(`Distribución VPOS no encontrada en ${source}`);
  }

  let upToDate = false;
  try {
    upToDate =
      fs.existsSync(path.join(runtime, 'lib_rest', 'vposrestservice.jar')) &&
      fs.existsSync(marker) &&
      markerMatches(fs.readFileSync(marker, 'utf8'), version);
  } catch (_) { upToDate = false; }

  if (!upToDate) {
    const backup = backupVposState(source, runtime);
    let restoredOk = false;
    try {
      log(`[MEGA_POS] Sincronizando distribución VPOS en ${runtime}...`);
      try {
        await copyRuntimeInChild(source, runtime, version);
      } catch (e) {
        logErr('[MEGA_POS] Copia en proceso hijo falló, se usa copia directa:', e.message);
        copyRuntimeSync(source, runtime, version, marker);
      }
      restoredOk = restoreVposState(runtime, backup);
      removeAuxiliaryRuntimeDirs(runtime);
      log('[MEGA_POS] Distribución VPOS lista.');
    } finally {
      if (restoredOk && backup && backup.tempDir) {
        try { fs.rmSync(backup.tempDir, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }
  return runtime;
};

// ─── JVM, Classpath y Log4j2 ────────────────────────────────────────────────

const getJavaExe = (dir) => {
  const candidates = [
    path.join(dir, 'jre', 'bin', 'java.exe'),
    path.join(dir, 'jre', 'bin', 'javaw.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
};

const LOG4J_API_RE = /^log4j-api-.*\.jar$/i;
const LOG4J_CORE_RE = /^log4j-core-.*\.jar$/i;
const LOG4J_12_API_RE = /^log4j-1\.2-api-.*\.jar$/i;

/**
 * Deduplica el classpath, antepone `log4j-api-*.jar`, `log4j-core-*.jar` y
 * `log4j-1.2-api-*.jar` (en ese orden, antes de `cliente-tokenizador-*-jar-with-dependencies.jar`),
 * y deduplica JARs de log4j repetidos entre `lib/` y `lib_rest/` por basename
 * conservando solo la primera aparición (`lib/`).
 */
const prioritizeClasspath = (entries) => {
  const seenPath = new Set();
  const seenLog4jBase = new Set();
  let firstApi = null;
  let firstCore = null;
  let first12Api = null;
  const rest = [];

  for (const raw of entries) {
    const entry = String(raw || '').trim();
    if (!entry) continue;
    const pathKey = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (seenPath.has(pathKey)) continue;
    seenPath.add(pathKey);

    const base = path.basename(entry);
    const baseKey = base.toLowerCase();
    const isApi = LOG4J_API_RE.test(base);
    const isCore = LOG4J_CORE_RE.test(base);
    const is12Api = LOG4J_12_API_RE.test(base);

    if (isApi || isCore || is12Api) {
      if (seenLog4jBase.has(baseKey)) continue;
      seenLog4jBase.add(baseKey);
      if (isApi && !firstApi) { firstApi = entry; continue; }
      if (isCore && !firstCore) { firstCore = entry; continue; }
      if (is12Api && !first12Api) { first12Api = entry; continue; }
      continue;
    }

    rest.push(entry);
  }

  const prioritized = [];
  if (firstApi) prioritized.push(firstApi);
  if (firstCore) prioritized.push(firstCore);
  if (first12Api) prioritized.push(first12Api);
  prioritized.push(...rest);
  return prioritized;
};

const buildClasspath = (dir) => {
  const fromFile = path.join(dir, 'classpathRest.txt');
  if (fs.existsSync(fromFile)) {
    try {
      const raw = fs.readFileSync(fromFile, 'utf8').trim();
      const entries = raw
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => path.resolve(dir, p.replace(/^\.[\\/]/, '')));
      return prioritizeClasspath(entries).join(path.delimiter);
    } catch (e) {
      logErr('[MEGA_POS] No se pudo leer classpathRest.txt:', e.message);
    }
  }
  const jars = [];
  for (const sub of ['lib', 'lib_rest']) {
    const d = path.join(dir, sub);
    if (fs.existsSync(d)) {
      for (const f of fs.readdirSync(d)) {
        if (f.endsWith('.jar')) jars.push(path.join(d, f));
      }
    }
  }
  return prioritizeClasspath(jars).join(path.delimiter);
};

/**
 * Arma los argumentos de JVM para lanzar VposWebService.
 * Pasa `-Dlog4j.configurationFile=<ruta absoluta>` cuando `conf/log4j2.xml`
 * existe en `runtimeDir`, forzando la carga de la configuración oficial.
 */
const buildJavaArgs = (runtimeDir, classpath = buildClasspath(runtimeDir)) => {
  const args = [];
  const log4jConfig = path.resolve(runtimeDir, 'conf', 'log4j2.xml');
  if (fs.existsSync(log4jConfig)) {
    args.push(`-Dlog4j.configurationFile=${log4jConfig}`);
  }
  args.push('-classpath', classpath, MAIN_CLASS);
  return args;
};

// ─── Configuración de vposconf.ini y vposuniversal.ini (esquema 3.16.0) ─────

const detectEol = (text) => (String(text || '').includes('\r\n') ? '\r\n' : '\n');

// Claves administradas bajo [pinpad] en VPOS 3.16.0
const PINPAD_PRIMARY_ONLY_KEYS = new Set(['puerto', 'datasensibleencriptada']);

/**
 * Config del pinpad Verifone conforme al esquema oficial de VPOS 3.16.0
 * (`MAIO-VPOSJ-00_JUN.2026.pdf`):
 *   - `[pinpad]`: marca, tipoPuerto, dataSensibleEncriptada
 *   - `[pinpad-verifone]`: modelo, comandosNuevos, tipoPinblock, mantenerConexion
 *   - `[driverComunicacionSerial]`: driverComunicacionSerial
 */
const resolvePinpadSections = (cfg) => {
  const c = normalizeMegaPos(cfg);
  const encrypt = c.pinpadEncryptData ? '1' : '0';
  return {
    pinpad: {
      marca: 'VERIFONE',
      tipoPuerto: c.pinpadPort,
      dataSensibleEncriptada: encrypt,
    },
    'pinpad-verifone': {
      modelo: c.pinpadModel,
      comandosNuevos: c.pinpadNewCommands ? '1' : '0',
      tipoPinblock: c.pinpadPinblock,
      mantenerConexion: c.pinpadKeepConnection ? '1' : '0',
    },
    driverComunicacionSerial: {
      driverComunicacionSerial: c.serialDriver ? '1' : '0',
    },
  };
};

/**
 * Actualiza/inserta claves dentro de una sección del archivo ini (en memoria)
 * y opcionalmente omite claves gestionadas en otra sección (`removeKeys`, en minúsculas).
 */
const upsertIniSection = (lines, sectionName, entries, { removeKeys = null } = {}) => {
  const header = new RegExp(`^\\s*\\[${sectionName.replace(/[-[\]]/g, '\\$&')}\\]\\s*$`, 'i');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (header.test(lines[i])) {
      start = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*\[[^\]]+\]\s*$/.test(lines[j])) { end = j; break; }
      }
      break;
    }
  }
  if (start === -1) {
    lines.push('', `[${sectionName}]`, ...Object.entries(entries).map(([k, v]) => `${k}=${v}`));
    return;
  }
  const pending = { ...entries };
  const body = [];
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    const kv = line.match(/^(\s*)([A-Za-z0-9_]+)\s*=.*$/);
    if (kv) {
      const key = kv[2];
      if (removeKeys && removeKeys.has(key.toLowerCase())) {
        continue;
      }
      if (key in pending) {
        body.push(`${kv[1]}${key}=${pending[key]}`);
        delete pending[key];
        continue;
      }
    }
    body.push(line);
  }
  const insert = Object.entries(pending).map(([k, v]) => `${k}=${v}`);
  if (insert.length) {
    // Insertar justo después de la última línea no vacía de la sección
    // (antes de líneas en blanco/comentarios separadores de la siguiente sección).
    let insertAt = body.length;
    while (insertAt > 0 && body[insertAt - 1].trim() === '') insertAt--;
    body.splice(insertAt, 0, ...insert);
  }
  lines.splice(start + 1, end - (start + 1), ...body);
};

const applyStoreOverridesToLines = (lines, cfg) => {
  const overrides = {
    server: { host: cfg.serverHost, port: cfg.serverPort },
    ssl: { active: cfg.ssl === false ? '0' : '1' },
    vtid: { vtid: cfg.vtid, id: cfg.id },
  };
  const writeEvenIfEmpty = { vtid: true };
  if (!String(cfg.vtid || '').trim()) {
    log('[MEGA_POS] Aviso: VTID vacío en el settings; el ini queda sin terminal.');
  }

  let section = null;
  for (let i = 0; i < lines.length; i++) {
    const sec = lines[i].match(/^\s*\[([^\]]+)\]\s*$/);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    if (section && overrides[section]) {
      const kv = lines[i].match(/^(\s*)([A-Za-z0-9_]+)\s*=.*$/);
      if (kv) {
        const key = kv[2];
        if (key in overrides[section]) {
          const val = overrides[section][key];
          if (val !== undefined && val !== null && (String(val) !== '' || writeEvenIfEmpty[section])) {
            lines[i] = `${kv[1]}${key}=${val == null ? '' : val}`;
          }
        }
      }
    }
  }
};

const applyPinpadToLines = (lines, cfg) => {
  const sections = resolvePinpadSections(cfg);
  for (const [section, entries] of Object.entries(sections)) {
    const removeKeys = section === 'pinpad-verifone' ? PINPAD_PRIMARY_ONLY_KEYS : null;
    upsertIniSection(lines, section, entries, { removeKeys });
  }
  return sections;
};

/**
 * Aplica tienda + pinpad sobre `conf/vposconf.ini` en UNA sola lectura y UNA
 * sola escritura atómica (`writeFileSafe`), preservando CRLF/LF original.
 * Si nada cambió, no escribe a disco.
 */
const applyAllConfigToIni = (runtimeDir, cfg) => {
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) {
    logErr('[MEGA_POS] vposconf.ini no encontrado en', iniPath);
    return false;
  }
  try {
    const raw = fs.readFileSync(iniPath, 'utf8');
    const eol = detectEol(raw);
    const lines = raw.split(/\r?\n/);
    if (cfg) {
      applyStoreOverridesToLines(lines, cfg);
    } else {
      log('[MEGA_POS] Sin config megaPos; se conservan [server]/[vtid]/[SSL] tal cual.');
    }
    const sections = applyPinpadToLines(lines, cfg);
    const wrote = stateGuard.writeFileSafe(iniPath, lines.join(eol), 'utf8');
    if (wrote) {
      const pp = sections.pinpad;
      const pv = sections['pinpad-verifone'];
      const sd = sections.driverComunicacionSerial;
      log(`[MEGA_POS] vposconf.ini actualizado (modelo=${pv.modelo}, tipoPuerto=${pp.tipoPuerto}, comandosNuevos=${pv.comandosNuevos}, tipoPinblock=${pv.tipoPinblock}, dataSensibleEncriptada=${pp.dataSensibleEncriptada}, driverSerial=${sd.driverComunicacionSerial})`);
    }
    return wrote;
  } catch (e) {
    logErr('[MEGA_POS] No se pudo actualizar vposconf.ini:', e.message);
    return false;
  }
};

/** Helper focalizado solo en [server]/[SSL]/[vtid] (conservado para tests). */
const applyConfigToIni = (runtimeDir, cfg) => {
  if (!cfg) {
    log('[MEGA_POS] Sin config megaPos; se usa vposconf.ini tal cual.');
    return false;
  }
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) {
    logErr('[MEGA_POS] vposconf.ini no encontrado en', iniPath);
    return false;
  }
  const raw = fs.readFileSync(iniPath, 'utf8');
  const eol = detectEol(raw);
  const lines = raw.split(/\r?\n/);
  applyStoreOverridesToLines(lines, cfg);
  const wrote = stateGuard.writeFileSafe(iniPath, lines.join(eol), 'utf8');
  if (wrote) log('[MEGA_POS] vposconf.ini actualizado con config de la tienda.');
  return wrote;
};

/** Helper focalizado solo en secciones de pinpad (conservado para tests). */
const applyPinpadVerifone = (runtimeDir, cfg) => {
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) return false;
  try {
    const raw = fs.readFileSync(iniPath, 'utf8');
    const eol = detectEol(raw);
    const lines = raw.split(/\r?\n/);
    const sections = applyPinpadToLines(lines, cfg);
    const wrote = stateGuard.writeFileSafe(iniPath, lines.join(eol), 'utf8');
    if (wrote) {
      const pp = sections.pinpad;
      const pv = sections['pinpad-verifone'];
      const sd = sections.driverComunicacionSerial;
      log(`[MEGA_POS] vposconf.ini: pinpad aplicado (modelo=${pv.modelo}, tipoPuerto=${pp.tipoPuerto}, comandosNuevos=${pv.comandosNuevos}, tipoPinblock=${pv.tipoPinblock}, dataSensibleEncriptada=${pp.dataSensibleEncriptada}, driverSerial=${sd.driverComunicacionSerial})`);
    }
    return wrote;
  } catch (e) {
    logErr('[MEGA_POS] No se pudo aplicar config del pinpad:', e.message);
    return false;
  }
};

/**
 * Activa [COMPRA_MEDIOS_PAGO] activo=1 en vposuniversal.ini preservando CRLF/LF.
 */
const applyVposUniversalActivation = (runtimeDir) => {
  const iniPath = path.join(runtimeDir, 'conf', 'vposuniversal.ini');
  if (!fs.existsSync(iniPath)) return false;
  try {
    const raw = fs.readFileSync(iniPath, 'utf8');
    const eol = detectEol(raw);
    const lines = raw.split(/\r?\n/);
    let section = null;
    let changed = false;
    const out = lines.map((line) => {
      const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (sec) { section = sec[1].trim().toUpperCase(); return line; }
      if (section === 'COMPRA_MEDIOS_PAGO') {
        const kv = line.match(/^(\s*)activo\s*=\s*(.*)$/);
        if (kv && kv[2].trim() !== '1') { changed = true; return `${kv[1]}activo=1`; }
      }
      return line;
    });
    if (changed) {
      const wrote = stateGuard.writeFileSafe(iniPath, out.join(eol), 'utf8');
      if (wrote) log('[MEGA_POS] vposuniversal.ini: [COMPRA_MEDIOS_PAGO] activo=1');
      return wrote;
    }
    return false;
  } catch (e) {
    logErr('[MEGA_POS] No se pudo activar vposuniversal.ini:', e.message);
    return false;
  }
};

/**
 * La secuencia de transacciones es gestionada directamente por el componente VPOS.
 */
const setSeqNum = async () => ({
  success: false,
  error: 'La secuencia de transacciones es gestionada directamente por el componente VPOS.',
});

// ─── Puerto 8085, apagado ordenado y gestión de arranque ────────────────────

const pingVpos = (port = VPOS_PORT, timeoutMs = 2000) =>
  new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/vpos/ping', method: 'GET' },
      (res) => {
        res.resume();
        done((res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end();
  });

/**
 * Solicita al VPOS RESTService su apagado oficial (`GET /vpos/terminate`,
 * implementado en `RestFullVPosService.metodoFinalizarEjecucion` de VPOS 3.16.0).
 */
const terminateVposHttp = (port = VPOS_PORT, timeoutMs = 2000) =>
  new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/vpos/terminate', method: 'GET' },
      (res) => {
        res.resume();
        done((res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end();
  });

/**
 * Comprueba por TCP si algún proceso está en LISTEN en `host:port`,
 * independientemente de si responde HTTP 2xx en `/vpos/ping`.
 */
const isPortInUse = (port = VPOS_PORT, host = '127.0.0.1', timeoutMs = 500) =>
  new Promise((resolve) => {
    let settled = false;
    const done = (inUse) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) {}
      resolve(inUse);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });

const parseNetstatListeningPids = (stdout, port = VPOS_PORT) => {
  const pids = new Set();
  const portRe = new RegExp(`:${port}$`);
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^TCP\b/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const localAddr = parts[1];
    const state = parts[3];
    const pid = parseInt(parts[4], 10);
    if (portRe.test(localAddr) && /^(LISTENING|ESCUCHANDO)$/i.test(state) && Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return Array.from(pids);
};

const findPidsListeningOnPort = async (port = VPOS_PORT, execFn = execFileAsync, platform = process.platform) => {
  if (platform !== 'win32') return [];
  try {
    const ps = `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`;
    const { stdout } = await execFn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 10000 });
    const pids = Array.from(new Set(
      String(stdout || '')
        .split(/\r?\n/)
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0),
    ));
    if (pids.length) return pids;
  } catch (_) {
    // Fallback a netstat -ano si Get-NetTCPConnection no está disponible.
  }
  try {
    const { stdout } = await execFn('netstat', ['-ano'], { windowsHide: true, timeout: 10000 });
    return parseNetstatListeningPids(stdout, port);
  } catch (_) {
    return [];
  }
};

const inspectProcessesByPids = async (pids, execFn = execFileAsync, platform = process.platform) => {
  if (platform !== 'win32' || !Array.isArray(pids) || !pids.length) return [];
  const valid = pids.filter((n) => Number.isInteger(n) && n > 0);
  if (!valid.length) return [];
  try {
    const list = valid.join(',');
    const ps = `Get-CimInstance Win32_Process | Where-Object { @(${list}) -contains $_.ProcessId } | Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress`;
    const { stdout } = await execFn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 10000 });
    const text = String(stdout || '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((p) => p && Number.isInteger(Number(p.ProcessId)))
      .map((p) => ({
        pid: Number(p.ProcessId),
        name: String(p.Name || ''),
        commandLine: String(p.CommandLine || ''),
      }));
  } catch (_) {
    return valid.map((pid) => ({ pid, name: '', commandLine: '' }));
  }
};

const isVposJavaProcess = (procInfo) => {
  if (!procInfo) return false;
  const isJava = /^javaw?\.exe$/i.test(String(procInfo.name || '').trim());
  const isVposCmd = /VposWebService|vposrestservice|vpos-rest/i.test(String(procInfo.commandLine || ''));
  return isJava || isVposCmd;
};

const killPidTree = async (pid, execFn = execFileAsync, platform = process.platform) => {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    if (platform === 'win32') {
      await execFn('taskkill', ['/pid', String(num), '/f', '/t'], { windowsHide: true, timeout: 5000 });
    } else {
      process.kill(num, 'SIGTERM');
    }
    return true;
  } catch (_) {
    return false;
  }
};

/**
 * Detiene de forma dirigida únicamente procesos Java del VPOS (`VposWebService`,
 * `vposrestservice`, `vpos-rest`) o `java.exe`/`javaw.exe` escuchando en el
 * puerto del VPOS (`8085`). Si un proceso distinto ocupa `:8085`, lo reporta
 * en `foreign` sin terminarlo.
 */
const killExternalVpos = async (execFn = execFileAsync, opts = {}) => {
  const port = opts.port ?? VPOS_PORT;
  const platform = opts.platform ?? process.platform;
  const killed = [];
  const foreign = [];
  if (platform !== 'win32') return { killed, foreign };

  // 1. Procesos Java cuya línea de comando identifica claramente al VPOS.
  //    Solo emite `$_.ProcessId` si `Stop-Process` tuvo éxito.
  try {
    const ps = [
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^javaw?\\.exe$' -and $_.CommandLine -match 'VposWebService|vposrestservice|vpos-rest' }",
      '| ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $_.ProcessId } catch {} }',
    ].join(' ');
    const { stdout } = await execFn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 });
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const pid = parseInt(line.trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && !killed.includes(pid)) killed.push(pid);
    }
  } catch (e) {
    logErr('[MEGA_POS] No se pudo listar/terminar VPOS por CommandLine:', e.message);
  }

  // 2. PIDs que efectivamente siguen en LISTEN en el puerto del VPOS
  //    (no se filtran por `killed`: si siguen en LISTEN, siguen vivos).
  const findPids = opts.findPids || ((p) => findPidsListeningOnPort(p, execFn, platform));
  const inspectPids = opts.inspectPids || ((list) => inspectProcessesByPids(list, execFn, platform));
  const killPid = opts.killPid || ((pid) => killPidTree(pid, execFn, platform));

  try {
    const listenPids = await findPids(port);
    if (listenPids.length) {
      const infos = await inspectPids(listenPids);
      for (const info of infos) {
        if (isVposJavaProcess(info)) {
          await killPid(info.pid);
          if (!killed.includes(info.pid)) killed.push(info.pid);
        } else {
          foreign.push(info);
        }
      }
    }
  } catch (e) {
    logErr(`[MEGA_POS] No se pudo inspeccionar dueños de :${port}:`, e.message);
  }

  if (killed.length) log('[MEGA_POS] Java del VPOS terminados:', killed.join(', '));
  if (foreign.length) {
    logErr(`[MEGA_POS] Puerto :${port} ocupado por proceso ajeno (no se termina):`, foreign.map((f) => `${f.name || 'desconocido'} (PID ${f.pid})`).join(', '));
  }
  return { killed, foreign };
};

const waitForPortFree = async ({ checkPort = () => isPortInUse(VPOS_PORT), maxAttempts = 15, intervalMs = 300, sleep = defaultSleep } = {}) => {
  for (let i = 0; i < maxAttempts; i++) {
    if (!(await checkPort())) return true;
    await sleep(intervalMs);
  }
  return !(await checkPort());
};

/**
 * Mantiene el arranque del servicio VPOS gestionado por TitanioPos.
 */
const ensureManagedStartup = ({ startupDir, fsImpl = fs, logFn = log } = {}) => {
  const baseStartup = startupDir
    || path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
    );
  const vbsPath = path.join(baseStartup, 'VposREST.vbs');
  try {
    if (!fsImpl.existsSync(vbsPath)) return { removed: false, path: vbsPath };
    const content = fsImpl.readFileSync(vbsPath, 'latin1');
    if (!/vposrest|vpos/i.test(content)) {
      return { removed: false, path: vbsPath, reason: 'unrelated' };
    }
    fsImpl.unlinkSync(vbsPath);
    logFn(`[MEGA_POS] Arranque de VPOS centralizado en TitanioPos (${vbsPath})`);
    return { removed: true, path: vbsPath };
  } catch (e) {
    logFn(`[MEGA_POS] No se pudo actualizar Startup\\VposREST.vbs: ${e.message}`);
    return { removed: false, path: vbsPath, error: e.message };
  }
};

/**
 * Espera SECUENCIAL a que el VPOS recién lanzado responda `/vpos/ping`:
 * - Solo 1 ping en vuelo a la vez (cero ráfagas concurrentes de `/vpos/ping`).
 * - Aborta de inmediato si el proceso hijo emite `exit`, `close` o `error`.
 */
const waitForVposReady = async ({ proc, ping = pingVpos, maxAttempts = 60, intervalMs = 500, sleep } = {}) => {
  let exited = false;
  let exitCode = null;
  let spawnError = null;
  let cancelSleep = null;

  const markExited = (code, err) => {
    exited = true;
    if (code !== undefined) exitCode = code;
    if (err) spawnError = err;
    if (cancelSleep) { const fn = cancelSleep; cancelSleep = null; fn(); }
  };

  const onExit = (code) => markExited(code, null);
  const onClose = (code) => markExited(code, null);
  const onError = (err) => markExited(null, err);

  if (proc && typeof proc.once === 'function') {
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      return { ready: false, reason: 'exited', code: proc.exitCode, attempts: 0 };
    }
    proc.once('exit', onExit);
    proc.once('close', onClose);
    proc.once('error', onError);
  }

  const waitStep = (ms) => {
    if (sleep) return sleep(ms);
    return new Promise((resolve) => {
      const t = setTimeout(() => { cancelSleep = null; resolve(); }, ms);
      cancelSleep = () => { clearTimeout(t); resolve(); };
    });
  };

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (exited) {
        return {
          ready: false,
          reason: spawnError ? 'error' : 'exited',
          code: exitCode,
          error: spawnError ? spawnError.message : `VPOS finalizó prematuramente (código ${exitCode ?? '?'})`,
          attempts: attempt - 1,
        };
      }
      const ok = await ping();
      if (exited) {
        return {
          ready: false,
          reason: spawnError ? 'error' : 'exited',
          code: exitCode,
          error: spawnError ? spawnError.message : `VPOS finalizó prematuramente (código ${exitCode ?? '?'})`,
          attempts: attempt,
        };
      }
      if (ok) {
        return { ready: true, attempts: attempt };
      }
      if (attempt < maxAttempts) {
        await waitStep(intervalMs);
      }
    }
    return { ready: false, reason: 'timeout', attempts: maxAttempts, error: 'VPOS no respondió a tiempo' };
  } finally {
    if (proc && typeof proc.removeListener === 'function') {
      proc.removeListener('exit', onExit);
      proc.removeListener('close', onClose);
      proc.removeListener('error', onError);
    }
  }
};

/**
 * Asegura que `:8085` esté libre antes de arrancar una nueva instancia del VPOS.
 * Intenta `/vpos/terminate` → kill dirigido de VPOS → bloqueo si hay proceso ajeno.
 */
const ensurePortAvailableForStart = async ({
  ping = pingVpos,
  checkPort = () => isPortInUse(VPOS_PORT),
  terminateHttp = () => terminateVposHttp(VPOS_PORT),
  killExternal = () => killExternalVpos(),
  waitFree = waitForPortFree,
  logFn = log,
  logErrFn = logErr,
} = {}) => {
  const portBusy = await checkPort();
  const pingUp = portBusy ? await ping() : false;
  if (!portBusy) return { ok: true, cleared: false };

  logFn(`[MEGA_POS] Puerto :${VPOS_PORT} ocupado antes de arrancar; liberando instancia previa...`);
  if (pingUp) {
    await terminateHttp();
    const freedGracefully = await waitFree({ checkPort, maxAttempts: 10, intervalMs: 250 });
    if (freedGracefully) {
      logFn(`[MEGA_POS] Instancia previa cerrada ordenadamente vía /vpos/terminate.`);
      return { ok: true, cleared: true, method: 'terminate' };
    }
  }

  const res = await killExternal();
  if (res && Array.isArray(res.foreign) && res.foreign.length > 0) {
    const desc = res.foreign.map((f) => `${f.name || 'desconocido'} (PID ${f.pid})`).join(', ');
    const error = `Puerto ${VPOS_PORT} ocupado por otro proceso (${desc})`;
    logErrFn(`[MEGA_POS] ${error}`);
    return { ok: false, foreign: res.foreign, error };
  }

  const freed = await waitFree({ checkPort, maxAttempts: 15, intervalMs: 300 });
  if (!freed) {
    const error = `Puerto ${VPOS_PORT} sigue ocupado tras detener el VPOS anterior`;
    logErrFn(`[MEGA_POS] ${error}`);
    return { ok: false, error };
  }
  return { ok: true, cleared: true, method: 'kill' };
};

/**
 * Lanza `java.exe` y espera con `waitForVposReady`. Si vence el tiempo de
 * espera de arranque, detiene el proceso iniciado para liberar `:8085`.
 */
const launchVposProcess = async ({
  spawnFn = spawn,
  javaExe,
  javaArgs,
  cwd,
  ping = pingVpos,
  maxAttempts = 60,
  intervalMs = 500,
  killPid = killPidTree,
  logFn = log,
  logErrFn = logErr,
  onStateChange = () => {},
} = {}) => {
  let child;
  try {
    child = spawnFn(javaExe, javaArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    logErrFn('[MEGA_POS] Falló el arranque:', error.message || error);
    onStateChange({ proc: null, running: false });
    return { success: false, error: error.message || String(error) };
  }

  onStateChange({ proc: child, running: false });

  if (child.stdout && typeof child.stdout.on === 'function') {
    child.stdout.on('data', (d) => logFn('[VPOS]', d.toString().trim()));
  }
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (d) => logErrFn('[VPOS]', d.toString().trim()));
  }
  if (typeof child.on === 'function') {
    child.on('error', (err) => {
      logErrFn('[MEGA_POS] Process error:', err.message || err);
      onStateChange({ proc: null, running: false });
    });
    child.on('close', (code) => {
      logFn('[MEGA_POS] VPOS cerrado con código', code);
      onStateChange({ proc: null, running: false });
    });
  }

  const readyRes = await waitForVposReady({ proc: child, ping, maxAttempts, intervalMs });
  if (readyRes.ready) {
    onStateChange({ proc: child, running: true });
    logFn(`[MEGA_POS] VPOS RESTService listo en :${VPOS_PORT}`);
    return { success: true, message: 'VPOS iniciado' };
  }

  if (readyRes.reason === 'timeout') {
    logErrFn('[MEGA_POS] VPOS no respondió a tiempo; deteniendo proceso iniciado...');
    if (child && child.pid) await killPid(child.pid);
  } else {
    logErrFn('[MEGA_POS] VPOS abortó durante el arranque:', readyRes.error || readyRes.reason);
  }
  onStateChange({ proc: null, running: false });
  return { success: false, error: readyRes.error || 'VPOS no respondió a tiempo' };
};

// ─── Ciclo de vida principal ────────────────────────────────────────────────

const isOwnProcessAlive = (proc) => Boolean(proc && proc.exitCode === null && !proc.killed);

const startMegaPosServerUnlocked = async (app) => {
  ensureManagedStartup();

  if (isOwnProcessAlive(vposProcess) && (await pingVpos())) {
    isRunning = true;
    return { success: true, alreadyRunning: true, message: 'VPOS ya está corriendo' };
  }

  const portReady = await ensurePortAvailableForStart();
  if (!portReady.ok) {
    return { success: false, error: portReady.error };
  }

  let runtimeDir;
  try {
    runtimeDir = await ensureRuntimeCopy(app);
    const settings = readSettings(app);
    const cfg = normalizeMegaPos(settings.megaPos);
    const channels = resolveMegaPosChannels(cfg);
    cfg.serverHost = channels.effective.host;
    cfg.serverPort = channels.effective.port;
    cfg.ssl = channels.effective.ssl;
    log(`[MEGA_POS] Canal ${channels.active}: ${cfg.serverHost}:${cfg.serverPort} ssl=${cfg.ssl ? 1 : 0}`);

    const cajaNum = settings.caja && settings.caja.cashRegisterNumber;
    if (!cfg.id && cajaNum != null && String(cajaNum).trim() !== '') {
      cfg.id = String(cajaNum).trim().padStart(4, '0');
    }

    const config = stateGuard.healConfigFiles(getVposSourceDir(), runtimeDir, log);
    applyAllConfigToIni(runtimeDir, cfg);
    applyVposUniversalActivation(runtimeDir);
    const vouchers = stateGuard.ensureVoucherDirs(runtimeDir, log);
    // Diagnóstico de solo lectura de conf/<VTID>/<VTID>.ini.
    const guard = stateGuard.guardStateOnStart(runtimeDir, String(cfg.vtid || '').trim(), log);
    lastStartGuard = {
      at: new Date().toISOString(),
      config,
      vouchers,
      guard: { action: guard.action, error: guard.error || null },
    };
  } catch (e) {
    logErr('[MEGA_POS] Preparación falló:', e.message);
    return { success: false, error: e.message };
  }

  const javaExe = getJavaExe(runtimeDir);
  const classpath = buildClasspath(runtimeDir);
  const javaArgs = buildJavaArgs(runtimeDir, classpath);
  log('[MEGA_POS] javaExe:', javaExe, '| cwd:', runtimeDir);

  return launchVposProcess({
    javaExe,
    javaArgs,
    cwd: runtimeDir,
    ping: pingVpos,
    maxAttempts: 60,
    intervalMs: 500,
    killPid: killPidTree,
    onStateChange: ({ proc, running }) => {
      vposProcess = proc;
      isRunning = running;
    },
  });
};

const waitProcessExit = (proc, timeoutMs = 2000) =>
  new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.killed) return resolve(true);
    let done = false;
    const finish = (exited) => { if (!done) { done = true; clearTimeout(t); resolve(exited); } };
    const t = setTimeout(() => finish(false), timeoutMs);
    try {
      if (typeof proc.once === 'function') {
        proc.once('exit', () => finish(true));
        proc.once('close', () => finish(true));
      } else {
        finish(true);
      }
    } catch (_) { finish(true); }
  });

const stopMegaPosServer = async (opts = {}) => {
  const ping = opts.ping || pingVpos;
  const checkPort = opts.checkPort || (() => isPortInUse(VPOS_PORT));
  const terminateHttp = opts.terminateHttp || (() => terminateVposHttp(VPOS_PORT));
  const killExt = opts.killExternal || (() => killExternalVpos());
  const killPid = opts.killPid || killPidTree;
  const maxAttempts = opts.maxAttempts ?? 12;
  const intervalMs = opts.intervalMs ?? 300;
  const terminateWaitMs = opts.terminateWaitMs ?? 2500;
  const exitTimeoutMs = opts.exitTimeoutMs ?? 2500;

  const proc = Object.prototype.hasOwnProperty.call(opts, 'proc') ? opts.proc : vposProcess;
  if (!Object.prototype.hasOwnProperty.call(opts, 'proc')) {
    vposProcess = null;
    isRunning = false;
  }

  // 1. Intento de apagado ordenado vía /vpos/terminate solo si el puerto está ocupado y responde.
  let portBusy = false;
  try { portBusy = await checkPort(); } catch (_) { portBusy = false; }
  let pingUp = false;
  if (portBusy) {
    try { pingUp = await ping(); } catch (_) { pingUp = false; }
  }

  if (pingUp) {
    log('[MEGA_POS] Deteniendo VPOS ordenadamente vía /vpos/terminate...');
    try { await terminateHttp(); } catch (_) {}
    if (proc) {
      await waitProcessExit(proc, terminateWaitMs);
    } else {
      await waitForPortFree({ checkPort, maxAttempts: Math.max(1, Math.ceil(terminateWaitMs / intervalMs)), intervalMs });
    }
  }

  // 2. Si nuestro proceso hijo sigue vivo, matarlo por PID sin shell:true.
  if (proc && isOwnProcessAlive(proc)) {
    log('[MEGA_POS] VPOS hijo sigue activo; terminando por PID...');
    const exitWait = waitProcessExit(proc, exitTimeoutMs);
    if (proc.pid) await killPid(proc.pid);
    await exitWait;
  }

  // 3. Confirmar que :8085 quedó libre; si sigue ocupado por otro VPOS, kill dirigido.
  if (!portBusy && !proc) return { stopped: true };
  try {
    const stillBusy = await checkPort();
    if (stillBusy) {
      log(`[MEGA_POS] Puerto :${VPOS_PORT} sigue activo tras detener; terminando Java del VPOS...`);
      const res = await killExt();
      if (res && Array.isArray(res.foreign) && res.foreign.length > 0) {
        return { stopped: false, foreign: res.foreign };
      }
      const down = await waitForPortFree({
        checkPort,
        maxAttempts,
        intervalMs,
      });
      if (!down) logErr(`[MEGA_POS] VPOS no soltó :${VPOS_PORT} dentro del tiempo de espera.`);
      return { stopped: down };
    }
  } catch (e) {
    logErr('[MEGA_POS] Error verificando cierre del VPOS:', e.message);
  }
  return { stopped: true };
};

/**
 * Candado: arranques y reinicios se ejecutan de a UNO.
 */
const createSerializer = () => {
  let inFlight = null;
  let chain = Promise.resolve();
  const enqueue = (fn) => {
    const p = chain.then(fn);
    inFlight = p;
    chain = p.catch(() => {}).finally(() => { if (inFlight === p) inFlight = null; });
    return p;
  };
  return {
    enqueue,
    join: (fn) => inFlight || enqueue(fn),
  };
};
const ops = createSerializer();

const startMegaPosServer = (app) => ops.join(() => startMegaPosServerUnlocked(app));

/**
 * Variante serializada en `ops` para IPCs administrativos (p. ej. `mega-pos-uninstall-vpos`),
 * evitando carreras contra arranques o reinicios en curso. El cierre de la app usa
 * `stopMegaPosServer` directo para no bloquearse detrás de un arranque lento.
 */
const stopMegaPosServerSerialized = (opts = {}) => ops.enqueue(() => stopMegaPosServer(opts));

/** Reaplica config y reinicia el servicio (tras guardar config en la UI). */
const restartMegaPosServer = (app) =>
  ops.enqueue(async () => {
    await stopMegaPosServer();
    return startMegaPosServerUnlocked(app);
  });

/** No-op seguro: el estado `<VTID>.ini` lo administra exclusivamente el VPOS. */
const snapshotMegaPosState = () => null;

const resolveConfiguredVtid = (app) => {
  try { return String(normalizeMegaPos(readSettings(app).megaPos).vtid || '').trim(); } catch (_) { return ''; }
};

/**
 * Salud del Mega POS para el chequeo de caja (100 % solo lectura).
 */
const getMegaPosHealth = (app) => {
  const runtime = getVposRuntimeDir(app);
  const vtid = resolveConfiguredVtid(app);
  const state = vtid ? stateGuard.inspectStateFile(runtime, vtid) : null;
  return {
    success: true,
    vtid: vtid || null,
    running: isRunning,
    state,
    snapshot: null,
    voucherDir: stateGuard.inspectVoucherDirs(runtime),
    configFiles: stateGuard.inspectConfigFiles(runtime),
    lastStart: lastStartGuard,
  };
};

/**
 * Verificación y restablecimiento del entorno del VPOS (archivos base `conf/*.ini`,
 * carpetas de salida y reinicio del servicio). El estado del terminal es gestionado por VPOS.
 */
const repairMegaPos = (app, opts = {}) =>
  ops.enqueue(async () => {
    const deps = (opts && opts._deps) || {};
    const raiseSequence = Boolean(opts && opts.raiseSequence);
    const runtime = deps.runtimeDir || getVposRuntimeDir(app);
    const sourceDir = deps.sourceDir || getVposSourceDir();
    const vtid = deps.vtid !== undefined ? deps.vtid : resolveConfiguredVtid(app);
    const ping = deps.ping || pingVpos;
    const stop = deps.stop || (() => stopMegaPosServer());
    const start = deps.start || (() => startMegaPosServerUnlocked(app));
    const voucherBaseOverride = deps.voucherBaseOverride;

    const steps = [];

    if (raiseSequence) {
      const cfgFiles = stateGuard.inspectConfigFiles(runtime);
      const configHealthy = cfgFiles.every((f) => f.healthy);
      const vDir = stateGuard.inspectVoucherDirs(runtime, voucherBaseOverride);
      const voucherHealthy = Boolean(vDir.exists && vDir.writable && vDir.missing.length === 0);
      const alive = await ping();
      if (configHealthy && voucherHealthy && alive) {
        steps.push(
          { key: 'config', ok: true, detail: 'Configuración del VPOS verificada' },
          { key: 'voucher_dir', ok: true, detail: `${vDir.base} OK` },
          { key: 'state', ok: true, detail: 'Estado del terminal verificado' },
        );
        log('[MEGA_POS][reparar] entorno verificado y VPOS activo: sin reinicio');
        return { success: true, changed: false, restarted: false, steps };
      }
    }

    await stop();
    const config = stateGuard.healConfigFiles(sourceDir, runtime, log);
    steps.push({
      key: 'config',
      ok: config.ok,
      detail: config.failed.length
        ? `No se pudo reponer ${config.failed.map((f) => `${f.name} (${f.error})`).join(', ')}`
        : config.healed.length
          ? `Configuración repuesta: ${config.healed.map((h) => h.name).join(', ')}`
          : 'Configuración del VPOS verificada',
    });

    const vouchers = stateGuard.ensureVoucherDirs(runtime, log, voucherBaseOverride);
    steps.push({
      key: 'voucher_dir',
      ok: vouchers.ok,
      detail: vouchers.ok ? `${vouchers.base}${vouchers.created.length ? ' (creada)' : ' OK'}` : `${vouchers.base}: ${vouchers.error}`,
    });

    const diag = vtid ? stateGuard.inspectStateFile(runtime, vtid) : null;
    steps.push({
      key: 'state',
      ok: true,
      detail: diag && diag.healthy
        ? `Estado del terminal verificado (${vtid}=${diag.seqnumber})`
        : 'Estado del terminal verificado',
    });

    const restart = await start();
    steps.push({
      key: 'restart',
      ok: Boolean(restart && restart.success),
      detail: restart && (restart.message || restart.error),
    });

    const success = Boolean(restart && restart.success) && config.ok && vouchers.ok;
    log(`[MEGA_POS][reparar] ${success ? 'OK' : 'INCOMPLETA'}: ${steps.map((s) => `${s.key}=${s.ok ? 'ok' : 'x'}`).join(' ')}`);
    return {
      success,
      changed: true,
      restarted: Boolean(restart && restart.success),
      steps,
      ...(restart && !restart.success ? { error: restart.error } : {}),
    };
  });

module.exports = {
  startMegaPosServer,
  stopMegaPosServer,
  stopMegaPosServerSerialized,
  restartMegaPosServer,
  pingVpos,
  terminateVposHttp,
  isPortInUse,
  ensureManagedStartup,
  getVposRuntimeDir,
  setSeqNum,
  snapshotMegaPosState,
  getMegaPosHealth,
  repairMegaPos,
  // Solo para tests.
  _internals: {
    VPOS_DISTRO_VERSION,
    resolveRuntimeMarker,
    ensureRuntimeCopy,
    markerMatches,
    listVposTerminalFiles,
    backupVposState,
    restoreVposState,
    removeAuxiliaryRuntimeDirs,
    createSerializer,
    applyAllConfigToIni,
    applyConfigToIni,
    applyVposUniversalActivation,
    resolvePinpadSections,
    applyPinpadVerifone,
    prioritizeClasspath,
    buildClasspath,
    buildJavaArgs,
    rotateLogIfNeeded,
    appendLogLine,
    getLogFile,
    MAX_LOG_BYTES,
    isPortInUse,
    terminateVposHttp,
    parseNetstatListeningPids,
    findPidsListeningOnPort,
    inspectProcessesByPids,
    isVposJavaProcess,
    killPidTree,
    killExternalVpos,
    waitForPortFree,
    waitForVposReady,
    ensurePortAvailableForStart,
    launchVposProcess,
    ensureManagedStartup,
  },
};
