/**
 * safe-render.js — rescate automático de pantalla en blanco por fallo de GPU/sandbox.
 *
 * POR QUÉ EXISTE (caso real, 09/12/2026): una caja física quedó en pantalla 100 %
 * en blanco incluso tras reinstalar Electron y borrar `%APPDATA%\titaniopos-electron`.
 * El servidor local (`127.0.0.1:3010`) abría normal en Chrome, `--disable-gpu` solo
 * seguía en blanco, y `--disable-gpu --disable-gpu-compositing --no-sandbox` abrió
 * TitanioPOS de inmediato.
 *
 * GARANTÍA CERO-IMPACTO EN CAJAS SANAS:
 *   - Si no existe `Documents\TitanioPOS-Settings\safe-render.json` (ni fallback en
 *     `userData`) y no hay flags CLI/env de modo seguro: NO agrega switches a Chromium,
 *     NO hace `app.relaunch()`, NO escribe en disco (solo `fs.existsSync`, < 0.1 ms).
 *   - El escalado automático SOLO corre durante la ventana de arranque (antes de
 *     `TITANIO_APP_READY`). Un crash tardío horas después JAMÁS degrada una caja sana.
 *
 * NIVELES:
 *   0 = normal (sin archivo)
 *   1 = --disable-gpu + --disable-gpu-compositing (aplicado en el mismo proceso)
 *   2 = --disable-gpu + --disable-gpu-compositing + --no-sandbox (1 relanzamiento
 *       temprano con guard `--titanio-safe-render-relaunch` para impedir bucles)
 */

const fs = require('fs');
const path = require('path');

const SETTINGS_DIR = 'TitanioPOS-Settings';
const STATE_FILENAME = 'safe-render.json';
const RELAUNCH_GUARD_FLAG = '--titanio-safe-render-relaunch';
const RELAUNCH_FLAG_PREFIX = '--titanio-safe-render-';

const LEVEL_1_SWITCHES = ['disable-gpu', 'disable-gpu-compositing'];
const LEVEL_1_FLAGS = ['--disable-gpu', '--disable-gpu-compositing'];
const LEVEL_2_FLAGS = ['--disable-gpu', '--disable-gpu-compositing', '--no-sandbox'];

const MAX_LEVEL = 2;
const MAX_AUTO_ATTEMPTS = 2;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000; // 10 minutos
const GPU_CRASH_THRESHOLD = 2;

function getDefaultElectronApp() {
  try {
    return require('electron').app || null;
  } catch (_) {
    return null;
  }
}

function isTruthyEnv(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function parseEnvOverride(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  if (isTruthyEnv(source.TITANIOPOS_DISABLE_SAFE_RENDER)) {
    return { disabled: true, level: null };
  }
  const raw = source.TITANIOPOS_SAFE_RENDER;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { disabled: false, level: null };
  }
  const trimmed = String(raw).trim();
  if (trimmed === '0') return { disabled: false, level: 0 };
  if (trimmed === '1') return { disabled: false, level: 1 };
  if (trimmed === '2') return { disabled: false, level: 2 };
  return { disabled: false, level: null };
}

function hasArgFlag(argv, flag) {
  if (!Array.isArray(argv)) return false;
  const target = String(flag).toLowerCase();
  return argv.some((arg) => typeof arg === 'string' && arg.toLowerCase() === target);
}

function parseCliFlags(argv = process.argv) {
  const list = Array.isArray(argv) ? argv : [];
  const hasDisableGpu = hasArgFlag(list, '--disable-gpu');
  const hasDisableGpuCompositing = hasArgFlag(list, '--disable-gpu-compositing');
  const hasNoSandbox = hasArgFlag(list, '--no-sandbox');
  const hasRelaunchGuard = hasArgFlag(list, RELAUNCH_GUARD_FLAG);

  // Nivel efectivo por flags presentes en este proceso.
  let activeFlagLevel = 0;
  if (hasNoSandbox) activeFlagLevel = 2;
  else if (hasDisableGpuCompositing) activeFlagLevel = 1;

  // Flags manuales de soporte (acceso directo): solo cuentan si NO vienen de
  // nuestro propio relanzamiento automático.
  const manualCliLevel = hasRelaunchGuard ? 0 : activeFlagLevel;

  return {
    hasDisableGpu,
    hasDisableGpuCompositing,
    hasNoSandbox,
    hasRelaunchGuard,
    activeFlagLevel,
    manualCliLevel,
  };
}

function isSafeRenderManagedArg(arg) {
  if (typeof arg !== 'string') return false;
  const lower = arg.toLowerCase();
  return (
    lower === '--disable-gpu' ||
    lower === '--disable-gpu-compositing' ||
    lower === '--no-sandbox' ||
    lower === RELAUNCH_GUARD_FLAG ||
    lower.startsWith(RELAUNCH_FLAG_PREFIX)
  );
}

/**
 * Construye `args` para `app.relaunch({ args })` sin `argv[0]` (ejecutable),
 * sin duplicar flags de safe-render y preservando el entrypoint (`.`) en dev.
 */
function buildRelaunchArgs(argv, targetLevel) {
  const list = Array.isArray(argv) ? argv : [];
  const rawRest = list.slice(1);
  const cleanArgs = [];

  for (let i = 0; i < rawRest.length; i++) {
    const item = rawRest[i];
    if (typeof item !== 'string') continue;
    if (isSafeRenderManagedArg(item)) continue;
    cleanArgs.push(item);
  }

  const levelFlags = targetLevel >= 2 ? LEVEL_2_FLAGS : targetLevel === 1 ? LEVEL_1_FLAGS : [];
  return [...cleanArgs, ...levelFlags, RELAUNCH_GUARD_FLAG];
}

function isAppHttpUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return true;
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const lvl = Number.parseInt(raw.level, 10);
  if (lvl !== 0 && lvl !== 1 && lvl !== 2) return null;

  const attempts = Number.parseInt(raw.autoAttempts, 10);
  return {
    level: lvl,
    confirmed: Boolean(raw.confirmed),
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    source: raw.source === 'cli' ? 'cli' : 'auto',
    autoAttempts: Number.isFinite(attempts) && attempts > 0 ? attempts : 0,
    lastAttemptAt: typeof raw.lastAttemptAt === 'string' && raw.lastAttemptAt ? raw.lastAttemptAt : null,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
    appVersion: typeof raw.appVersion === 'string' ? raw.appVersion : '',
  };
}

function writeJsonDurable(fsMod, filePath, obj) {
  const dir = path.dirname(filePath);
  fsMod.mkdirSync(dir, { recursive: true });
  const json = `${JSON.stringify(obj, null, 2)}\n`;
  const tmp = `${filePath}.${process.pid}.tmp`;
  let fd;
  try {
    fd = fsMod.openSync(tmp, 'w');
    try {
      fsMod.writeSync(fd, json, 0, 'utf8');
      if (typeof fsMod.fsyncSync === 'function') {
        try { fsMod.fsyncSync(fd); } catch (_) {}
      }
    } finally {
      fsMod.closeSync(fd);
    }
    fsMod.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fsMod.existsSync(tmp)) fsMod.unlinkSync(tmp);
    } catch (_) {}
    throw err;
  }
}

function createSafeRender(options = {}) {
  const fsMod = options.fs || fs;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const getApp = () => (options.app !== undefined ? options.app : getDefaultElectronApp());
  const getArgv = () => (options.argv !== undefined ? options.argv : process.argv);
  const getEnv = () => (options.env !== undefined ? options.env : process.env);
  const getDefaultApp = () => (options.defaultApp !== undefined ? Boolean(options.defaultApp) : Boolean(process.defaultApp));

  let beforeRelaunchHook = typeof options.onBeforeRelaunch === 'function' ? options.onBeforeRelaunch : null;
  let logFilePath = null;

  // Estado de sesión en memoria
  let initialized = false;
  let disabled = false;
  let envOverrideLevel = null;
  let cliInfo = parseCliFlags([]);
  let persistedState = null;
  let currentLevel = 0;
  let bootReady = false;
  let didFinishAppLoad = false;
  let gpuCrashCount = 0;
  let escalatedThisProcess = false;
  let earlyRelaunched = false;

  function getAppVersion() {
    try {
      const appObj = getApp();
      if (appObj && typeof appObj.getVersion === 'function') {
        return String(appObj.getVersion() || '');
      }
    } catch (_) {}
    return '';
  }

  function log(msg) {
    const line = `[${new Date(nowFn()).toISOString()}] [SAFE-RENDER] ${msg}`;
    if (typeof options.logger === 'function') {
      try { options.logger(line); } catch (_) {}
      return;
    }
    try { console.log(line); } catch (_) {}
    try {
      if (!logFilePath) {
        const appObj = getApp();
        if (appObj && typeof appObj.getPath === 'function') {
          logFilePath = path.join(appObj.getPath('userData'), 'frontend-local.log');
        }
      }
      if (logFilePath) {
        fsMod.appendFileSync(logFilePath, `${line}\n`);
      }
    } catch (_) {}
  }

  function resolveCandidatePaths() {
    const paths = [];
    const appObj = getApp();
    if (!appObj || typeof appObj.getPath !== 'function') return paths;

    try {
      const docs = appObj.getPath('documents');
      if (docs) paths.push(path.join(docs, SETTINGS_DIR, STATE_FILENAME));
    } catch (_) {}

    try {
      const userData = appObj.getPath('userData');
      if (userData) paths.push(path.join(userData, STATE_FILENAME));
    } catch (_) {}

    return paths;
  }

  function readStateFromDisk() {
    const candidates = resolveCandidatePaths();
    for (const filePath of candidates) {
      try {
        if (!fsMod.existsSync(filePath)) continue;
        const rawText = fsMod.readFileSync(filePath, 'utf8').trim();
        if (!rawText) {
          log(`archivo vacío ignorado (${filePath}) → nivel 0`);
          continue;
        }
        const parsed = JSON.parse(rawText);
        const normalized = normalizeState(parsed);
        if (!normalized) {
          log(`archivo inválido ignorado (${filePath}) → nivel 0`);
          continue;
        }
        return { state: normalized, filePath };
      } catch (err) {
        log(`archivo corrupto ignorado (${filePath}: ${err && err.message}) → nivel 0`);
      }
    }
    return { state: null, filePath: null };
  }

  function writeStateToDisk(nextState) {
    const candidates = resolveCandidatePaths();
    for (const filePath of candidates) {
      try {
        writeJsonDurable(fsMod, filePath, nextState);
        persistedState = nextState;
        return { ok: true, filePath };
      } catch (err) {
        log(`no se pudo guardar en ${filePath}: ${err && err.message}`);
      }
    }
    return { ok: false, filePath: null };
  }

  function countRecentAutoAttempts(state) {
    if (!state || !state.autoAttempts || !state.lastAttemptAt) return 0;
    const ts = Date.parse(state.lastAttemptAt);
    if (!Number.isFinite(ts)) return 0;
    const elapsed = nowFn() - ts;
    if (elapsed < 0 || elapsed > ATTEMPT_WINDOW_MS) return 0;
    return state.autoAttempts;
  }

  function appendLevelSwitches(appObj, level) {
    const applied = [];
    if (level < 1 || !appObj || !appObj.commandLine || typeof appObj.commandLine.appendSwitch !== 'function') {
      return applied;
    }
    for (const sw of LEVEL_1_SWITCHES) {
      try {
        appObj.commandLine.appendSwitch(sw);
        applied.push(sw);
      } catch (_) {}
    }
    return applied;
  }

  function performRelaunch(targetLevel, reason) {
    const appObj = getApp();
    const args = buildRelaunchArgs(getArgv(), targetLevel, { defaultApp: getDefaultApp() });
    log(`relanzando en nivel ${targetLevel} (motivo=${reason}, args=${args.join(' ')})`);

    if (beforeRelaunchHook) {
      try { beforeRelaunchHook({ level: targetLevel, reason, args }); } catch (_) {}
    }
    if (appObj && typeof appObj.releaseSingleInstanceLock === 'function') {
      try { appObj.releaseSingleInstanceLock(); } catch (_) {}
    }
    if (appObj && typeof appObj.relaunch === 'function') {
      try { appObj.relaunch({ args }); } catch (err) {
        log(`app.relaunch falló: ${err && err.message}`);
        return { relaunched: false, args };
      }
    }
    if (appObj && typeof appObj.exit === 'function') {
      try { appObj.exit(0); } catch (_) {}
    }
    return { relaunched: true, args };
  }

  /**
   * Debe llamarse en `main.js` ANTES de `app.whenReady()` y ANTES de crear ventanas.
   * En cajas sanas (`level 0`, sin archivo ni CLI/env): 0 switches, 0 escrituras, 0 relanzamiento.
   */
  function applyEarly() {
    initialized = true;
    const envCfg = parseEnvOverride(getEnv());
    disabled = envCfg.disabled;
    envOverrideLevel = envCfg.level;
    cliInfo = parseCliFlags(getArgv());

    if (disabled) {
      persistedState = null;
      currentLevel = cliInfo.activeFlagLevel;
      return { level: currentLevel, relaunched: false, appliedSwitches: [], source: 'disabled' };
    }

    const disk = readStateFromDisk();
    persistedState = disk.state;
    const persistedLevel = persistedState ? persistedState.level : 0;

    // Determinar nivel objetivo:
    // - Override explícito por env (TITANIOPOS_SAFE_RENDER=0|1|2) manda si está definido.
    // - Si no, el mayor entre archivo persistido y flags CLI activos en este proceso.
    let effectiveLevel;
    let source = 'normal';
    if (envOverrideLevel !== null) {
      effectiveLevel = envOverrideLevel;
      source = 'env';
    } else if (cliInfo.manualCliLevel > 0 && cliInfo.manualCliLevel >= persistedLevel) {
      effectiveLevel = cliInfo.manualCliLevel;
      source = 'cli';
    } else if (persistedLevel > 0) {
      effectiveLevel = persistedLevel;
      source = persistedState.source || 'auto';
    } else if (cliInfo.activeFlagLevel > 0) {
      effectiveLevel = cliInfo.activeFlagLevel;
      source = 'auto';
    } else {
      effectiveLevel = 0;
      source = 'normal';
    }

    currentLevel = effectiveLevel;

    // REGLA DE ORO: caja sana → salir inmediatamente sin tocar nada.
    if (effectiveLevel === 0) {
      return { level: 0, relaunched: false, appliedSwitches: [], source: 'normal' };
    }

    const appObj = getApp();
    const appliedSwitches = appendLevelSwitches(appObj, effectiveLevel);

    if (effectiveLevel === 1) {
      log(`modo seguro nivel 1 activo (${appliedSwitches.join(', ')}; source=${source})`);
      return { level: 1, relaunched: false, appliedSwitches, source };
    }

    // Nivel 2 requiere --no-sandbox desde el arranque del proceso.
    if (!cliInfo.hasNoSandbox) {
      if (cliInfo.hasRelaunchGuard) {
        log(`nivel 2 activo con guard ${RELAUNCH_GUARD_FLAG} pero sin --no-sandbox; se omite relanzamiento para evitar bucle`);
        return { level: 2, relaunched: false, appliedSwitches, source, blockedByGuard: true };
      }
      earlyRelaunched = true;
      const res = performRelaunch(2, `persisted-or-env-level-2:${source}`);
      return {
        level: 2,
        relaunched: res.relaunched,
        relaunchArgs: res.args,
        appliedSwitches,
        source,
      };
    }

    log(`modo seguro nivel 2 activo (--disable-gpu --disable-gpu-compositing --no-sandbox; source=${source})`);
    return { level: 2, relaunched: false, appliedSwitches, source };
  }

  function ensureInitialized() {
    if (!initialized) applyEarly();
  }

  function escalate(reason) {
    ensureInitialized();
    if (disabled) {
      return { escalated: false, reason: 'disabled' };
    }
    if (bootReady) {
      return { escalated: false, reason: 'already-ready' };
    }
    if (escalatedThisProcess) {
      return { escalated: false, reason: 'already-escalated-this-process' };
    }
    if (cliInfo.hasRelaunchGuard && currentLevel === 0) {
      log(`guard ${RELAUNCH_GUARD_FLAG} presente en nivel 0 (motivo=${reason}); no se relanza para evitar bucle`);
      return { escalated: false, reason: 'relaunch-guard-at-level-0' };
    }
    if (currentLevel >= MAX_LEVEL) {
      log(`fallo de arranque en nivel máximo (${currentLevel}, motivo=${reason}); no se relanza más`);
      return { escalated: false, reason: 'max-level-reached' };
    }

    const latestDisk = persistedState || readStateFromDisk().state;
    const recentAttempts = countRecentAutoAttempts(latestDisk);
    if (recentAttempts >= MAX_AUTO_ATTEMPTS) {
      log(`límite anti-bucle alcanzado (${recentAttempts}/${MAX_AUTO_ATTEMPTS} intentos en 10 min, motivo=${reason}); no se relanza más`);
      return { escalated: false, reason: 'attempt-limit-reached' };
    }

    const nextLevel = Math.min(MAX_LEVEL, currentLevel + 1);
    const nowIso = new Date(nowFn()).toISOString();
    const nextAttempts = recentAttempts + 1;

    const nextState = {
      level: nextLevel,
      confirmed: false,
      reason: String(reason || 'boot-failure'),
      source: 'auto',
      autoAttempts: nextAttempts,
      lastAttemptAt: nowIso,
      updatedAt: nowIso,
      appVersion: getAppVersion(),
    };

    escalatedThisProcess = true;
    currentLevel = nextLevel;
    writeStateToDisk(nextState);
    log(`escalando nivel ${nextLevel - 1} -> ${nextLevel} (motivo=${nextState.reason}, intento=${nextAttempts}/${MAX_AUTO_ATTEMPTS})`);

    const res = performRelaunch(nextLevel, nextState.reason);
    return {
      escalated: true,
      nextLevel,
      attempts: nextAttempts,
      relaunched: res.relaunched,
      relaunchArgs: res.args,
      state: nextState,
    };
  }

  function noteAppDidFinishLoad(url) {
    if (isAppHttpUrl(url)) {
      didFinishAppLoad = true;
    }
  }

  function onChildProcessGone(details) {
    ensureInitialized();
    if (!details || details.type !== 'GPU' || details.reason === 'clean-exit') {
      return { escalated: false, reason: 'ignored' };
    }
    if (bootReady) {
      return { escalated: false, reason: 'already-ready' };
    }
    if (disabled) {
      return { escalated: false, reason: 'disabled' };
    }

    gpuCrashCount += 1;
    log(`proceso GPU caído en arranque (${gpuCrashCount}/${GPU_CRASH_THRESHOLD}, reason=${details.reason}, exitCode=${details.exitCode ?? 'n/a'})`);

    if (gpuCrashCount >= GPU_CRASH_THRESHOLD) {
      return escalate(`gpu-process-gone:${details.reason || 'unknown'}`);
    }
    return { escalated: false, reason: 'below-threshold', gpuCrashCount };
  }

  function onRenderProcessGone(details) {
    ensureInitialized();
    if (!details || details.reason === 'clean-exit') {
      return { escalated: false, reason: 'ignored' };
    }
    if (bootReady) {
      return { escalated: false, reason: 'already-ready' };
    }
    if (disabled) {
      return { escalated: false, reason: 'disabled' };
    }

    log(`render-process-gone en arranque (reason=${details.reason}, exitCode=${details.exitCode ?? 'n/a'})`);
    return escalate(`render-process-gone:${details.reason || 'unknown'}`);
  }

  function onBootTimeout(info = {}) {
    ensureInitialized();
    if (disabled) {
      return { escalated: false, reason: 'disabled' };
    }
    if (bootReady) {
      return { escalated: false, reason: 'already-ready' };
    }

    const appLoaded = typeof info.didFinishLoad === 'boolean' ? info.didFinishLoad : didFinishAppLoad;
    if (!appLoaded && gpuCrashCount === 0) {
      return { escalated: false, reason: 'no-app-load' };
    }

    const reason = gpuCrashCount > 0 ? 'boot-timeout-after-gpu-crash' : 'boot-timeout-blank';
    log(`timeout de arranque sin TITANIO_APP_READY (didFinishLoad=${appLoaded}, gpuCrashes=${gpuCrashCount}, nivel=${currentLevel})`);
    return escalate(reason);
  }

  /**
   * Notifica que llegó `TITANIO_APP_READY`.
   * - En caja sana (`level 0` sin CLI ni archivo): NO escribe nada en disco.
   * - Si arrancó con flags CLI manuales de soporte: persiste `confirmed: true, source: 'cli'`.
   * - Si arrancó en safe-render pendiente de confirmación: marca `confirmed: true` y resetea `autoAttempts = 0`.
   */
  function markBootReady() {
    ensureInitialized();
    const firstReady = !bootReady;
    bootReady = true;

    if (disabled) {
      return { persisted: false, level: currentLevel, firstReady };
    }

    // Adopción de flags CLI manuales (sobrevive a futuros updates que regeneren el acceso directo).
    if (cliInfo.manualCliLevel > 0) {
      const targetLevel = Math.max(cliInfo.manualCliLevel, persistedState ? persistedState.level : 0);
      const version = getAppVersion();
      const alreadySame =
        persistedState &&
        persistedState.level === targetLevel &&
        persistedState.confirmed === true &&
        persistedState.source === 'cli' &&
        persistedState.autoAttempts === 0 &&
        persistedState.appVersion === version;

      if (alreadySame) {
        return { persisted: false, level: targetLevel, firstReady };
      }

      const nextState = {
        level: targetLevel,
        confirmed: true,
        reason: 'cli-flags-adopted',
        source: 'cli',
        autoAttempts: 0,
        lastAttemptAt: null,
        updatedAt: new Date(nowFn()).toISOString(),
        appVersion: version,
      };
      const w = writeStateToDisk(nextState);
      if (w.ok) {
        log(`flags CLI manuales confirmados y persistidos en nivel ${targetLevel} (${w.filePath})`);
      }
      return { persisted: w.ok, level: targetLevel, state: nextState, firstReady };
    }

    // Si hay estado persistido de safe-render (nivel >= 1), confirmar y resetear autoAttempts.
    if (persistedState && persistedState.level >= 1) {
      const version = getAppVersion();
      const needsUpdate =
        persistedState.confirmed !== true ||
        persistedState.autoAttempts !== 0 ||
        persistedState.lastAttemptAt !== null ||
        persistedState.appVersion !== version;

      if (!needsUpdate) {
        return { persisted: false, level: persistedState.level, firstReady };
      }

      const nextState = {
        ...persistedState,
        confirmed: true,
        autoAttempts: 0,
        lastAttemptAt: null,
        updatedAt: new Date(nowFn()).toISOString(),
        appVersion: version,
      };
      const w = writeStateToDisk(nextState);
      if (w.ok) {
        log(`arranque confirmado en modo seguro nivel ${nextState.level} (source=${nextState.source})`);
      }
      return { persisted: w.ok, level: nextState.level, state: nextState, firstReady };
    }

    // Caja sana (level 0) o solo override env sin archivo: CERO escrituras en disco.
    return { persisted: false, level: currentLevel, firstReady };
  }

  function setBeforeRelaunchHook(fn) {
    beforeRelaunchHook = typeof fn === 'function' ? fn : null;
  }

  function getStatus() {
    return {
      initialized,
      disabled,
      envOverrideLevel,
      currentLevel,
      bootReady,
      didFinishAppLoad,
      gpuCrashCount,
      escalatedThisProcess,
      earlyRelaunched,
      persistedState: persistedState ? { ...persistedState } : null,
      cliInfo: { ...cliInfo },
    };
  }

  return {
    applyEarly,
    markBootReady,
    noteAppDidFinishLoad,
    onChildProcessGone,
    onRenderProcessGone,
    onBootTimeout,
    setBeforeRelaunchHook,
    getStatus,
    readStateFromDisk,
    resolveCandidatePaths,
  };
}

const defaultInstance = createSafeRender();

module.exports = {
  // Singleton para main.js / boot-watchdog.js
  applyEarly: (...args) => defaultInstance.applyEarly(...args),
  markBootReady: (...args) => defaultInstance.markBootReady(...args),
  noteAppDidFinishLoad: (...args) => defaultInstance.noteAppDidFinishLoad(...args),
  onChildProcessGone: (...args) => defaultInstance.onChildProcessGone(...args),
  onRenderProcessGone: (...args) => defaultInstance.onRenderProcessGone(...args),
  onBootTimeout: (...args) => defaultInstance.onBootTimeout(...args),
  setBeforeRelaunchHook: (...args) => defaultInstance.setBeforeRelaunchHook(...args),
  getStatus: (...args) => defaultInstance.getStatus(...args),

  // Factory y helpers puros para tests
  createSafeRender,
  parseCliFlags,
  parseEnvOverride,
  buildRelaunchArgs,
  normalizeState,
  isAppHttpUrl,

  // Constantes
  SETTINGS_DIR,
  STATE_FILENAME,
  RELAUNCH_GUARD_FLAG,
  LEVEL_1_SWITCHES,
  LEVEL_1_FLAGS,
  LEVEL_2_FLAGS,
  MAX_LEVEL,
  MAX_AUTO_ATTEMPTS,
  ATTEMPT_WINDOW_MS,
  GPU_CRASH_THRESHOLD,
};
