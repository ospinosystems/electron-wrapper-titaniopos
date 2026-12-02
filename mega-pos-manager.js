/**
 * Gestor del componente Megasoft VPOS RESTService (Smart POS).
 *
 * Arranca/detiene el servicio Java que expone http://localhost:8085/vpos/...
 * usando el JRE embebido que viene en la distribución de Megasoft.
 *
 * La distribución se empaqueta como recurso externo (extraResources `vpos-rest/`,
 * ver package.json). En producción ese recurso vive en `resourcesPath` (Program
 * Files, SOLO LECTURA), por eso se copia UNA VEZ a una carpeta escribible en
 * userData y se ejecuta desde allí — así podemos reescribir conf/vposconf.ini
 * con los parámetros por tienda (Merchant Server host/port, vtid/afiliación)
 * antes de arrancar. Mismo principio de "runtime dir" que el servidor fiscal.
 *
 * Toda la operación es desde Electron: no hay .bat ni instalación manual.
 */

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');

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

const { readSettings, normalizeMegaPos, resolveMegaPosChannels } = require('./titaniopos-settings-file');
const stateGuard = require('./mega-pos-state-guard');

const LOG_FILE = path.join(os.homedir(), 'titaniopos-mega-pos.log');
const logToFile = (msg) => {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch (_) { /* noop */ }
};
const log = (...a) => { const m = a.join(' '); console.log(m); logToFile(m); };
const logErr = (...a) => { const m = a.join(' '); console.error(m); logToFile('[ERROR] ' + m); };

const VPOS_PORT = 8085;
const MAIN_CLASS = 've.com.megasoft.vpos.service.VposWebService';

let vposProcess = null;
let isRunning = false;
/** Terminal que está corriendo (runtime + vtid) y su vigilante de estado. */
let activeGuard = null; // { runtime, vtid, watcher }
let lastStartGuard = null; // resultado de guardStateOnStart / ensureVoucherDirs del último arranque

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

/**
 * Copia la distribución a la carpeta escribible si falta o si cambió la
 * versión del propio VPOS empaquetado (p.ej. 3.15.10 -> 3.16.0). Copia única
 * de ~270MB en la primera ejecución.
 *
 * El marcador `.installed-version` guarda SOLO la versión de la distro
 * (`vpos-3.16.0`). Antes incluía la versión de la app (`1.0.246:vpos-3.16.0`),
 * así que cada release de Electron (casi a diario) borraba el runtime entero…
 * y con él el estado que el VPOS escribe por terminal en `conf/<VTID>/`
 * (consecutivo `seqnumber`, advices pendientes). Esa era la causa del
 * "EB - FALTA ARCHIVO DE CONFIGURACION (SEQNUM)" y de los "SeqNum ya existe en
 * Batch" tras actualizar la app. Un marcador viejo con el sufijo `:vpos-X`
 * sigue valiendo para no forzar una recopia más en el upgrade.
 *
 * Cuando SÍ hay que recopiar, el estado por VTID se respalda antes del borrado
 * y se restaura después (ver `backupVposState`/`restoreVposState`).
 *
 * La copia corre en un proceso HIJO (Electron en modo Node), no en el main:
 * `fs.rmSync` + `fs.cpSync` de ~270MB bloqueaban el hilo principal minutos en
 * el arranque (se llama desde `whenReady`), con la ventana ya abierta y sin
 * responder. Ese congelamiento era lo que empujaba a cerrar la caja a lo bruto
 * —y si el catálogo estaba bajando, el arranque siguiente lo re-descargaba
 * entero. Si el hijo no se puede lanzar, se cae al camino síncrono anterior
 * antes que dejar el VPOS sin runtime.
 */
// Los parámetros van por env, no por argv: con `-e` el primer argumento
// posicional se consume como nombre del script y `argv` queda corrido.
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
 * Estado que el VPOS genera en tiempo de ejecución y que NO viene en la distro:
 * todo subdirectorio de `conf/` que no exista en la distro empaquetada (el VPOS
 * crea `conf/<VTID>/<VTID>.ini` con el consecutivo y los advices pendientes).
 * Se respalda en una carpeta hermana del runtime y se restaura tras la copia.
 * Nunca lanza: si no se puede respaldar, se avisa en el log y se sigue (es el
 * comportamiento anterior, no uno peor).
 */
const stateBackupDir = (runtime) => `${runtime}.state-bak`;

const listVposStateDirs = (source, runtime) => {
  // Rutas relativas a conf/ que NO existen en la distro: una carpeta entera
  // (conf/<VTID>/) o un archivo suelto dentro de una carpeta que sí viene en
  // la distro (p.ej. algo que el pinpad deje en conf/verifone/). Se recorre en
  // profundidad; una carpeta ajena a la distro se toma completa sin bajar más.
  const confDir = path.join(runtime, 'conf');
  const srcConf = path.join(source, 'conf');
  const out = [];
  const walk = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(confDir, rel), { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const childRel = rel ? path.join(rel, e.name) : e.name;
      const inDistro = fs.existsSync(path.join(srcConf, childRel));
      if (e.isDirectory()) {
        if (inDistro) walk(childRel); else out.push(childRel);
      } else if (e.isFile() && !inDistro) {
        out.push(childRel);
      }
    }
  };
  walk('');
  return out;
};

const backupVposState = (source, runtime) => {
  const bak = stateBackupDir(runtime);
  try {
    const dirs = listVposStateDirs(source, runtime);
    fs.rmSync(bak, { recursive: true, force: true });
    if (!dirs.length) return [];
    fs.mkdirSync(bak, { recursive: true });
    for (const d of dirs) {
      fs.mkdirSync(path.dirname(path.join(bak, d)), { recursive: true });
      fs.cpSync(path.join(runtime, 'conf', d), path.join(bak, d), { recursive: true });
    }
    log(`[MEGA_POS] Estado del VPOS respaldado (${dirs.join(', ')}) en ${bak}`);
    return dirs;
  } catch (e) {
    logErr('[MEGA_POS] No se pudo respaldar el estado del VPOS:', e.message);
    return [];
  }
};

const restoreVposState = (runtime, dirs) => {
  const bak = stateBackupDir(runtime);
  if (!dirs.length) return;
  try {
    for (const d of dirs) {
      const from = path.join(bak, d);
      if (!fs.existsSync(from)) continue;
      const to = path.join(runtime, 'conf', d);
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
    }
    log(`[MEGA_POS] Estado del VPOS restaurado (${dirs.join(', ')})`);
    fs.rmSync(bak, { recursive: true, force: true });
  } catch (e) {
    // El respaldo se deja en disco para recuperarlo a mano.
    logErr(`[MEGA_POS] No se pudo restaurar el estado del VPOS (queda en ${bak}):`, e.message);
  }
};

/** El marcador vale si es exactamente `vpos-X` o el formato viejo `app:vpos-X`. */
const markerMatches = (markerText, version) => {
  const m = String(markerText || '').trim();
  return m === version || m.endsWith(`:${version}`);
};

const ensureRuntimeCopy = async (app) => {
  const source = getVposSourceDir();
  const runtime = getVposRuntimeDir(app);
  const version = `vpos-${readDistroVersion(source)}`;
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
    // Borrar la copia anterior COMPLETA antes de copiar: cpSync sobre un
    // runtime viejo mezcla distros (p.ej. jre/lib/ext de Java 8 sobrevivía
    // al upgrade a Java 21 y la JVM abortaba con "extensions mechanism no
    // longer supported"). El estado por VTID se salva aparte.
    const stateDirs = backupVposState(source, runtime);
    log(`[MEGA_POS] Copiando distribución VPOS a ${runtime} (una vez, en segundo plano)...`);
    try {
      await copyRuntimeInChild(source, runtime, version);
    } catch (e) {
      logErr('[MEGA_POS] Copia en proceso hijo falló, se usa la copia directa:', e.message);
      copyRuntimeSync(source, runtime, version, marker);
    }
    restoreVposState(runtime, stateDirs);
    log('[MEGA_POS] Copia completa.');
  }
  return runtime;
};

const getJavaExe = (dir) => {
  const candidates = [
    path.join(dir, 'jre', 'bin', 'java.exe'),
    path.join(dir, 'jre', 'bin', 'javaw.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
};

const buildClasspath = (dir) => {
  const fromFile = path.join(dir, 'classpathRest.txt');
  if (fs.existsSync(fromFile)) {
    try {
      const raw = fs.readFileSync(fromFile, 'utf8').trim();
      return raw
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => path.resolve(dir, p.replace(/^\.[\\/]/, '')))
        .join(path.delimiter);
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
  return jars.join(path.delimiter);
};

/**
 * Reescribe vposconf.ini con la config por tienda. Reemplaza SOLO las claves
 * dentro de su sección correcta:
 *   [server] host/port, [SSL] active y [vtid] vtid/id
 * Conserva el resto del archivo intacto. Si no hay config, no toca nada.
 */
const applyConfigToIni = (runtimeDir, cfg) => {
  if (!cfg) {
    log('[MEGA_POS] Sin config megaPos; se usa vposconf.ini tal cual.');
    return;
  }
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) {
    logErr('[MEGA_POS] vposconf.ini no encontrado en', iniPath);
    return;
  }

  const overrides = {
    server: { host: cfg.serverHost, port: cfg.serverPort },
    // Producción exige SSL (ssl.megasoftve.com:4772); `false` explícito lo apaga.
    ssl: { active: cfg.ssl === false ? '0' : '1' },
    vtid: { vtid: cfg.vtid, id: cfg.id },
  };
  // [vtid] es la identidad de ESTA caja: se escribe tal cual está en el settings,
  // también vacío. Antes "vacío = no tocar", y borrar el VTID en la pantalla
  // dejaba el ini con el VTID anterior (la caja seguía transaccionando con el
  // terminal de otra). Host/puerto nunca llegan vacíos (normalizeMegaPos).
  const writeEvenIfEmpty = { vtid: true };
  if (!String(cfg.vtid || '').trim()) log('[MEGA_POS] Aviso: VTID vacío en el settings; el ini queda sin terminal.');

  const lines = fs.readFileSync(iniPath, 'utf8').split(/\r?\n/);
  let section = null;
  const out = lines.map((line) => {
    const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sec) { section = sec[1].trim().toLowerCase(); return line; }
    if (section && overrides[section]) {
      const kv = line.match(/^(\s*)([A-Za-z0-9_]+)\s*=.*$/);
      if (kv) {
        const key = kv[2];
        if (key in overrides[section]) {
          const val = overrides[section][key];
          // Solo sobreescribimos si tenemos un valor; vacío = no tocar
          // (salvo las secciones de identidad, que siempre reflejan el settings).
          if (val !== undefined && val !== null && (String(val) !== '' || writeEvenIfEmpty[section])) {
            return `${kv[1]}${key}=${val == null ? '' : val}`;
          }
        }
      }
    }
    return line;
  });

  if (stateGuard.writeFileSafe(iniPath, out.join('\n'), 'utf8')) {
    log('[MEGA_POS] vposconf.ini actualizado con config de la tienda.');
  }
};

/**
 * Fija el número de secuencia de transacciones en [SeqNum] seqnum del
 * vposconf.ini de la copia runtime. `seqnum` es el consecutivo que el terminal
 * usa para numerar cada transacción (manual MAIO-VPOSJ: "Consecutivo empleado
 * para asignar el número de secuencia de las transacciones para el terminal";
 * default 1, máximo `limite`=99999999). Operación de SOPORTE: se usa para
 * realinear la secuencia local con la del Merchant cuando se desincroniza.
 *
 * Escribe SOLO la copia runtime (la que lee el VPOS); requiere reiniciar el
 * servicio para que tome efecto. No se persiste en el settings de la app: es un
 * ajuste puntual — de ahí en adelante el propio VPOS incrementa el consecutivo.
 *
 * @returns {{success: boolean, previous?: string|null, next?: number, error?: string}}
 */
const MAX_SEQNUM = 99999999; // [SeqNum] limite (manual MAIO-VPOSJ)
const setSeqNum = async (runtimeDir, value, vtidOverride = null) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_SEQNUM) {
    return { success: false, error: `El número de secuencia debe ser un entero entre 1 y ${MAX_SEQNUM}.` };
  }
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) {
    return { success: false, error: `vposconf.ini no encontrado en ${iniPath}. Reinicia el servicio primero para generar la copia runtime.` };
  }
  try {
    const lines = fs.readFileSync(iniPath, 'utf8').split(/\r?\n/);
    let section = null;
    let found = false;
    let previous = null;
    let iniVtid = '';
    const out = lines.map((line) => {
      const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (sec) { section = sec[1].trim().toLowerCase(); return line; }
      if (section === 'seqnum') {
        const kv = line.match(/^(\s*)seqnum\s*=\s*(.*)$/i);
        if (kv) { previous = kv[2].trim(); found = true; return `${kv[1]}seqnum=${n}`; }
      } else if (section === 'vtid') {
        const kv = line.match(/^\s*vtid\s*=\s*(.*)$/i);
        if (kv) iniVtid = kv[1].trim();
      }
      return line;
    });
    if (!found) {
      return { success: false, error: 'No se encontró la clave seqnum en la sección [SeqNum] del vposconf.ini.' };
    }
    stateGuard.writeFileSafe(iniPath, out.join('\n'), 'utf8');
    log(`[MEGA_POS] vposconf.ini: [SeqNum] seqnum ${previous} -> ${n}`);

    // En VPOS 3.16.0 las transacciones con tarjeta leen `[multiempresa] <VTID>=`
    // en `conf/<VTID>/<VTID>.ini` (y validan MD5 contra `<VTID>.ini_copia`), no
    // `[SeqNum] seqnum` de vposconf.ini. Si hay VTID, actualizamos ambos archivos
    // del terminal deteniendo primero el proceso propio si está activo (async,
    // sin bloquear el hilo principal de Electron).
    const vtid = String(vtidOverride || iniVtid || '').trim();
    let statePrevious = null;
    if (vtid) {
      if (activeGuard && activeGuard.watcher) {
        activeGuard.watcher.stop();
        activeGuard.watcher = null;
      }
      if (vposProcess) {
        const pid = vposProcess.pid;
        vposProcess = null;
        isRunning = false;
        try {
          if (process.platform === 'win32') {
            await execFileAsync('taskkill', ['/pid', String(pid), '/f', '/t'], { windowsHide: true, timeout: 5000 });
          } else {
            process.kill(pid, 'SIGTERM');
          }
        } catch (_) { /* ya terminó */ }
      }
      const rState = stateGuard.setStateSeqnumber(runtimeDir, vtid, n, log);
      if (!rState.ok) {
        return { success: false, error: rState.error || `No se pudo actualizar ${vtid}.ini` };
      }
      statePrevious = rState.previous ?? null;
      stateGuard.snapshotState(runtimeDir, vtid, log);
    }

    return { success: true, previous: statePrevious ?? previous, next: n, vtid: vtid || null };
  } catch (e) {
    logErr('[MEGA_POS] No se pudo fijar seqnum:', e.message);
    return { success: false, error: e.message };
  }
};

/**
 * Activa [COMPRA_MEDIOS_PAGO] activo=1 en vposuniversal.ini (requerido por Megasoft
 * para el ambiente de certificación: "activar con valor 1"). Idempotente: solo
 * toca la clave `activo` dentro de esa sección.
 */
const applyVposUniversalActivation = (runtimeDir) => {
  const iniPath = path.join(runtimeDir, 'conf', 'vposuniversal.ini');
  if (!fs.existsSync(iniPath)) return;
  try {
    const lines = fs.readFileSync(iniPath, 'utf8').split(/\r?\n/);
    let section = null, changed = false;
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
      stateGuard.writeFileSafe(iniPath, out.join('\n'), 'utf8');
      log('[MEGA_POS] vposuniversal.ini: [COMPRA_MEDIOS_PAGO] activo=1');
    }
  } catch (e) {
    logErr('[MEGA_POS] No se pudo activar vposuniversal.ini:', e.message);
  }
};

/**
 * Config del pinpad Verifone validada en Megasoft. Esquema de VPOS 3.16.0:
 * la marca, el tipo de puerto y la encriptación de data sensible ahora viven en
 * [pinpad] (por el soporte multi-marca Verifone/Morefun); el modelo y los
 * comandos siguen en [pinpad-verifone], y el driver serial en
 * [driverComunicacionSerial]. En 3.15.x todo iba en [pinpad-verifone].
 * Por defecto mantiene ENGAGE/DUKPT (comandosNuevos=1, dataSensibleEncriptada=1);
 * cada caja puede ajustarlo (p. ej. Banesco: comandosNuevos=0, TRIPLEDES,
 * dataSensibleEncriptada=0).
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
      puerto: c.pinpadPort,
      comandosNuevos: c.pinpadNewCommands ? '1' : '0',
      tipoPinblock: c.pinpadPinblock,
      dataSensibleEncriptada: encrypt,
      mantenerConexion: c.pinpadKeepConnection ? '1' : '0',
    },
    driverComunicacionSerial: {
      driverComunicacionSerial: c.serialDriver ? '1' : '0',
    },
  };
};
/** Actualiza/inserta claves dentro de una sección exacta del ini (en memoria). */
const upsertIniSection = (lines, sectionName, entries) => {
  const header = new RegExp(`^\\s*\\[${sectionName.replace(/[-[\]]/g, '\\$&')}\\]\\s*$`, 'i');
  let start = -1, end = lines.length;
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
  for (let i = start + 1; i < end; i++) {
    const kv = lines[i].match(/^(\s*)([A-Za-z0-9_]+)\s*=.*$/);
    if (kv && kv[2] in pending) { lines[i] = `${kv[1]}${kv[2]}=${pending[kv[2]]}`; delete pending[kv[2]]; }
  }
  const insert = Object.entries(pending).map(([k, v]) => `${k}=${v}`);
  if (insert.length) lines.splice(end, 0, ...insert);
};
const applyPinpadVerifone = (runtimeDir, cfg) => {
  const iniPath = path.join(runtimeDir, 'conf', 'vposconf.ini');
  if (!fs.existsSync(iniPath)) return;
  try {
    const sections = resolvePinpadSections(cfg);
    const lines = fs.readFileSync(iniPath, 'utf8').split(/\r?\n/);
    for (const [section, entries] of Object.entries(sections)) {
      upsertIniSection(lines, section, entries);
    }
    if (stateGuard.writeFileSafe(iniPath, lines.join('\n'), 'utf8')) {
      const pv = sections['pinpad-verifone'];
      const sd = sections.driverComunicacionSerial;
      log(`[MEGA_POS] vposconf.ini: pinpad aplicado (modelo=${pv.modelo}, puerto=${pv.puerto}, comandosNuevos=${pv.comandosNuevos}, tipoPinblock=${pv.tipoPinblock}, dataSensibleEncriptada=${pv.dataSensibleEncriptada}, driverSerial=${sd.driverComunicacionSerial})`);
    }
  } catch (e) {
    logErr('[MEGA_POS] No se pudo aplicar config del pinpad:', e.message);
  }
};

const pingVpos = () =>
  new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: VPOS_PORT, path: '/vpos/ping', method: 'GET' },
      (res) => {
        res.resume();
        resolve((res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300);
      }
    );
    req.setTimeout(2000, () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });

/**
 * Mata SOLO los procesos Java cuya línea de comando es la del VPOS de Megasoft
 * (clase VposWebService o jar vposrestservice), no cualquier Java de la
 * máquina: antes `taskkill /IM java.exe` se llevaba por delante cualquier otra
 * app Java instalada en la caja.
 */
const killExternalVpos = async (execFn = execFileAsync) => {
  if (process.platform !== 'win32') return;
  try {
    const ps = [
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^javaw?\\.exe$' -and $_.CommandLine -match 'VposWebService|vposrestservice|vpos-rest' }",
      '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; "killed " + $_.ProcessId }',
    ].join(' ');
    const { stdout } = await execFn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 });
    const out = String(stdout || '').trim();
    log('[MEGA_POS] Java del VPOS terminados:', out || '(ninguno encontrado)');
  } catch (e) {
    logErr('[MEGA_POS] No se pudo listar/terminar el VPOS externo:', e.message);
  }
};

const killAllJava = async (execFn = execFileAsync) => {
  if (process.platform !== 'win32') return;
  try {
    try { await execFn('taskkill', ['/F', '/IM', 'javaw.exe'], { windowsHide: true, timeout: 10000 }); } catch (_) {}
    try { await execFn('taskkill', ['/F', '/IM', 'java.exe'], { windowsHide: true, timeout: 10000 }); } catch (_) {}
  } catch (_) { /* noop */ }
};

const startMegaPosServerUnlocked = async (app) => {
  if (isRunning && vposProcess) {
    return { success: true, message: 'VPOS ya está corriendo' };
  }

  // Si hay un VPOS en :8085 que NO arrancamos nosotros (instancia externa o
  // colgada, p.ej. un VposREST.bat manual con config vieja/vacía → error EA),
  // lo matamos para arrancar el NUESTRO con la config correcta de la app.
  // (Antes lo reusábamos a ciegas, lo que provocaba "FALTA VTID".)
  if (await pingVpos()) {
    log('[MEGA_POS] VPOS externo detectado en :8085; se termina para arrancar el de la app.');
    await killExternalVpos();
    // Esperar a que libere el puerto.
    for (let i = 0; i < 10 && (await pingVpos()); i++) {
      await new Promise((r) => setTimeout(r, 400));
    }
    // Si sigue vivo (p.ej. un Java lanzado con otra línea de comando), se cae
    // al barrido anterior: matar todos los java/javaw. Es brusco, pero es el
    // único camino conocido para evitar el "FALTA VTID" de una instancia ajena.
    if (await pingVpos()) {
      logErr('[MEGA_POS] El VPOS externo no soltó :8085; se matan todos los java.exe/javaw.exe.');
      await killAllJava();
      for (let i = 0; i < 10 && (await pingVpos()); i++) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  let runtimeDir;
  try {
    runtimeDir = await ensureRuntimeCopy(app);
    const settings = readSettings(app);
    const cfg = normalizeMegaPos(settings.megaPos);
    // Canal activo (primario/secundario): el ini solo conoce UN host/puerto.
    const channels = resolveMegaPosChannels(cfg);
    cfg.serverHost = channels.effective.host;
    cfg.serverPort = channels.effective.port;
    cfg.ssl = channels.effective.ssl;
    log(`[MEGA_POS] Canal ${channels.active}: ${cfg.serverHost}:${cfg.serverPort} ssl=${cfg.ssl ? 1 : 0}`);
    // El id de [vtid] es el número de caja en la tienda: sale solo del número
    // de caja ya configurado en la app (no se pide aparte en la UI).
    const cajaNum = settings.caja && settings.caja.cashRegisterNumber;
    if (!cfg.id && cajaNum != null && String(cajaNum).trim() !== '') {
      cfg.id = String(cajaNum).trim().padStart(4, '0');
    }
    // Antes de aplicar la config: si un corte de luz dejó vposconf.ini (u otro
    // archivo de conf/) en ceros, se repone desde la distro. Sin esto la app
    // "reescribía" un archivo sin secciones y el VPOS respondía 99 (LA) para
    // siempre.
    const config = stateGuard.healConfigFiles(getVposSourceDir(), runtimeDir, log);
    applyConfigToIni(runtimeDir, cfg);
    applyVposUniversalActivation(runtimeDir);
    applyPinpadVerifone(runtimeDir, cfg);
    // Blindaje contra las otras dos averías que no se curan solas (ver
    // mega-pos-state-guard.js): la carpeta de resultados (99/LA) y el archivo
    // de estado del terminal (EB). Nunca impiden el arranque.
    const vouchers = stateGuard.ensureVoucherDirs(runtimeDir, log);
    const guard = stateGuard.guardStateOnStart(runtimeDir, String(cfg.vtid || '').trim(), log);
    lastStartGuard = { at: new Date().toISOString(), config, vouchers, guard: { action: guard.action, error: guard.error || null } };
    if (guard.action !== 'none' && guard.action !== 'snapshot') {
      log(`[MEGA_POS][estado] arranque: ${guard.action}${guard.error ? ` (${guard.error})` : ''}`);
    }
    if (activeGuard && activeGuard.watcher) activeGuard.watcher.stop();
    activeGuard = { runtime: runtimeDir, vtid: String(cfg.vtid || '').trim(), watcher: null };
  } catch (e) {
    logErr('[MEGA_POS] Preparación falló:', e.message);
    return { success: false, error: e.message };
  }

  const javaExe = getJavaExe(runtimeDir);
  const classpath = buildClasspath(runtimeDir);
  log('[MEGA_POS] javaExe:', javaExe, '| cwd:', runtimeDir);

  return new Promise((resolve) => {
    try {
      vposProcess = spawn(javaExe, ['-classpath', classpath, MAIN_CLASS], {
        cwd: runtimeDir, // crítico: el VPOS resuelve conf/ relativo al cwd
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      vposProcess.stdout.on('data', (d) => log('[VPOS]', d.toString().trim()));
      vposProcess.stderr.on('data', (d) => logErr('[VPOS]', d.toString().trim()));

      vposProcess.on('error', (err) => {
        logErr('[MEGA_POS] Process error:', err);
        isRunning = false;
        vposProcess = null;
      });
      vposProcess.on('close', (code) => {
        log('[MEGA_POS] VPOS cerrado con código', code);
        isRunning = false;
        vposProcess = null;
      });

      let checks = 0;
      const maxChecks = 60; // ~30s
      const timer = setInterval(async () => {
        checks++;
        if (await pingVpos()) {
          clearInterval(timer);
          isRunning = true;
          log('[MEGA_POS] VPOS RESTService listo en :8085');
          if (activeGuard && activeGuard.vtid && !activeGuard.watcher) {
            activeGuard.watcher = stateGuard.watchState(activeGuard.runtime, activeGuard.vtid, log);
          }
          resolve({ success: true, message: 'VPOS iniciado' });
        } else if (checks >= maxChecks) {
          clearInterval(timer);
          logErr('[MEGA_POS] VPOS no respondió a tiempo');
          resolve({ success: false, error: 'VPOS no respondió a tiempo' });
        }
      }, 500);
    } catch (error) {
      logErr('[MEGA_POS] Falló el arranque:', error);
      resolve({ success: false, error: error.message });
    }
  });
};

const waitForVposDown = async ({ ping = pingVpos, maxAttempts = 12, intervalMs = 400 } = {}) => {
  for (let i = 0; i < maxAttempts; i++) {
    if (!(await ping())) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return !(await ping());
};

const stopMegaPosServer = async (opts = {}) => {
  const ping = opts.ping || pingVpos;
  const killExt = opts.killExternal || killExternalVpos;
  const maxAttempts = opts.maxAttempts ?? 12; // ~4.8s
  const intervalMs = opts.intervalMs ?? 400;

  // Último respaldo del estado del terminal antes de bajar el servicio.
  if (activeGuard && activeGuard.vtid) {
    try { stateGuard.snapshotState(activeGuard.runtime, activeGuard.vtid, log); } catch (_) {}
    if (activeGuard.watcher) { activeGuard.watcher.stop(); activeGuard.watcher = null; }
  }

  // La terminación del proceso propio se dispara SINCRÓNICAMENTE antes del
  // primer await para que llamadores síncronos en main.js (before-quit) no
  // dependan de la resolución de la promesa.
  const proc = vposProcess;
  vposProcess = null;
  isRunning = false;
  let exitPromise = null;
  if (proc) {
    log('[MEGA_POS] Deteniendo VPOS...');
    exitPromise = new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        if (typeof proc.once === 'function') {
          proc.once('close', finish);
          proc.once('exit', finish);
        } else {
          finish();
        }
      } catch (_) { finish(); }
      const t = setTimeout(finish, opts.exitTimeoutMs ?? 3000);
      if (typeof t.unref === 'function') t.unref();
    });
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { shell: true, windowsHide: true });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {
      logErr('[MEGA_POS] Error al detener:', e.message);
    }
  }

  if (exitPromise) await exitPromise;

  // Confirmar que :8085 quedó libre (también cubre un VPOS externo/huérfano
  // cuando vposProcess era null, evitando tocar conf/<VTID>/ con Java vivo).
  try {
    if (await ping()) {
      log('[MEGA_POS] VPOS sigue activo en :8085 tras detener; terminando Java del VPOS...');
      await killExt();
      const down = await waitForVposDown({ ping, maxAttempts, intervalMs });
      if (!down) logErr('[MEGA_POS] VPOS no soltó :8085 dentro del tiempo de espera.');
      return { stopped: down };
    }
  } catch (e) {
    logErr('[MEGA_POS] Error verificando cierre del VPOS:', e.message);
  }
  return { stopped: true };
};

/**
 * Candado: arranques y reinicios se ejecutan de a UNO. Sin esto, el arranque
 * de `whenReady`, `mega-pos-restart`, `mega-pos-config-save` y `mega-pos-task`
 * corrían en paralelo (el log mostraba 4 "VPOS listo" en el mismo milisegundo
 * y dos copias del runtime solapadas); la segunda copia hacía `rmSync` sobre
 * la carpeta que la primera estaba llenando y el estado por VTID quedaba en
 * cero bytes ("Archivo [./conf/<VTID>/<VTID>.ini] existe con longitud 0").
 *
 * - `startMegaPosServer`: si ya hay una operación en curso, se SUMA a ella y
 *   devuelve su mismo resultado (el objetivo —servicio arriba— es el mismo).
 * - `restartMegaPosServer`: siempre se encola detrás de lo que esté corriendo.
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
    /** Se suma a la operación en curso si la hay; si no, encola `fn`. */
    join: (fn) => inFlight || enqueue(fn),
  };
};
const ops = createSerializer();

const startMegaPosServer = (app) => ops.join(() => startMegaPosServerUnlocked(app));

/** Reaplica config y reinicia el servicio (tras guardar config en la UI). */
const restartMegaPosServer = (app) =>
  ops.enqueue(async () => {
    await stopMegaPosServer();
    return startMegaPosServerUnlocked(app);
  });

/** Tras cada transacción: el VPOS acaba de mover el consecutivo, respáldalo ya. */
const snapshotMegaPosState = () => {
  if (!activeGuard || !activeGuard.vtid) return { saved: false, reason: 'sin terminal activo' };
  if (activeGuard.watcher) { activeGuard.watcher.poke(); return { saved: true }; }
  return stateGuard.snapshotState(activeGuard.runtime, activeGuard.vtid, log);
};

const resolveConfiguredVtid = (app) => {
  try { return String(normalizeMegaPos(readSettings(app).megaPos).vtid || '').trim(); } catch (_) { return ''; }
};

/**
 * Salud del Mega POS para el chequeo de caja: archivo de estado del terminal
 * (sano / dañado / sin respaldo), último respaldo y carpeta de resultados.
 * Solo lee; no arranca ni toca nada.
 */
const getMegaPosHealth = (app) => {
  const runtime = getVposRuntimeDir(app);
  const vtid = resolveConfiguredVtid(app);
  const state = vtid ? stateGuard.inspectStateFile(runtime, vtid) : null;
  const snap = vtid ? stateGuard.readSnapshot(runtime, vtid) : null;
  return {
    success: true,
    vtid: vtid || null,
    running: isRunning,
    state,
    snapshot: snap ? { exists: snap.exists, at: snap.at, seqnumber: snap.seqnumber, path: snap.path } : null,
    voucherDir: stateGuard.inspectVoucherDirs(runtime),
    configFiles: stateGuard.inspectConfigFiles(runtime),
    lastStart: lastStartGuard,
  };
};

/**
 * Reparación en un paso (botón de la caja y reintento automático del cobro):
 * carpeta de resultados + restauración del estado si está dañado + reinicio
 * del servicio. Devuelve qué hizo, paso por paso.
 */
const repairMegaPos = (app, opts = {}) =>
  ops.enqueue(async () => {
    // Cura del consecutivo (solo la pide el front tras un EB / X5, con la bandera remota encendida):
    // opts.lastSequence = última aprobada del servidor (null si no hay red o el terminal es compartido).
    const raiseSequence = Boolean(opts && opts.raiseSequence);
    const lastSequence = Number.isInteger(opts && opts.lastSequence) && opts.lastSequence > 0 ? opts.lastSequence : null;
    const runtime = getVposRuntimeDir(app);
    const vtid = resolveConfiguredVtid(app);
    const steps = [];
    let plan = null;
    if (raiseSequence && vtid) {
      plan = stateGuard.planSequenceHeal(runtime, vtid, lastSequence);
      if (!plan.needed) {
        // Nada local que arreglar: no se baja el VPOS (un pico de X5 del Merchant reiniciaría la flota).
        log(`[MEGA_POS][reparar] consecutivo al día (${plan.current} >= piso ${plan.floor ?? '-'}): sin reinicio`);
        return {
          success: true,
          changed: false,
          restarted: false,
          steps: [{ key: 'sequence', ok: true, detail: `Consecutivo de ${vtid} al día (${plan.current ?? 'vacío'}${plan.floor ? `, piso ${plan.floor}` : ''})` }],
        };
      }
    }
    // Primero se baja el Java y se confirma que soltó :8085: si se editara
    // conf/<VTID>/ con el VPOS vivo, podría pisarlo con lo que tiene en memoria.
    await stopMegaPosServer();
    // Config del VPOS: se informa aquí lo que el arranque de abajo va a
    // encontrar ya repuesto (un vposconf.ini en ceros es la causa real del
    // 99-LA con la carpeta intacta).
    const config = stateGuard.healConfigFiles(getVposSourceDir(), runtime, log);
    steps.push({
      key: 'config',
      ok: config.ok,
      detail: config.failed.length
        ? `No se pudo reponer ${config.failed.map((f) => `${f.name} (${f.error})`).join(', ')}`
        : config.healed.length
          ? `Configuración repuesta: ${config.healed.map((h) => h.name).join(', ')}`
          : 'Configuración del VPOS sana',
    });
    const vouchers = stateGuard.ensureVoucherDirs(runtime, log);
    steps.push({ key: 'voucher_dir', ok: vouchers.ok, detail: vouchers.ok ? `${vouchers.base}${vouchers.created.length ? ' (creada)' : ' OK'}` : `${vouchers.base}: ${vouchers.error}` });
    if (vtid) {
      const floor = plan && plan.raise ? plan.floor : null;
      const before = stateGuard.inspectStateFile(runtime, vtid);
      // Sano Y con su consecutivo real (> 0): no se toca. Roto/ausente se repone desde snapshot.
      if (!stateGuard.stateNeedsRestore(before, stateGuard.readSnapshot(runtime, vtid))) {
        steps.push({ key: 'state', ok: true, detail: `Estado de ${vtid} sano (seqnumber=${before.seqnumber || 'vacío'})` });
      } else {
        const r = stateGuard.restoreState(runtime, vtid, log);
        // Sin archivo y sin respaldo = terminal nuevo: el VPOS lo crea al
        // arrancar (o se crea abajo con `floor`), no es una falla. Dañado sin
        // respaldo tampoco falla si `floor` del servidor permite reconstruirlo.
        const freshTerminal = !r.restored && !before.exists && r.reason === 'no-snapshot';
        const willRebuildWithFloor = !r.restored && Boolean(floor) && r.reason === 'no-snapshot';
        steps.push({
          key: 'state',
          ok: r.restored || freshTerminal || willRebuildWithFloor,
          detail: r.restored
            ? `Estado de ${vtid} restaurado (seqnumber=${r.seqnumber}, respaldo de ${r.at || '?'})`
            : willRebuildWithFloor
              ? `Estado de ${vtid} sin respaldo local: se reconstruye con consecutivo ${floor}`
              : freshTerminal
                ? `Estado de ${vtid} aún no existe (terminal nuevo): lo crea el VPOS al arrancar`
                : `Estado de ${vtid} ${before.reason === 'missing' ? 'no existe' : `dañado (${before.reason})`} y no hay respaldo${r.reason && r.reason !== 'no-snapshot' ? ` (${r.reason})` : ''}`,
        });
      }
      if (floor) {
        // Después de restaurar (o si faltaba): llevar [multiempresa] <VTID>= al piso y sincronizar _copia.
        const now = stateGuard.inspectStateFile(runtime, vtid);
        const current = stateGuard.seqOf(now.seqnumber);
        if (!now.exists || !now.healthy || current === null || current < floor) {
          const r = stateGuard.setStateSeqnumber(runtime, vtid, floor, log);
          steps.push({ key: 'sequence', ok: r.ok, detail: r.ok ? `Consecutivo de ${vtid}: ${r.previous ?? 'vacío'} -> ${r.seqnumber}` : `No se pudo fijar el consecutivo (${r.error})` });
          if (r.ok) stateGuard.snapshotState(runtime, vtid, log);
        }
      }
    } else {
      steps.push({ key: 'state', ok: false, detail: 'Sin VTID configurado' });
    }
    const restart = await startMegaPosServerUnlocked(app);
    steps.push({ key: 'restart', ok: Boolean(restart && restart.success), detail: restart && (restart.message || restart.error) });
    const success = steps.every((s) => s.ok);
    log(`[MEGA_POS][reparar] ${success ? 'OK' : 'INCOMPLETA'}: ${steps.map((s) => `${s.key}=${s.ok ? 'ok' : 'x'}`).join(' ')}`);
    return { success, changed: true, steps, restarted: Boolean(restart && restart.success) };
  });

module.exports = {
  startMegaPosServer,
  stopMegaPosServer,
  restartMegaPosServer,
  pingVpos,
  getVposRuntimeDir,
  setSeqNum,
  snapshotMegaPosState,
  getMegaPosHealth,
  repairMegaPos,
  // Solo para tests.
  _internals: { ensureRuntimeCopy, markerMatches, listVposStateDirs, backupVposState, restoreVposState, createSerializer, applyConfigToIni, waitForVposDown, killExternalVpos, killAllJava, resolvePinpadSections, applyPinpadVerifone },
};
