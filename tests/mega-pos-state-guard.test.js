// node --test tests/mega-pos-state-guard.test.js
// Verificación en solo lectura de conf/<VTID>/<VTID>.ini, reposición de
// archivos base de conf/ y validación de directorios C:\voucher y C:\timer.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const roots = [];
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-guard-log-'));
roots.push(logDir);
process.env.TITANIOPOS_MEGA_POS_LOG_FILE = path.join(logDir, 'test-mega-pos.log');

after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const guard = require('../mega-pos-state-guard');
const manager = require('../mega-pos-manager');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

const VTID = 'VTERM007';
const state = (seq, pendingSeq = '') =>
  `[vigenciaVersion]\r\nfecha=23/10/2026 10:07\r\n\r\n[multiempresa]\r\n${VTID}=${seq}\r\nnombreEmpresa=\r\nlocalidad=\r\nrif=\r\nMarcaCargaLLaves=0\r\n\r\n[${VTID}]\r\ncodigo=0\r\nseqnumber=${pendingSeq}\r\nseqnumberoriginal=\r\npendingAdvice=\r\npendingTrxExterna=\r\n`;

const fixture = ({ stateContent, copyContent } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-guard-'));
  roots.push(root);
  const runtime = path.join(root, 'userData', 'vpos-rest');
  fs.mkdirSync(path.join(runtime, 'conf', VTID), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'conf', 'vposconf.ini'), `[path]\r\npath=${path.join(root, 'voucher')}\\\r\n[SeqNum]\r\nseqnum=1\r\n[vtid]\r\nvtid=${VTID}\r\nid=0007\r\n`);
  if (stateContent !== undefined) fs.writeFileSync(guard.stateFilePath(runtime, VTID), stateContent, 'latin1');
  if (copyContent !== undefined) fs.writeFileSync(`${guard.stateFilePath(runtime, VTID)}_copia`, copyContent, 'latin1');
  return { root, runtime };
};

test('mega-pos-state-guard expone únicamente utilidades de lectura de estado y mantenimiento base de conf/', () => {
  assert.equal(typeof guard.parseState, 'function');
  assert.equal(typeof guard.seqOf, 'function');
  assert.equal(typeof guard.inspectStateFile, 'function');
  assert.equal(typeof guard.stateFilePath, 'function');
  assert.equal(typeof guard.guardStateOnStart, 'function');
  assert.equal(manager.snapshotMegaPosState(), null);
});

test('inspectStateFile lee [multiempresa] <VTID>=N y clasifica archivos incompletos', () => {
  const { runtime } = fixture({ stateContent: state('42', '') });
  let s = guard.inspectStateFile(runtime, VTID);
  assert.equal(s.healthy, true);
  assert.equal(s.seqnumber, '42');
  assert.equal(s.pendingSeqnumber, '');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), state('88', '12'), 'latin1');
  s = guard.inspectStateFile(runtime, VTID);
  assert.equal(s.healthy, true);
  assert.equal(s.seqnumber, '88');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), '');
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'empty');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), Buffer.alloc(64));
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'nulls');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), '[vigenciaVersion]\r\nfecha=x\r\n');
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'no-multiempresa');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), `[multiempresa]\r\nnombreEmpresa=\r\n[${VTID}]\r\ncodigo=0\r\n`);
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'no-counter');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), `[multiempresa]\r\n${VTID}=5\r\n`);
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'no-section');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), state('0'), 'latin1');
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'zero-seqnum');

  fs.writeFileSync(guard.stateFilePath(runtime, VTID), state(''), 'latin1');
  assert.equal(guard.inspectStateFile(runtime, VTID).reason, 'empty-seqnum');

  fs.rmSync(guard.stateFilePath(runtime, VTID));
  s = guard.inspectStateFile(runtime, VTID);
  assert.equal(s.exists, false);
  assert.equal(s.reason, 'missing');
});

test('guardStateOnStart opera en solo lectura sin escribir ni renombrar archivos en conf/<VTID>/', () => {
  const f1 = fixture({ stateContent: state('77'), copyContent: state('77') });
  const p1 = guard.stateFilePath(f1.runtime, VTID);
  const c1 = `${p1}_copia`;
  const md5Before = md5(fs.readFileSync(p1));
  const copyBefore = md5(fs.readFileSync(c1));
  const logs1 = [];
  const r1 = guard.guardStateOnStart(f1.runtime, VTID, (m) => logs1.push(m));
  assert.equal(r1.restored, false);
  assert.equal(r1.snapshot, null);
  assert.equal(r1.state.healthy, true);
  assert.equal(r1.state.seqnumber, '77');
  assert.equal(md5(fs.readFileSync(p1)), md5Before);
  assert.equal(md5(fs.readFileSync(c1)), copyBefore);
  assert.deepEqual(fs.readdirSync(path.join(f1.runtime, 'conf', VTID)).sort(), [`${VTID}.ini`, `${VTID}.ini_copia`]);

  const f2 = fixture({ stateContent: '', copyContent: state('10') });
  const r2 = guard.guardStateOnStart(f2.runtime, VTID);
  assert.equal(r2.restored, false);
  assert.equal(r2.snapshot, null);
  assert.equal(r2.state.healthy, false);
  assert.equal(r2.state.reason, 'empty');
  assert.equal(fs.statSync(guard.stateFilePath(f2.runtime, VTID)).size, 0);
  assert.deepEqual(fs.readdirSync(path.join(f2.runtime, 'conf', VTID)).sort(), [`${VTID}.ini`, `${VTID}.ini_copia`]);

  const f3 = fixture();
  const r3 = guard.guardStateOnStart(f3.runtime, VTID);
  assert.equal(r3.restored, false);
  assert.equal(r3.snapshot, null);
  assert.equal(r3.state.exists, false);
  assert.equal(fs.existsSync(guard.stateFilePath(f3.runtime, VTID)), false);

  const r4 = guard.guardStateOnStart(f3.runtime, '');
  assert.deepEqual(r4, { restored: false, snapshot: null, state: null, action: 'none', error: null });
});

test('setSeqNum indica que la secuencia es gestionada por VPOS y deja intactos los archivos', async () => {
  const { runtime } = fixture({ stateContent: state('14'), copyContent: state('14') });
  const iniBefore = fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'utf8');
  const stateBefore = fs.readFileSync(guard.stateFilePath(runtime, VTID), 'latin1');
  const copyBefore = fs.readFileSync(`${guard.stateFilePath(runtime, VTID)}_copia`, 'latin1');

  const res = await manager.setSeqNum(runtime, 700);
  assert.equal(res.success, false);
  assert.match(res.error, /gestionada directamente por el componente VPOS/i);
  assert.equal(fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'utf8'), iniBefore);
  assert.equal(fs.readFileSync(guard.stateFilePath(runtime, VTID), 'latin1'), stateBefore);
  assert.equal(fs.readFileSync(`${guard.stateFilePath(runtime, VTID)}_copia`, 'latin1'), copyBefore);
});

test('ensureVoucherDirs crea la base de [path] y sus subcarpetas (incluyendo logs), y prueba escritura', () => {
  const { root, runtime } = fixture();
  const base = path.join(root, 'voucher');
  assert.equal(guard.resolveVoucherBase(runtime), base);
  const r = guard.ensureVoucherDirs(runtime);
  assert.equal(r.ok, true);
  assert.equal(r.base, base);
  assert.equal(r.created.length, 4);
  assert.ok(fs.existsSync(path.join(base, 'vouchers')));
  assert.ok(fs.existsSync(path.join(base, 'archivosControl')));
  assert.ok(fs.existsSync(path.join(base, 'logs')));
  assert.equal(guard.ensureVoucherDirs(runtime).created.length, 0);
  const i = guard.inspectVoucherDirs(runtime);
  assert.equal(i.exists, true);
  assert.equal(i.writable, true);
  assert.deepEqual(i.missing, []);
});

test('ensureVoucherDirs reporta sin lanzar cuando la ruta no se puede crear', () => {
  const { root, runtime } = fixture();
  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, 'x');
  const r = guard.ensureVoucherDirs(runtime, () => {}, blocked);
  assert.equal(r.ok, false);
  assert.ok(r.error);
  const i = guard.inspectVoucherDirs(runtime, blocked);
  assert.equal(i.writable, false);
});

// ─── Archivos de configuración base (conf/*.ini) ────────────────────────────

const GOOD_CONF = '[server]\r\nhost=\r\nport=\r\n\r\n[SeqNum]\r\nseqnum=1\r\n\r\n[vtid]\r\nvtid=\r\nid=\r\n\r\n[path]\r\npath=C:\\voucher\\\r\npathtimer=C:\\timer\\\r\n';
const GOOD_UNIVERSAL = '[COMPRA_MEDIOS_PAGO]\r\nactivo=0\r\n';

const confFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-conf-'));
  roots.push(root);
  const source = path.join(root, 'resources', 'vpos-rest');
  const runtime = path.join(root, 'userData', 'vpos-rest');
  for (const base of [source, runtime]) {
    fs.mkdirSync(path.join(base, 'conf', 'verifone'), { recursive: true });
    fs.writeFileSync(path.join(base, 'conf', 'vposconf.ini'), GOOD_CONF, 'latin1');
    fs.writeFileSync(path.join(base, 'conf', 'vposuniversal.ini'), GOOD_UNIVERSAL, 'latin1');
    fs.writeFileSync(path.join(base, 'conf', 'vposerror.ini'), '[codretorno]\r\n00=APROBADA\r\n', 'latin1');
    fs.writeFileSync(path.join(base, 'conf', 'winpos.ini'), '');
    fs.writeFileSync(path.join(base, 'conf', 'verifone', 'verifone.ini'), '[x]\r\n', 'latin1');
  }
  return { root, source, runtime, conf: (n) => path.join(runtime, 'conf', n) };
};

test('inspectConfigFile verifica archivos válidos, en ceros, vacíos, sin secciones y ausentes', () => {
  const { conf } = confFixture();
  const sections = guard.CONFIG_REQUIRED_SECTIONS['vposconf.ini'];
  assert.equal(guard.inspectConfigFile(conf('vposconf.ini'), sections).healthy, true);

  fs.writeFileSync(conf('vposconf.ini'), Buffer.concat([Buffer.from('[server]\r\n'), Buffer.alloc(11208)]));
  let r = guard.inspectConfigFile(conf('vposconf.ini'), sections);
  assert.equal(r.healthy, false);
  assert.equal(r.reason, 'nulls');
  assert.equal(r.nulls, 11208);

  fs.writeFileSync(conf('vposconf.ini'), '');
  assert.equal(guard.inspectConfigFile(conf('vposconf.ini'), sections).reason, 'empty');

  fs.writeFileSync(conf('vposconf.ini'), '[server]\r\nhost=x\r\n');
  r = guard.inspectConfigFile(conf('vposconf.ini'), sections);
  assert.equal(r.reason, 'no-sections');
  assert.deepEqual(r.missingSections, ['vtid', 'path', 'SeqNum']);

  fs.rmSync(conf('vposconf.ini'));
  assert.equal(guard.inspectConfigFile(conf('vposconf.ini'), sections).reason, 'missing');
});

test('healConfigFiles repone vposconf.ini ilegible desde la distribución, conserva hasta 3 .bak-* y respeta conf/<VTID>/', async () => {
  const { source, runtime, conf } = confFixture();
  fs.mkdirSync(path.join(runtime, 'conf', VTID), { recursive: true });
  fs.writeFileSync(guard.stateFilePath(runtime, VTID), Buffer.alloc(32));

  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(conf('vposconf.ini'), Buffer.alloc(100 + i));
    const r = guard.healConfigFiles(source, runtime);
    assert.equal(r.ok, true);
    assert.deepEqual(r.healed, [{ name: 'vposconf.ini', reason: 'nulls' }]);
    await new Promise((res) => setTimeout(res, 5));
  }
  assert.equal(fs.readFileSync(conf('vposconf.ini'), 'latin1'), GOOD_CONF);
  const kept = fs.readdirSync(path.join(runtime, 'conf')).filter((n) => n.startsWith('vposconf.ini.bak-'));
  assert.equal(kept.length, 3);
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'conf', VTID)), [`${VTID}.ini`]);
  assert.equal(fs.statSync(guard.stateFilePath(runtime, VTID)).size, 32);
});

test('writeFileSafe omite escritura sin cambios, escribe atómicamente y retira .tmp si renameSync falla', () => {
  const { runtime, conf } = confFixture();
  const f = conf('vposconf.ini');
  const before = fs.statSync(f).mtimeMs;
  assert.equal(guard.writeFileSafe(f, GOOD_CONF, 'latin1'), false);
  assert.equal(fs.statSync(f).mtimeMs, before);
  assert.equal(guard.writeFileSafe(f, GOOD_CONF + 'x=1\r\n', 'latin1'), true);
  assert.equal(fs.readFileSync(f, 'latin1'), GOOD_CONF + 'x=1\r\n');
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'conf')).filter((n) => n.includes('.tmp-')), []);

  const origRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('EACCES mock'); };
  try {
    assert.throws(() => guard.writeFileSafe(f, GOOD_CONF + 'y=2\r\n', 'latin1'), /EACCES mock/);
  } finally {
    fs.renameSync = origRename;
  }
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'conf')).filter((n) => n.includes('.tmp-')), []);
});

test('resolveTimerDir lee pathtimer del ini y cae a C:\\timer', () => {
  const { runtime, conf } = confFixture();
  assert.equal(guard.resolveTimerDir(runtime), 'C:\\timer');
  fs.writeFileSync(conf('vposconf.ini'), '[path]\r\npath=D:\\v\\\r\npathtimer=D:\\t\\\r\n');
  assert.equal(guard.resolveTimerDir(runtime), 'D:\\t');
  fs.writeFileSync(conf('vposconf.ini'), Buffer.alloc(40));
  assert.equal(guard.resolveTimerDir(runtime), 'C:\\timer');
});
