// node --test tests/mega-pos-runtime-copy.test.js
// Sincronización del runtime VPOS 3.16.0 (ensureRuntimeCopy y bin/vpos-runtime-setup.ps1):
// marcador vpos-3.16.0-r2, preservación selectiva de archivos de terminal y respaldo automático.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const roots = [];
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-copy-log-'));
roots.push(logDir);
process.env.TITANIOPOS_MEGA_POS_LOG_FILE = path.join(logDir, 'test-mega-pos.log');

after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const INI = '[versionVPos]\r\nversion=3.16.0\r\n\r\n[SeqNum]\r\nseqnum=1\r\n';
const STATE = '[multiempresa]\r\nVTERM007=42\r\n\r\n[VTERM007]\r\ncodigo=0\r\nseqnumber=\r\n';
const WINPOS_CONTENT = '[logon]\r\nwkey=1122334455667788\r\n';

const makeFixture = ({ marker, distroVersion = '3.16.0', winposContent = WINPOS_CONTENT }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-copy-'));
  roots.push(root);
  const source = path.join(root, 'resources', 'vpos-rest');
  fs.mkdirSync(path.join(source, 'conf', 'verifone'), { recursive: true });
  fs.mkdirSync(path.join(source, 'lib_rest'), { recursive: true });
  fs.writeFileSync(path.join(source, 'conf', 'vposconf.ini'), INI.replace('3.16.0', distroVersion));
  fs.writeFileSync(path.join(source, 'conf', 'winpos.ini'), '');
  fs.writeFileSync(path.join(source, 'lib_rest', 'vposrestservice.jar'), 'new-jar');

  const userData = path.join(root, 'userData');
  const runtime = path.join(userData, 'vpos-rest');
  fs.mkdirSync(path.join(runtime, 'conf', 'VTERM007'), { recursive: true });
  fs.mkdirSync(path.join(runtime, 'conf', 'verifone'), { recursive: true });
  fs.mkdirSync(path.join(runtime, 'lib_rest'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'conf', 'vposconf.ini'), INI);
  fs.writeFileSync(path.join(runtime, 'conf', 'vposconf.ini_copia'), 'copy-file');
  fs.writeFileSync(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini'), STATE);
  fs.writeFileSync(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini_copia'), STATE);
  fs.writeFileSync(path.join(runtime, 'conf', 'VTERM007', 'extra.txt'), 'not-preserved');
  fs.writeFileSync(path.join(runtime, 'conf', 'winpos.ini'), winposContent);
  fs.writeFileSync(path.join(runtime, 'lib_rest', 'vposrestservice.jar'), 'prev-jar');
  fs.writeFileSync(path.join(runtime, 'extra-file.txt'), 'prev-distro');
  fs.mkdirSync(`${runtime}.state-snapshots`, { recursive: true });
  fs.writeFileSync(path.join(`${runtime}.state-snapshots`, 'snap.json'), '{}');
  fs.mkdirSync(`${runtime}.state-bak`, { recursive: true });
  if (marker) fs.writeFileSync(path.join(runtime, '.installed-version'), marker);

  process.resourcesPath = path.join(root, 'resources');
  const app = { getPath: () => userData, getVersion: () => '1.0.999' };
  return { root, source, userData, runtime, app };
};

const load = () => {
  delete require.cache[require.resolve('../mega-pos-manager')];
  return require('../mega-pos-manager')._internals;
};

test('markerMatches valida el marcador vigente vpos-3.16.0-r2 (directo o con prefijo de versión)', () => {
  const { markerMatches, VPOS_DISTRO_VERSION } = load();
  assert.equal(VPOS_DISTRO_VERSION, 'vpos-3.16.0-r2');
  assert.equal(markerMatches('vpos-3.16.0-r2', VPOS_DISTRO_VERSION), true);
  assert.equal(markerMatches('1.0.287:vpos-3.16.0-r2\n', VPOS_DISTRO_VERSION), true);
  assert.equal(markerMatches('vpos-3.16.0', VPOS_DISTRO_VERSION), false);
  assert.equal(markerMatches('', VPOS_DISTRO_VERSION), false);
});

test('si el marcador ya coincide con vpos-3.16.0-r2, ensureRuntimeCopy omite la sincronización', async () => {
  const { ensureRuntimeCopy } = load();
  const { runtime, app } = makeFixture({ marker: 'vpos-3.16.0-r2' });
  await ensureRuntimeCopy(app);
  assert.equal(fs.readFileSync(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini'), 'utf8'), STATE);
  assert.equal(fs.readFileSync(path.join(runtime, 'lib_rest', 'vposrestservice.jar'), 'utf8'), 'prev-jar');
  assert.equal(fs.existsSync(path.join(runtime, 'extra-file.txt')), true);
});

test('ensureRuntimeCopy sincroniza a vpos-3.16.0-r2 preservando solo <VTID>.ini, <VTID>.ini_copia y winpos.ini (>0 B)', async () => {
  const { ensureRuntimeCopy } = load();
  const { runtime, app } = makeFixture({ marker: 'vpos-3.16.0' });
  const stateHash = sha256(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini'));
  const copyHash = sha256(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini_copia'));
  const winposHash = sha256(path.join(runtime, 'conf', 'winpos.ini'));

  await ensureRuntimeCopy(app);

  assert.equal(fs.readFileSync(path.join(runtime, '.installed-version'), 'utf8'), 'vpos-3.16.0-r2');
  assert.equal(fs.readFileSync(path.join(runtime, 'lib_rest', 'vposrestservice.jar'), 'utf8'), 'new-jar');
  assert.equal(fs.existsSync(path.join(runtime, 'extra-file.txt')), false);
  assert.equal(fs.existsSync(path.join(runtime, 'conf', 'vposconf.ini_copia')), false);
  assert.equal(fs.existsSync(path.join(runtime, 'conf', 'VTERM007', 'extra.txt')), false);
  assert.equal(sha256(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini')), stateHash);
  assert.equal(sha256(path.join(runtime, 'conf', 'VTERM007', 'VTERM007.ini_copia')), copyHash);
  assert.equal(sha256(path.join(runtime, 'conf', 'winpos.ini')), winposHash);
  assert.equal(fs.existsSync(`${runtime}.state-bak`), false);
  assert.equal(fs.existsSync(`${runtime}.state-snapshots`), false);
});

test('listVposTerminalFiles incluye solo archivos de terminal y excluye winpos.ini vacío', () => {
  const { listVposTerminalFiles } = load();
  const f1 = makeFixture({ marker: null, winposContent: WINPOS_CONTENT });
  assert.deepEqual(
    listVposTerminalFiles(f1.source, f1.runtime).sort(),
    [path.join('VTERM007', 'VTERM007.ini'), path.join('VTERM007', 'VTERM007.ini_copia'), 'winpos.ini'].sort(),
  );

  const f2 = makeFixture({ marker: null, winposContent: '' });
  assert.deepEqual(
    listVposTerminalFiles(f2.source, f2.runtime).sort(),
    [path.join('VTERM007', 'VTERM007.ini'), path.join('VTERM007', 'VTERM007.ini_copia')].sort(),
  );
});

test('primera instalación sin marcador ni estado previo sincroniza hacia vpos-3.16.0-r2', async () => {
  const { ensureRuntimeCopy, listVposTerminalFiles } = load();
  const { runtime, source, app } = makeFixture({ marker: null, winposContent: '' });
  fs.rmSync(path.join(runtime, 'conf', 'VTERM007'), { recursive: true, force: true });
  assert.deepEqual(listVposTerminalFiles(source, runtime), []);
  await ensureRuntimeCopy(app);
  assert.equal(fs.readFileSync(path.join(runtime, '.installed-version'), 'utf8'), 'vpos-3.16.0-r2');
  assert.equal(fs.existsSync(`${runtime}.state-bak`), false);
  assert.equal(fs.existsSync(`${runtime}.state-snapshots`), false);
});

test('bin/vpos-runtime-setup.ps1 archiva respaldo, sincroniza preservando archivos de terminal y es idempotente', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-ps1-setup-'));
  roots.push(root);

  const sourceDir = path.join(root, 'source', 'vpos-rest');
  const appDataDir = path.join(root, 'AppData', 'Roaming');
  const electronDir = path.join(appDataDir, 'titaniopos-electron');
  const runtimeDir = path.join(electronDir, 'vpos-rest');
  const archiveDir = path.join(root, 'Archive', 'VPosUniversal');
  const fallbackArchiveDir = path.join(root, 'FallbackArchive', 'VPosUniversal');
  const voucherDir = path.join(root, 'voucher');
  const timerDir = path.join(root, 'timer');
  const startupDir = path.join(root, 'Startup');

  // Distribución origen simulada
  fs.mkdirSync(path.join(sourceDir, 'conf', 'verifone'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'lib_rest'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'conf', 'vposconf.ini'), INI);
  fs.writeFileSync(path.join(sourceDir, 'conf', 'winpos.ini'), '');
  fs.writeFileSync(path.join(sourceDir, 'lib_rest', 'vposrestservice.jar'), 'distro-3.16.0-jar');

  // Runtime existente previo con marcador anterior + archivos de terminal + extras
  fs.mkdirSync(path.join(runtimeDir, 'conf', 'VTERM001'), { recursive: true });
  fs.mkdirSync(path.join(runtimeDir, 'lib_rest'), { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, '.installed-version'), 'vpos-3.16.0');
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'vposconf.ini'), INI);
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'vposconf.ini_copia'), 'prev-copy');
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'winpos.ini'), WINPOS_CONTENT);
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini'), STATE.replace(/VTERM007/g, 'VTERM001'));
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini_copia'), STATE.replace(/VTERM007/g, 'VTERM001'));
  fs.writeFileSync(path.join(runtimeDir, 'conf', 'VTERM001', 'extra-note.txt'), 'exclude-me');
  fs.writeFileSync(path.join(runtimeDir, 'lib_rest', 'vposrestservice.jar'), 'prev-runtime-jar');

  // Carpetas auxiliares junto a vpos-rest y acceso en Startup
  fs.mkdirSync(path.join(electronDir, 'vpos-rest.state-snapshots'), { recursive: true });
  fs.writeFileSync(path.join(electronDir, 'vpos-rest.state-snapshots', 'x.json'), '{}');
  fs.mkdirSync(path.join(electronDir, 'vpos-rest.state-bak'), { recursive: true });
  fs.mkdirSync(startupDir, { recursive: true });
  fs.writeFileSync(path.join(startupDir, 'VposREST.vbs'), 'objWSHShell.Run "VposREST",0,True\r\n');

  const iniHash = sha256(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini'));
  const copyHash = sha256(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini_copia'));
  const winposHash = sha256(path.join(runtimeDir, 'conf', 'winpos.ini'));

  const scriptPath = path.join(__dirname, '..', 'bin', 'vpos-runtime-setup.ps1');
  const psArgs = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
    '-SourceDir', sourceDir,
    '-AppDataDir', appDataDir,
    '-ArchiveDir', archiveDir,
    '-FallbackArchiveDir', fallbackArchiveDir,
    '-VoucherDir', voucherDir,
    '-TimerDir', timerDir,
    '-StartupDir', startupDir,
  ];

  // 1.ª ejecución: sincroniza runtime, archiva respaldo, crea carpetas de salida
  execFileSync('powershell', psArgs, { windowsHide: true, encoding: 'utf8' });

  for (const sub of ['vouchers', 'archivosControl', 'logs', 'cierres', 'precierres', 'reportesMesero']) {
    assert.equal(fs.existsSync(path.join(voucherDir, sub)), true, `falta subcarpeta ${sub}`);
  }
  assert.equal(fs.existsSync(timerDir), true);

  // Respaldo archivado íntegro sin MANIFEST.txt
  const archivedRuntime = path.join(archiveDir, 'vpos-rest');
  assert.equal(fs.existsSync(path.join(archivedRuntime, 'lib_rest', 'vposrestservice.jar')), true);
  assert.equal(fs.readFileSync(path.join(archivedRuntime, 'lib_rest', 'vposrestservice.jar'), 'utf8'), 'prev-runtime-jar');
  assert.equal(fs.existsSync(path.join(archiveDir, 'MANIFEST.txt')), false);

  // Runtime reconstruido desde SourceDir + solo archivos de terminal preservados byte a byte
  assert.equal(fs.readFileSync(path.join(runtimeDir, '.installed-version'), 'utf8'), 'vpos-3.16.0-r2');
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'lib_rest', 'vposrestservice.jar'), 'utf8'), 'distro-3.16.0-jar');
  assert.equal(sha256(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini')), iniHash);
  assert.equal(sha256(path.join(runtimeDir, 'conf', 'VTERM001', 'VTERM001.ini_copia')), copyHash);
  assert.equal(sha256(path.join(runtimeDir, 'conf', 'winpos.ini')), winposHash);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'conf', 'VTERM001', 'extra-note.txt')), false);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'conf', 'vposconf.ini_copia')), false);

  // Auxiliares y VposREST.vbs retirados
  assert.equal(fs.existsSync(path.join(electronDir, 'vpos-rest.state-snapshots')), false);
  assert.equal(fs.existsSync(path.join(electronDir, 'vpos-rest.state-bak')), false);
  assert.equal(fs.existsSync(path.join(startupDir, 'VposREST.vbs')), false);

  // 2.ª ejecución: idempotente (no-op cuando el marcador ya es vpos-3.16.0-r2)
  const sentinelPath = path.join(runtimeDir, 'sentinel.txt');
  fs.writeFileSync(sentinelPath, 'keep-me');
  execFileSync('powershell', psArgs, { windowsHide: true, encoding: 'utf8' });
  assert.equal(fs.existsSync(sentinelPath), true, 'la segunda ejecución no debe recopiar el runtime');
  assert.equal(fs.readFileSync(path.join(archivedRuntime, 'lib_rest', 'vposrestservice.jar'), 'utf8'), 'prev-runtime-jar');
});

test('candado: los starts concurrentes se suman a la operación en curso y los restarts se encolan', async () => {
  const { createSerializer } = load();
  const ops = createSerializer();
  const calls = [];
  const op = (name, ms) => () => new Promise((r) => setTimeout(() => { calls.push(name); r(name); }, ms));

  const a = ops.join(op('start-1', 30));
  const b = ops.join(op('start-2', 1));
  const c = ops.enqueue(op('restart', 1));
  const d = ops.join(op('start-3', 1));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(c, d);
  assert.deepEqual(await Promise.all([a, b, c, d]), ['start-1', 'start-1', 'restart', 'restart']);
  assert.deepEqual(calls, ['start-1', 'restart']);

  const e = ops.enqueue(() => Promise.reject(new Error('boom')));
  await assert.rejects(e, /boom/);
  const f = ops.join(op('start-4', 1));
  assert.notEqual(f, a);
  assert.equal(await f, 'start-4');
});
