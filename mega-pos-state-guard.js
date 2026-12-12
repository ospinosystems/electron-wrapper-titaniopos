/**
 * Verificación de estado de terminal VPOS (solo lectura), mantenimiento de
 * archivos base de `conf/` y verificación de directorios de salida (`C:\voucher`, `C:\timer`).
 *
 * Alcance:
 * 1. `conf/<VTID>/<VTID>.ini` y `<VTID>.ini_copia` son gestionados por el
 *    componente VPOS de Megasoft. Este módulo solo los inspecciona en lectura
 *    para telemetría de estado en caja.
 * 2. `C:\voucher\{vouchers,archivosControl,logs}` y `C:\timer`: se aseguran
 *    y validan en escritura antes de iniciar el servicio.
 * 3. Archivos base de `conf/` (`vposconf.ini`, `vposuniversal.ini`, etc.):
 *    si alguno falta o no es legible, `healConfigFiles` lo repone desde la
 *    distribución empaquetada conservando hasta 3 copias `.bak-<fecha>`.
 *
 * Todas las comprobaciones son best-effort y no bloquean el arranque.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_VOUCHER_BASE = 'C:\\voucher';
const DEFAULT_TIMER_DIR = 'C:\\timer';
const VOUCHER_SUBDIRS = ['vouchers', 'archivosControl', 'logs'];
const CONFIG_BAK_KEEP = 3;

/**
 * Archivos base de `conf/` requeridos por el VPOS con sus secciones obligatorias.
 * Cualquier otro archivo regular de `conf/` de la distribución se verifica por
 * existencia, tamaño > 0 y ausencia de bytes nulos.
 */
const CONFIG_REQUIRED_SECTIONS = {
  'vposconf.ini': ['server', 'vtid', 'path', 'SeqNum'],
  'vposuniversal.ini': ['COMPRA_MEDIOS_PAGO'],
};

const noop = () => {};
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Estado por terminal (solo lectura) ─────────────────────────────────────

const stateFilePath = (runtime, vtid) => path.join(runtime, 'conf', vtid, `${vtid}.ini`);
const vtidStatePath = stateFilePath;

/**
 * Interpreta las secciones principales de `<VTID>.ini` (VPOS 3.16.0):
 *   - `[multiempresa] <VTID>=<N>`: secuencia activa del terminal.
 *   - `[<VTID>] seqnumber=`: referencia de reverso/advice pendiente.
 */
const parseState = (text, vtid) => {
  const lines = String(text || '').split(/\r?\n/);
  const vtidLower = String(vtid || '').toLowerCase();
  const vtidKeyRe = vtid ? new RegExp(`^\\s*${escapeRegex(vtid)}\\s*=\\s*(.*)$`, 'i') : null;
  let section = null;
  let hasMultiempresa = false;
  let hasCounterKey = false;
  let counter = null;
  let hasSection = false;
  let hasSeqKey = false;
  let pendingSeqnumber = null;
  for (const line of lines) {
    const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      if (section === 'multiempresa') hasMultiempresa = true;
      if (vtidLower && section === vtidLower) hasSection = true;
      continue;
    }
    if (section === 'multiempresa' && vtidKeyRe) {
      const kv = line.match(vtidKeyRe);
      if (kv) { hasCounterKey = true; counter = kv[1].trim(); }
    } else if (vtidLower && section === vtidLower) {
      const kv = line.match(/^\s*seqnumber\s*=\s*(.*)$/i);
      if (kv) { hasSeqKey = true; pendingSeqnumber = kv[1].trim(); }
    }
  }
  return {
    hasMultiempresa,
    hasCounterKey,
    hasSection,
    hasSeqKey,
    seqnumber: counter,
    pendingSeqnumber,
  };
};

/** Convierte una secuencia numérica a entero >= 0, o null si no es numérica. */
const seqOf = (value) => (/^\d+$/.test(String(value ?? '').trim()) ? parseInt(String(value).trim(), 10) : null);

/**
 * Lectura de diagnóstico del archivo de estado del terminal:
 * válido = existe, tiene contenido sin bytes nulos, incluye `[multiempresa]` con
 * `<VTID>=<entero >= 1>` y contiene la sección `[<VTID>]`.
 */
const inspectStateFile = (runtime, vtid) => {
  const file = stateFilePath(runtime, vtid);
  const out = {
    path: file,
    exists: false,
    size: 0,
    hasMultiempresa: false,
    hasCounterKey: false,
    hasSection: false,
    hasSeqKey: false,
    seqnumber: null,
    pendingSeqnumber: null,
    healthy: false,
    reason: 'missing',
    mtime: null,
  };
  if (!vtid) return { ...out, reason: 'no-vtid' };
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return out; }
  out.exists = true;
  out.size = stat.size;
  out.mtime = stat.mtimeMs;
  if (!stat.size) return { ...out, reason: 'empty' };
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return { ...out, reason: `unreadable: ${e.message}` }; }
  if (buf.includes(0)) return { ...out, reason: 'nulls' };
  const parsed = parseState(buf.toString('latin1'), vtid);
  Object.assign(out, parsed);
  if (!parsed.hasMultiempresa) return { ...out, reason: 'no-multiempresa' };
  if (!parsed.hasCounterKey) return { ...out, reason: 'no-counter' };
  if (!parsed.hasSection) return { ...out, reason: 'no-section' };
  const n = seqOf(parsed.seqnumber);
  if (n === null) return { ...out, reason: 'empty-seqnum' };
  if (n < 1) return { ...out, reason: 'zero-seqnum' };
  return { ...out, healthy: true, reason: null };
};

/**
 * Lectura de diagnóstico previa al arranque del servicio Java: consulta
 * `<VTID>.ini` en modo solo lectura y registra su estado en el log.
 */
const guardStateOnStart = (runtimeDir, vtid, log = noop) => {
  if (!vtid) return { restored: false, snapshot: null, state: null, action: 'none', error: null };
  const state = inspectStateFile(runtimeDir, vtid);
  if (state.healthy) {
    log(`[MEGA_POS][estado] terminal ${vtid}: activo (seqnumber=${state.seqnumber})`);
    return { restored: false, snapshot: null, state, action: 'healthy', error: null };
  }
  if (state.exists) {
    log(`[MEGA_POS][estado] terminal ${vtid}: ${state.reason} (gestionado por VPOS)`);
    return { restored: false, snapshot: null, state, action: 'unhealthy', error: state.reason };
  }
  log(`[MEGA_POS][estado] terminal ${vtid}: sin inicializar (lo genera VPOS en el primer uso)`);
  return { restored: false, snapshot: null, state, action: 'fresh', error: null };
};

// ─── Archivos de configuración base del VPOS (conf/*.ini) ───────────────────

/**
 * Escritura atómica de un archivo de configuración: omite la escritura si el
 * contenido es idéntico; cuando cambia, escribe un temporal, sincroniza y
 * reemplaza por renombrado. Si ocurre un error, retira el archivo temporal.
 * @returns {boolean} true si escribió.
 */
const writeFileSafe = (file, content, encoding = 'utf8') => {
  try {
    if (fs.readFileSync(file, encoding) === content) return false;
  } catch (_) { /* no existe o ilegible: se escribe */ }
  const tmp = `${file}.tmp-${process.pid}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, content, encoding);
      try { fs.fsyncSync(fd); } catch (_) { /* FS sin fsync: se continúa */ }
    } finally {
      fs.closeSync(fd);
      fd = undefined;
    }
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
};

/**
 * Verifica que un archivo de configuración exista, tenga contenido sin bytes
 * nulos y contenga las secciones requeridas.
 */
const inspectConfigFile = (file, requiredSections = []) => {
  const out = { path: file, exists: false, size: 0, nulls: 0, missingSections: [], healthy: false, reason: 'missing' };
  let buf;
  try { buf = fs.readFileSync(file); } catch (_) { return out; }
  out.exists = true;
  out.size = buf.length;
  if (!buf.length) return { ...out, reason: 'empty' };
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0) out.nulls++;
  if (out.nulls) return { ...out, reason: 'nulls' };
  if (requiredSections.length) {
    const text = buf.toString('latin1');
    out.missingSections = requiredSections.filter(
      (s) => !new RegExp(`^\\s*\\[${s.replace(/[-[\]]/g, '\\$&')}\\]\\s*$`, 'im').test(text),
    );
    if (out.missingSections.length) return { ...out, reason: 'no-sections' };
  }
  return { ...out, healthy: true, reason: null };
};

/** Archivos regulares directamente en `conf/` de la distribución (ini, xml, properties). */
const listDistroConfFiles = (source) => {
  try {
    return fs.readdirSync(path.join(source, 'conf'), { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
  } catch (_) { return []; }
};

/** Conserva como máximo CONFIG_BAK_KEEP copias de respaldo al reinicializar un archivo de configuración ilegible. */
const pruneConfigBackups = (dir, name) => {
  try {
    const old = fs.readdirSync(dir).filter((n) => n.startsWith(`${name}.bak-`)).sort();
    for (const n of old.slice(0, Math.max(0, old.length - CONFIG_BAK_KEEP))) {
      try { fs.unlinkSync(path.join(dir, n)); } catch (_) {}
    }
  } catch (_) {}
};

/**
 * Repone desde la distribución empaquetada cualquier archivo regular de `conf/`
 * que falte o resulte ilegible en el runtime (no recorre subcarpetas de terminal).
 * Si el archivo existía, conserva respaldo como `.bak-<fecha>` (máximo CONFIG_BAK_KEEP).
 * @returns {{ok: boolean, healed: {name: string, reason: string}[], failed: {name: string, reason: string, error: string}[]}}
 */
const healConfigFiles = (source, runtime, log = noop) => {
  const healed = [];
  const failed = [];
  const confDir = path.join(runtime, 'conf');
  for (const name of listDistroConfFiles(source)) {
    const file = path.join(confDir, name);
    const state = inspectConfigFile(file, CONFIG_REQUIRED_SECTIONS[name] || []);
    if (state.healthy) continue;
    const from = path.join(source, 'conf', name);
    if (!inspectConfigFile(from, CONFIG_REQUIRED_SECTIONS[name] || []).healthy) continue;
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(confDir, { recursive: true });
      if (state.exists) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        try { fs.renameSync(file, `${file}.bak-${stamp}`); } catch (_) { fs.rmSync(file, { force: true }); }
        pruneConfigBackups(confDir, name);
      }
      fs.copyFileSync(from, tmp);
      fs.renameSync(tmp, file);
      healed.push({ name, reason: state.reason });
      log(`[MEGA_POS][config] ${name} reinicializado desde la distribución (${state.reason}${state.nulls ? `, ${state.nulls} bytes nulos de ${state.size}` : ''})`);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      failed.push({ name, reason: state.reason, error: e.message });
      log(`[MEGA_POS][config] no se pudo reponer ${name} (${state.reason}): ${e.message}`);
    }
  }
  return { ok: failed.length === 0, healed, failed };
};

/** Diagnóstico de los archivos con secciones obligatorias para el chequeo de caja. */
const inspectConfigFiles = (runtime) =>
  Object.entries(CONFIG_REQUIRED_SECTIONS).map(([name, sections]) => {
    const s = inspectConfigFile(path.join(runtime, 'conf', name), sections);
    return { name, exists: s.exists, size: s.size, nulls: s.nulls, missingSections: s.missingSections, healthy: s.healthy, reason: s.reason };
  });

// ─── Carpeta de resultados (vouchers / archivos de control / logs) ──────────

/** `[path] path=` de vposconf.ini; por defecto C:\voucher (o TITANIOPOS_VPOS_VOUCHER_DIR). */
const resolveVoucherBase = (runtime) => {
  const env = process.env.TITANIOPOS_VPOS_VOUCHER_DIR;
  if (env) return env.replace(/[\\/]+$/, '');
  try {
    const ini = fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'latin1');
    const m = ini.match(/\[path\][^[]*?^\s*path\s*=\s*([^\r\n]+)/im);
    const p = m ? m[1].trim() : '';
    if (p) return p.replace(/[\\/]+$/, '');
  } catch (_) {}
  return DEFAULT_VOUCHER_BASE;
};

/** `[path] pathtimer=` de vposconf.ini; por defecto C:\timer. */
const resolveTimerDir = (runtime) => {
  try {
    const ini = fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'latin1');
    const m = ini.match(/\[path\][^[]*?^\s*pathtimer\s*=\s*([^\r\n]+)/im);
    const p = m ? m[1].trim() : '';
    if (p) return p.replace(/[\\/]+$/, '');
  } catch (_) {}
  return DEFAULT_TIMER_DIR;
};

const probeWritable = (dir) => {
  const probe = path.join(dir, `.titaniopos-write-${process.pid}`);
  fs.writeFileSync(probe, 'ok', 'utf8');
  fs.unlinkSync(probe);
};

/**
 * Crea la carpeta base y sus subcarpetas si faltan y verifica escritura.
 * @returns {{ok: boolean, base: string, created: string[], error?: string}}
 */
const ensureVoucherDirs = (runtime, log = noop, baseOverride) => {
  const base = baseOverride || resolveVoucherBase(runtime);
  const created = [];
  try {
    for (const dir of [base, ...VOUCHER_SUBDIRS.map((s) => path.join(base, s))]) {
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); created.push(dir); }
    }
    probeWritable(base);
    probeWritable(path.join(base, 'logs'));
    if (!baseOverride) {
      try {
        const timer = resolveTimerDir(runtime);
        if (!fs.existsSync(timer)) { fs.mkdirSync(timer, { recursive: true }); created.push(timer); }
      } catch (e) {
        log(`[MEGA_POS][vouchers] no se pudo crear la carpeta de timers: ${e.message}`);
      }
    }
    if (created.length) log(`[MEGA_POS][vouchers] carpetas creadas: ${created.join(', ')}`);
    return { ok: true, base, created };
  } catch (e) {
    log(`[MEGA_POS][vouchers] ${base} no está disponible para escribir: ${e.message}`);
    return { ok: false, base, created, error: e.message };
  }
};

/** Diagnóstico de solo lectura de directorios de salida (incluye verificación de escritura). */
const inspectVoucherDirs = (runtime, baseOverride) => {
  const base = baseOverride || resolveVoucherBase(runtime);
  const out = { base, exists: fs.existsSync(base), writable: false, missing: [], error: null };
  for (const s of VOUCHER_SUBDIRS) if (!fs.existsSync(path.join(base, s))) out.missing.push(s);
  if (out.exists) {
    try {
      probeWritable(base);
      const logsDir = path.join(base, 'logs');
      if (fs.existsSync(logsDir)) probeWritable(logsDir);
      out.writable = true;
    } catch (e) { out.error = e.message; }
  }
  return out;
};

module.exports = {
  seqOf,
  stateFilePath,
  vtidStatePath,
  parseState,
  inspectStateFile,
  guardStateOnStart,
  resolveVoucherBase,
  resolveTimerDir,
  ensureVoucherDirs,
  inspectVoucherDirs,
  writeFileSafe,
  inspectConfigFile,
  inspectConfigFiles,
  healConfigFiles,
  CONFIG_REQUIRED_SECTIONS,
  VOUCHER_SUBDIRS,
};
