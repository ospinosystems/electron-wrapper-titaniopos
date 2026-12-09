// node --test tests/safe-render.test.js
// Pruebas del rescate automático de pantalla en blanco (safe-render auto-fallback).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const safeRenderMod = require('../safe-render');
const {
  createSafeRender,
  buildRelaunchArgs,
  parseCliFlags,
  parseEnvOverride,
  isAppHttpUrl,
  SETTINGS_DIR,
  STATE_FILENAME,
  RELAUNCH_GUARD_FLAG,
} = safeRenderMod;

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tpos-safe-render-'));
  const docsDir = path.join(root, 'Documents');
  const userDataDir = path.join(root, 'UserData');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });
  return {
    root,
    docsDir,
    userDataDir,
    primaryPath: path.join(docsDir, SETTINGS_DIR, STATE_FILENAME),
    fallbackPath: path.join(userDataDir, STATE_FILENAME),
    logPath: path.join(userDataDir, 'frontend-local.log'),
  };
}

function makeMockApp(dirs, opts = {}) {
  const switches = [];
  const relaunches = [];
  const exits = [];
  let lockReleased = 0;

  return {
    switches,
    relaunches,
    exits,
    get lockReleased() { return lockReleased; },
    getPath(name) {
      if (name === 'documents') {
        if (opts.failDocuments) throw new Error('Documents no disponible');
        return dirs.docsDir;
      }
      if (name === 'userData') return dirs.userDataDir;
      throw new Error(`Unexpected path: ${name}`);
    },
    getVersion() {
      return opts.version || '1.0.80';
    },
    commandLine: {
      appendSwitch(sw) {
        switches.push(sw);
      },
    },
    releaseSingleInstanceLock() {
      lockReleased += 1;
    },
    relaunch(cfg) {
      relaunches.push(cfg);
    },
    exit(code) {
      exits.push(code);
    },
  };
}

test('caja sana (level 0, sin archivo): 0 switches, 0 relanzamiento, 0 escrituras en disco tras markBootReady', (t) => {
  const dirs = makeTempEnv(t);
  const app = makeMockApp(dirs);
  const sr = createSafeRender({
    app,
    argv: ['C:\\Program Files\\TitanioPOS\\TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });

  const early = sr.applyEarly();
  assert.equal(early.level, 0);
  assert.equal(early.relaunched, false);
  assert.deepEqual(early.appliedSwitches, []);
  assert.deepEqual(app.switches, []);
  assert.equal(app.relaunches.length, 0);
  assert.equal(app.exits.length, 0);

  sr.noteAppDidFinishLoad('http://127.0.0.1:3010/');
  const ready = sr.markBootReady();
  assert.equal(ready.persisted, false);
  assert.equal(ready.level, 0);

  // Ni el directorio TitanioPOS-Settings, ni safe-render.json, ni frontend-local.log deben crearse.
  assert.equal(fs.existsSync(path.join(dirs.docsDir, SETTINGS_DIR)), false);
  assert.equal(fs.existsSync(dirs.primaryPath), false);
  assert.equal(fs.existsSync(dirs.fallbackPath), false);
  assert.equal(fs.existsSync(dirs.logPath), false);
});

test('caja con safe-render.json explícito en level 0: comportamiento idéntico a caja sana', (t) => {
  const dirs = makeTempEnv(t);
  fs.mkdirSync(path.dirname(dirs.primaryPath), { recursive: true });
  fs.writeFileSync(dirs.primaryPath, JSON.stringify({ level: 0, confirmed: false }), 'utf8');

  const app = makeMockApp(dirs);
  const sr = createSafeRender({
    app,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });

  const early = sr.applyEarly();
  assert.equal(early.level, 0);
  assert.equal(early.relaunched, false);
  assert.deepEqual(app.switches, []);
  assert.equal(app.relaunches.length, 0);
  assert.equal(sr.markBootReady().persisted, false);
});

test('escalado 0 -> 1 -> 2 ante render-process-gone y confirmación al llegar markBootReady', (t) => {
  const dirs = makeTempEnv(t);
  let now = Date.parse('2026-12-09T15:00:00.000Z');
  let beforeRelaunchCalls = 0;

  // Arranque 1 (level 0): render-process-gone clean-exit se ignora; crashed escala 0 -> 1.
  const app1 = makeMockApp(dirs);
  const sr1 = createSafeRender({
    app: app1,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe'],
    env: {},
    defaultApp: false,
    now: () => now,
    onBeforeRelaunch: () => { beforeRelaunchCalls += 1; },
  });
  sr1.applyEarly();

  const ignored = sr1.onRenderProcessGone({ reason: 'clean-exit', exitCode: 0 });
  assert.equal(ignored.escalated, false);
  assert.equal(app1.relaunches.length, 0);

  const esc1 = sr1.onRenderProcessGone({ reason: 'crashed', exitCode: -1073741819 });
  assert.equal(esc1.escalated, true);
  assert.equal(esc1.nextLevel, 1);
  assert.equal(esc1.attempts, 1);
  assert.equal(beforeRelaunchCalls, 1);
  assert.equal(app1.lockReleased, 1);
  assert.equal(app1.exits.length, 1);
  assert.deepEqual(app1.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    RELAUNCH_GUARD_FLAG,
  ]);

  const saved1 = JSON.parse(fs.readFileSync(dirs.primaryPath, 'utf8'));
  assert.equal(saved1.level, 1);
  assert.equal(saved1.confirmed, false);
  assert.equal(saved1.source, 'auto');
  assert.equal(saved1.autoAttempts, 1);

  // Arranque 2 (level 1): aplica switches en el mismo proceso sin relanzar; vuelve a crashear -> escala 1 -> 2.
  now += 20_000;
  const app2 = makeMockApp(dirs);
  const sr2 = createSafeRender({
    app: app2,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe', '--disable-gpu', '--disable-gpu-compositing', RELAUNCH_GUARD_FLAG],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  const early2 = sr2.applyEarly();
  assert.equal(early2.level, 1);
  assert.equal(early2.relaunched, false);
  assert.deepEqual(app2.switches, ['disable-gpu', 'disable-gpu-compositing']);
  assert.equal(app2.relaunches.length, 0);

  const esc2 = sr2.onRenderProcessGone({ reason: 'crashed', exitCode: -1073741819 });
  assert.equal(esc2.escalated, true);
  assert.equal(esc2.nextLevel, 2);
  assert.equal(esc2.attempts, 2);
  assert.deepEqual(app2.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--no-sandbox',
    RELAUNCH_GUARD_FLAG,
  ]);

  // Arranque 3 (level 2 con --no-sandbox): arranca bien y confirma safe-render.json.
  now += 20_000;
  const app3 = makeMockApp(dirs);
  const sr3 = createSafeRender({
    app: app3,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe', '--disable-gpu', '--disable-gpu-compositing', '--no-sandbox', RELAUNCH_GUARD_FLAG],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  const early3 = sr3.applyEarly();
  assert.equal(early3.level, 2);
  assert.equal(early3.relaunched, false);

  const ready3 = sr3.markBootReady();
  assert.equal(ready3.persisted, true);
  assert.equal(ready3.level, 2);

  const saved3 = JSON.parse(fs.readFileSync(dirs.primaryPath, 'utf8'));
  assert.equal(saved3.level, 2);
  assert.equal(saved3.confirmed, true);
  assert.equal(saved3.autoAttempts, 0);
  assert.equal(saved3.lastAttemptAt, null);
  assert.equal(saved3.appVersion, '1.0.80');
  assert.ok(fs.readFileSync(dirs.logPath, 'utf8').includes('[SAFE-RENDER]'));
});

test('escalado ante GPU child-process-gone (>= 2 fallos en arranque, ignora otros tipos y clean-exit)', (t) => {
  const dirs = makeTempEnv(t);
  const app = makeMockApp(dirs);
  const sr = createSafeRender({
    app,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });
  sr.applyEarly();

  // Otros procesos y clean-exit se ignoran.
  assert.equal(sr.onChildProcessGone({ type: 'Utility', reason: 'crashed' }).escalated, false);
  assert.equal(sr.onChildProcessGone({ type: 'GPU', reason: 'clean-exit' }).escalated, false);
  assert.equal(app.relaunches.length, 0);

  // 1er fallo GPU: cuenta 1, aún no escala.
  const first = sr.onChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 });
  assert.equal(first.escalated, false);
  assert.equal(first.gpuCrashCount, 1);
  assert.equal(app.relaunches.length, 0);

  // 2do fallo GPU: escala 0 -> 1 y relanza.
  const second = sr.onChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 });
  assert.equal(second.escalated, true);
  assert.equal(second.nextLevel, 1);
  assert.equal(app.relaunches.length, 1);

  // Un 3er evento en el mismo proceso no relanza dos veces.
  const third = sr.onChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 });
  assert.equal(third.escalated, false);
  assert.equal(app.relaunches.length, 1);
});

test('timeout silencioso post-did-finish-load (pantalla blanca sin crash) escala 0 -> 1 -> 2, pero sin did-finish-load NO escala', (t) => {
  const dirs = makeTempEnv(t);
  let now = Date.parse('2026-12-09T16:00:00.000Z');

  // Sin did-finish-load (p.ej. servidor lento o data: splash): NO debe escalar.
  const app0 = makeMockApp(dirs);
  const sr0 = createSafeRender({
    app: app0,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  sr0.applyEarly();
  sr0.noteAppDidFinishLoad('data:text/html,<h1>Cargando</h1>');
  const noLoad = sr0.onBootTimeout();
  assert.equal(noLoad.escalated, false);
  assert.equal(noLoad.reason, 'no-app-load');
  assert.equal(app0.relaunches.length, 0);
  assert.equal(fs.existsSync(dirs.primaryPath), false);

  // Con did-finish-load en URL HTTP real de la app: escala 0 -> 1.
  sr0.noteAppDidFinishLoad('http://127.0.0.1:3010/');
  const esc1 = sr0.onBootTimeout();
  assert.equal(esc1.escalated, true);
  assert.equal(esc1.nextLevel, 1);
  assert.deepEqual(app0.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    RELAUNCH_GUARD_FLAG,
  ]);

  // Segundo arranque en level 1, vuelve a quedar en blanco 45s tras did-finish-load -> escala 1 -> 2.
  now += 50_000;
  const app1 = makeMockApp(dirs);
  const sr1 = createSafeRender({
    app: app1,
    argv: ['TitanioPOS.exe', '--disable-gpu', '--disable-gpu-compositing', RELAUNCH_GUARD_FLAG],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  sr1.applyEarly();
  const esc2 = sr1.onBootTimeout({ didFinishLoad: true });
  assert.equal(esc2.escalated, true);
  assert.equal(esc2.nextLevel, 2);
  assert.deepEqual(app1.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--no-sandbox',
    RELAUNCH_GUARD_FLAG,
  ]);
});

test('anti-bucle estricto: en level 2, con autoAttempts >= 2 en 10 min, o con guard presente, jamás relanza en bucle', (t) => {
  const dirs = makeTempEnv(t);
  const now = Date.parse('2026-12-09T17:00:00.000Z');

  // Caso A: ya en level 2 y vuelve a fallar -> NO relanza más.
  fs.mkdirSync(path.dirname(dirs.primaryPath), { recursive: true });
  fs.writeFileSync(dirs.primaryPath, JSON.stringify({
    level: 2,
    confirmed: false,
    reason: 'boot-timeout-blank',
    source: 'auto',
    autoAttempts: 2,
    lastAttemptAt: new Date(now - 30_000).toISOString(),
    updatedAt: new Date(now - 30_000).toISOString(),
    appVersion: '1.0.80',
  }), 'utf8');

  const appA = makeMockApp(dirs);
  const srA = createSafeRender({
    app: appA,
    argv: ['TitanioPOS.exe', '--disable-gpu', '--disable-gpu-compositing', '--no-sandbox', RELAUNCH_GUARD_FLAG],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  assert.equal(srA.applyEarly().relaunched, false);
  assert.equal(srA.onBootTimeout({ didFinishLoad: true }).escalated, false);
  assert.equal(srA.onRenderProcessGone({ reason: 'crashed' }).escalated, false);
  assert.equal(appA.relaunches.length, 0);

  // Caso B: level 1 pero ya se agotaron autoAttempts >= 2 dentro de 10 minutos -> NO relanza.
  fs.writeFileSync(dirs.primaryPath, JSON.stringify({
    level: 1,
    confirmed: false,
    reason: 'boot-timeout-blank',
    source: 'auto',
    autoAttempts: 2,
    lastAttemptAt: new Date(now - 120_000).toISOString(),
    updatedAt: new Date(now - 120_000).toISOString(),
    appVersion: '1.0.80',
  }), 'utf8');

  const appB = makeMockApp(dirs);
  const srB = createSafeRender({
    app: appB,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  srB.applyEarly();
  const resB = srB.onRenderProcessGone({ reason: 'crashed' });
  assert.equal(resB.escalated, false);
  assert.equal(resB.reason, 'attempt-limit-reached');
  assert.equal(appB.relaunches.length, 0);

  // Caso C: level 2 persistido SIN --no-sandbox pero CON guard --titanio-safe-render-relaunch -> NO relanza en bucle.
  fs.writeFileSync(dirs.primaryPath, JSON.stringify({
    level: 2,
    confirmed: true,
    reason: 'cli-flags-adopted',
    source: 'cli',
    autoAttempts: 0,
    lastAttemptAt: null,
    updatedAt: new Date(now - 60_000).toISOString(),
    appVersion: '1.0.80',
  }), 'utf8');

  const appC = makeMockApp(dirs);
  const srC = createSafeRender({
    app: appC,
    argv: ['TitanioPOS.exe', RELAUNCH_GUARD_FLAG],
    env: {},
    defaultApp: false,
    now: () => now,
  });
  const earlyC = srC.applyEarly();
  assert.equal(earlyC.relaunched, false);
  assert.equal(earlyC.blockedByGuard, true);
  assert.equal(appC.relaunches.length, 0);
});

test('crash tardío DESPUÉS de markBootReady() jamás activa ni escala safe-render', (t) => {
  const dirs = makeTempEnv(t);
  const app = makeMockApp(dirs);
  const sr = createSafeRender({
    app,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });
  sr.applyEarly();
  sr.noteAppDidFinishLoad('http://127.0.0.1:3010/');
  sr.markBootReady();

  // Simular crashes horas después: todos deben ser ignorados sin escribir ni relanzar.
  assert.equal(sr.onRenderProcessGone({ reason: 'crashed', exitCode: 1 }).reason, 'already-ready');
  assert.equal(sr.onChildProcessGone({ type: 'GPU', reason: 'crashed' }).reason, 'already-ready');
  assert.equal(sr.onChildProcessGone({ type: 'GPU', reason: 'crashed' }).reason, 'already-ready');
  assert.equal(sr.onBootTimeout({ didFinishLoad: true }).reason, 'already-ready');
  assert.equal(app.relaunches.length, 0);
  assert.equal(fs.existsSync(dirs.primaryPath), false);
});

test('adopción de flags CLI manuales (--disable-gpu --disable-gpu-compositing --no-sandbox) sobrevive a futuros arranques sin flags', (t) => {
  const dirs = makeTempEnv(t);

  // Arranque 1: soporte abre con acceso directo manual con los 3 flags.
  const app1 = makeMockApp(dirs);
  const sr1 = createSafeRender({
    app: app1,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe', '--disable-gpu', '--disable-gpu-compositing', '--no-sandbox'],
    env: {},
    defaultApp: false,
  });
  const early1 = sr1.applyEarly();
  assert.equal(early1.level, 2);
  assert.equal(early1.relaunched, false);
  assert.equal(early1.source, 'cli');
  // Todavía no se escribe hasta confirmar arranque exitoso.
  assert.equal(fs.existsSync(dirs.primaryPath), false);

  const ready1 = sr1.markBootReady();
  assert.equal(ready1.persisted, true);
  assert.equal(ready1.level, 2);

  const saved = JSON.parse(fs.readFileSync(dirs.primaryPath, 'utf8'));
  assert.equal(saved.level, 2);
  assert.equal(saved.confirmed, true);
  assert.equal(saved.source, 'cli');
  assert.equal(saved.autoAttempts, 0);

  // Arranque 2 (tras auto-update que regeneró el acceso directo sin flags):
  // applyEarly lee level 2 y hace el ÚNICO relanzamiento con --no-sandbox + guard.
  const app2 = makeMockApp(dirs);
  const sr2 = createSafeRender({
    app: app2,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });
  const early2 = sr2.applyEarly();
  assert.equal(early2.level, 2);
  assert.equal(early2.relaunched, true);
  assert.deepEqual(app2.switches, ['disable-gpu', 'disable-gpu-compositing']);
  assert.equal(app2.relaunches.length, 1);
  assert.equal(app2.exits.length, 1);
  assert.equal(app2.lockReleased, 1);
  assert.deepEqual(app2.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--no-sandbox',
    RELAUNCH_GUARD_FLAG,
  ]);

  // Arranque 2b (proceso relanzado con los args de arriba): NO vuelve a relanzar.
  const app2b = makeMockApp(dirs);
  const sr2b = createSafeRender({
    app: app2b,
    argv: ['C:\\TitanioPOS\\TitanioPOS.exe', ...app2.relaunches[0].args],
    env: {},
    defaultApp: false,
  });
  const early2b = sr2b.applyEarly();
  assert.equal(early2b.level, 2);
  assert.equal(early2b.relaunched, false);
  assert.equal(app2b.relaunches.length, 0);
});

test('archivo safe-render.json corrupto o truncado por apagón no lanza y se trata como level 0', (t) => {
  const dirs = makeTempEnv(t);
  fs.mkdirSync(path.dirname(dirs.primaryPath), { recursive: true });
  fs.writeFileSync(dirs.primaryPath, '{"level": 2, "confir', 'utf8'); // truncado

  const app = makeMockApp(dirs);
  const sr = createSafeRender({
    app,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });

  const early = sr.applyEarly();
  assert.equal(early.level, 0);
  assert.equal(early.relaunched, false);
  assert.deepEqual(app.switches, []);
  assert.equal(app.relaunches.length, 0);
});

test('fallback automático a userData/safe-render.json cuando Documents no está disponible', (t) => {
  const dirs = makeTempEnv(t);
  const app = makeMockApp(dirs, { failDocuments: true });
  const sr = createSafeRender({
    app,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });
  sr.applyEarly();
  const esc = sr.onRenderProcessGone({ reason: 'crashed' });
  assert.equal(esc.escalated, true);
  assert.equal(fs.existsSync(dirs.primaryPath), false);
  assert.equal(fs.existsSync(dirs.fallbackPath), true);

  // Siguiente arranque también lee desde fallback userData/safe-render.json.
  const app2 = makeMockApp(dirs, { failDocuments: true });
  const sr2 = createSafeRender({
    app: app2,
    argv: ['TitanioPOS.exe'],
    env: {},
    defaultApp: false,
  });
  const early2 = sr2.applyEarly();
  assert.equal(early2.level, 1);
  assert.deepEqual(app2.switches, ['disable-gpu', 'disable-gpu-compositing']);
});

test('buildRelaunchArgs arma argumentos limpios en empaquetado (defaultApp=false) y dev (defaultApp=true) sin duplicar flags', () => {
  // Empaquetado simple
  assert.deepEqual(
    buildRelaunchArgs(['C:\\Program Files\\TitanioPOS\\TitanioPOS.exe'], 2, { defaultApp: false }),
    ['--disable-gpu', '--disable-gpu-compositing', '--no-sandbox', RELAUNCH_GUARD_FLAG],
  );

  // Empaquetado con flags previos repetidos y custom --env=prod
  assert.deepEqual(
    buildRelaunchArgs(
      [
        'C:\\TitanioPOS\\TitanioPOS.exe',
        '--env=prod',
        '--disable-gpu',
        '--disable-gpu-compositing',
        '--titanio-safe-render-relaunch',
        '--titanio-safe-render-old',
      ],
      2,
      { defaultApp: false },
    ),
    ['--env=prod', '--disable-gpu', '--disable-gpu-compositing', '--no-sandbox', RELAUNCH_GUARD_FLAG],
  );

  // Dev (`electron . --env=local`): conserva `.` y `--env=local` sin duplicar flags.
  assert.deepEqual(
    buildRelaunchArgs(
      ['C:\\node_modules\\electron\\dist\\electron.exe', '.', '--env=local', '--disable-gpu', RELAUNCH_GUARD_FLAG],
      1,
      { defaultApp: true },
    ),
    ['.', '--env=local', '--disable-gpu', '--disable-gpu-compositing', RELAUNCH_GUARD_FLAG],
  );

  assert.deepEqual(
    buildRelaunchArgs(
      ['C:\\node_modules\\electron\\dist\\electron.exe', '.', '--env=local', '--no-sandbox'],
      2,
      { defaultApp: true },
    ),
    ['.', '--env=local', '--disable-gpu', '--disable-gpu-compositing', '--no-sandbox', RELAUNCH_GUARD_FLAG],
  );
});

test('overrides por variables de entorno (TITANIOPOS_SAFE_RENDER y TITANIOPOS_DISABLE_SAFE_RENDER)', (t) => {
  const dirs = makeTempEnv(t);

  // TITANIOPOS_SAFE_RENDER=1 aplica switches sin escribir safe-render.json
  const app1 = makeMockApp(dirs);
  const sr1 = createSafeRender({
    app: app1,
    argv: ['TitanioPOS.exe'],
    env: { TITANIOPOS_SAFE_RENDER: '1' },
    defaultApp: false,
  });
  const e1 = sr1.applyEarly();
  assert.equal(e1.level, 1);
  assert.equal(e1.relaunched, false);
  assert.deepEqual(app1.switches, ['disable-gpu', 'disable-gpu-compositing']);
  assert.equal(sr1.markBootReady().persisted, false);
  assert.equal(fs.existsSync(dirs.primaryPath), false);

  // TITANIOPOS_SAFE_RENDER=2 relanza una vez con --no-sandbox
  const app2 = makeMockApp(dirs);
  const sr2 = createSafeRender({
    app: app2,
    argv: ['TitanioPOS.exe'],
    env: { TITANIOPOS_SAFE_RENDER: '2' },
    defaultApp: false,
  });
  const e2 = sr2.applyEarly();
  assert.equal(e2.level, 2);
  assert.equal(e2.relaunched, true);
  assert.deepEqual(app2.relaunches[0].args, [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--no-sandbox',
    RELAUNCH_GUARD_FLAG,
  ]);

  // TITANIOPOS_DISABLE_SAFE_RENDER=1 bloquea incluso con safe-render.json en disco y ante crashes
  fs.mkdirSync(path.dirname(dirs.primaryPath), { recursive: true });
  fs.writeFileSync(dirs.primaryPath, JSON.stringify({ level: 2, confirmed: true }), 'utf8');
  const app3 = makeMockApp(dirs);
  const sr3 = createSafeRender({
    app: app3,
    argv: ['TitanioPOS.exe'],
    env: { TITANIOPOS_DISABLE_SAFE_RENDER: '1' },
    defaultApp: false,
  });
  const e3 = sr3.applyEarly();
  assert.equal(e3.level, 0);
  assert.equal(e3.relaunched, false);
  assert.deepEqual(app3.switches, []);
  assert.equal(sr3.onRenderProcessGone({ reason: 'crashed' }).reason, 'disabled');
  assert.equal(sr3.onBootTimeout({ didFinishLoad: true }).reason, 'disabled');
});

test('helpers puros: parseCliFlags, parseEnvOverride e isAppHttpUrl', () => {
  assert.equal(isAppHttpUrl('http://127.0.0.1:3010/'), true);
  assert.equal(isAppHttpUrl('https://frontend.titanio-pos.com/'), true);
  assert.equal(isAppHttpUrl('data:text/html,hola'), false);
  assert.equal(isAppHttpUrl('tpos://retry'), false);
  assert.equal(isAppHttpUrl(''), false);

  assert.equal(parseCliFlags(['exe', '--disable-gpu-compositing']).manualCliLevel, 1);
  assert.equal(parseCliFlags(['exe', '--no-sandbox']).manualCliLevel, 2);
  assert.equal(parseCliFlags(['exe', '--no-sandbox', RELAUNCH_GUARD_FLAG]).manualCliLevel, 0);
  assert.equal(parseCliFlags(['exe', '--no-sandbox', RELAUNCH_GUARD_FLAG]).activeFlagLevel, 2);

  assert.deepEqual(parseEnvOverride({}), { disabled: false, level: null });
  assert.deepEqual(parseEnvOverride({ TITANIOPOS_SAFE_RENDER: '2' }), { disabled: false, level: 2 });
  assert.deepEqual(parseEnvOverride({ TITANIOPOS_DISABLE_SAFE_RENDER: '1', TITANIOPOS_SAFE_RENDER: '2' }), {
    disabled: true,
    level: null,
  });
});

test('integración con boot-watchdog: TITANIO_APP_READY dispara onReady y timeout delega a onTimeout antes de pantalla de reparación', (t) => {
  const dirs = makeTempEnv(t);
  const origLoad = Module._load;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  let scheduledFn = null;

  const mockApp = makeMockApp(dirs);
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { app: mockApp };
    return origLoad.apply(this, arguments);
  };
  global.setTimeout = (fn) => { scheduledFn = fn; return 12345; };
  global.clearTimeout = () => { scheduledFn = null; };

  try {
    delete require.cache[require.resolve('../boot-watchdog')];
    const watchdog = require('../boot-watchdog');
    const fakeWin = { isDestroyed: () => false };

    let readyCalls = 0;
    let presented = 0;
    let timeoutPayload = null;
    watchdog.setPresenter(() => { presented += 1; });
    watchdog.setOnReady(() => { readyCalls += 1; });
    watchdog.setOnTimeout((info) => { timeoutPayload = info; return true; });

    // Caso 1: timeout con did-finish-load manejado por safe-render -> no dibuja pantalla de reparación.
    watchdog.arm(fakeWin, 'http://127.0.0.1:3010/');
    watchdog.noteDidFinishLoad('http://127.0.0.1:3010/');
    assert.equal(typeof scheduledFn, 'function');
    scheduledFn();
    assert.deepEqual(timeoutPayload, { url: 'http://127.0.0.1:3010/', didFinishLoad: true });
    assert.equal(presented, 0);

    // Caso 2: timeout NO manejado por safe-render (retorna false) -> sí dibuja pantalla de reparación.
    watchdog.setOnTimeout(() => false);
    watchdog.arm(fakeWin, 'http://127.0.0.1:3010/');
    scheduledFn();
    assert.equal(presented, 1);

    // Caso 3: TITANIO_APP_READY notifica onReadyHook.
    watchdog.arm(fakeWin, 'http://127.0.0.1:3010/');
    watchdog.onConsoleMessage(fakeWin, 'TITANIO_APP_READY');
    assert.equal(readyCalls, 1);
  } finally {
    delete require.cache[require.resolve('../boot-watchdog')];
    Module._load = origLoad;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
});
