// node --test tests/mega-pos-logs.test.js
// Configuración de logging de VPOS 3.16.0:
// - orden de log4j-api, log4j-core y log4j-1.2-api al inicio del classpath
// - deduplicación por nombre de archivo entre lib/ y lib_rest/
// - argumento -Dlog4j.configurationFile cuando existe conf/log4j2.xml
// - rotación por tamaño de titaniopos-mega-pos.log (5 MB, 1 respaldo .1)
// - presencia de 'logs' en VOUCHER_SUBDIRS
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const roots = [];
const mkTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
const testLogDir = mkTempDir('vpos-logs-env-');
process.env.TITANIOPOS_MEGA_POS_LOG_FILE = path.join(testLogDir, 'wrapper.log');

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const { _internals } = require('../mega-pos-manager');
const guard = require('../mega-pos-state-guard');

const {
  prioritizeClasspath,
  buildClasspath,
  buildJavaArgs,
  rotateLogIfNeeded,
  appendLogLine,
  getLogFile,
  MAX_LOG_BYTES,
} = _internals;

test('buildClasspath leyendo classpathRest.txt coloca log4j-api, log4j-core y log4j-1.2-api en 0, 1, 2 y deduplica lib_rest/log4j-*', () => {
  const dir = mkTempDir('vpos-cp-file-');
  const raw = [
    '.\\lib\\Bematech.jar',
    '.\\lib\\cliente-tokenizador-0.0.1-SNAPSHOT-jar-with-dependencies.jar',
    '.\\lib\\log4j-1.2-api-2.17.2.jar',
    '.\\lib\\log4j-api-2.17.2.jar',
    '.\\lib\\log4j-core-2.17.2.jar',
    '.\\lib\\Bematech.jar',
    '.\\lib_rest\\log4j-api-2.17.2.jar',
    '.\\lib_rest\\log4j-core-2.17.2.jar',
    '.\\lib_rest\\vposrestservice.jar',
  ].join(';');
  fs.writeFileSync(path.join(dir, 'classpathRest.txt'), raw, 'utf8');

  const entries = buildClasspath(dir).split(path.delimiter);
  assert.equal(path.basename(entries[0]), 'log4j-api-2.17.2.jar');
  assert.equal(entries[0], path.resolve(dir, 'lib', 'log4j-api-2.17.2.jar'));
  assert.equal(path.basename(entries[1]), 'log4j-core-2.17.2.jar');
  assert.equal(entries[1], path.resolve(dir, 'lib', 'log4j-core-2.17.2.jar'));
  assert.equal(path.basename(entries[2]), 'log4j-1.2-api-2.17.2.jar');
  assert.equal(entries[2], path.resolve(dir, 'lib', 'log4j-1.2-api-2.17.2.jar'));

  assert.equal(entries.filter((p) => path.basename(p).toLowerCase() === 'log4j-api-2.17.2.jar').length, 1);
  assert.equal(entries.filter((p) => path.basename(p).toLowerCase() === 'log4j-core-2.17.2.jar').length, 1);
  assert.equal(entries.filter((p) => path.basename(p).toLowerCase() === 'log4j-1.2-api-2.17.2.jar').length, 1);

  const tokIdx = entries.findIndex((p) => path.basename(p).startsWith('cliente-tokenizador-'));
  assert.ok(tokIdx > 2, `cliente-tokenizador debe ir después de los 3 log4j (idx=${tokIdx})`);

  const bematechCount = entries.filter((p) => path.basename(p) === 'Bematech.jar').length;
  assert.equal(bematechCount, 1);
  const bematechIdx = entries.findIndex((p) => path.basename(p) === 'Bematech.jar');
  const vposIdx = entries.findIndex((p) => path.basename(p) === 'vposrestservice.jar');
  assert.ok(bematechIdx < tokIdx && tokIdx < vposIdx);
});

test('buildClasspath en modo directorio (sin classpathRest.txt) ordena log4j primero y deduplica lib_rest', () => {
  const dir = mkTempDir('vpos-cp-dir-');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib_rest'), { recursive: true });
  for (const f of [
    'Bematech.jar',
    'cliente-tokenizador-0.0.1-SNAPSHOT-jar-with-dependencies.jar',
    'log4j-1.2-api-2.17.2.jar',
    'log4j-api-2.17.2.jar',
    'log4j-core-2.17.2.jar',
  ]) {
    fs.writeFileSync(path.join(dir, 'lib', f), 'jar');
  }
  fs.writeFileSync(path.join(dir, 'lib_rest', 'log4j-api-2.17.2.jar'), 'jar');
  fs.writeFileSync(path.join(dir, 'lib_rest', 'log4j-core-2.17.2.jar'), 'jar');
  fs.writeFileSync(path.join(dir, 'lib_rest', 'vposrestservice.jar'), 'jar');

  const entries = buildClasspath(dir).split(path.delimiter);
  assert.equal(path.basename(entries[0]), 'log4j-api-2.17.2.jar');
  assert.equal(path.basename(entries[1]), 'log4j-core-2.17.2.jar');
  assert.equal(path.basename(entries[2]), 'log4j-1.2-api-2.17.2.jar');
  assert.equal(entries.filter((p) => path.basename(p).startsWith('log4j-')).length, 3);
  const tokIdx = entries.findIndex((p) => path.basename(p).startsWith('cliente-tokenizador-'));
  assert.ok(tokIdx > 2);
});

test('buildClasspath contra la distribución vpos-rest ordena log4j-api/core/1.2-api primero sin duplicados', () => {
  const realDir = path.join(__dirname, '..', 'vpos-rest');
  const entries = buildClasspath(realDir).split(path.delimiter);
  assert.equal(path.basename(entries[0]), 'log4j-api-2.17.2.jar');
  assert.equal(path.basename(entries[1]), 'log4j-core-2.17.2.jar');
  assert.equal(path.basename(entries[2]), 'log4j-1.2-api-2.17.2.jar');
  assert.equal(entries.filter((p) => path.basename(p).startsWith('log4j-')).length, 3);
  const tokIdx = entries.findIndex((p) => path.basename(p).includes('cliente-tokenizador'));
  assert.ok(tokIdx > 2);
});

test('prioritizeClasspath deduplica insensible a mayúsculas en Windows y preserva el orden del resto', () => {
  const out = prioritizeClasspath([
    'C:\\app\\lib\\a.jar',
    'C:\\app\\lib\\b.jar',
    'c:\\app\\lib\\A.jar',
    'C:\\app\\lib\\log4j-core-2.17.2.jar',
    'C:\\app\\lib\\log4j-api-2.17.2.jar',
    'C:\\app\\lib_rest\\log4j-api-2.17.2.jar',
    'C:\\app\\lib_rest\\LOG4J-CORE-2.17.2.jar',
  ]);
  assert.equal(path.basename(out[0]), 'log4j-api-2.17.2.jar');
  assert.equal(path.basename(out[1]), 'log4j-core-2.17.2.jar');
  assert.equal(out.length, process.platform === 'win32' ? 4 : 5);
  assert.equal(out[2], 'C:\\app\\lib\\a.jar');
  assert.equal(out[3], 'C:\\app\\lib\\b.jar');
});

test('buildJavaArgs incluye -Dlog4j.configurationFile cuando existe conf/log4j2.xml y lo omite si falta', () => {
  const dir = mkTempDir('vpos-args-');
  const withoutXml = buildJavaArgs(dir, 'cp-test');
  assert.deepEqual(withoutXml, ['-classpath', 'cp-test', 've.com.megasoft.vpos.service.VposWebService']);

  fs.mkdirSync(path.join(dir, 'conf'), { recursive: true });
  const xmlPath = path.resolve(dir, 'conf', 'log4j2.xml');
  fs.writeFileSync(xmlPath, '<Configuration/>', 'utf8');
  const withXml = buildJavaArgs(dir, 'cp-test');
  assert.equal(withXml[0], `-Dlog4j.configurationFile=${xmlPath}`);
  assert.deepEqual(withXml.slice(1), ['-classpath', 'cp-test', 've.com.megasoft.vpos.service.VposWebService']);
});

test('getLogFile respeta TITANIOPOS_MEGA_POS_LOG_FILE para aislar logs en pruebas', () => {
  assert.equal(getLogFile(), path.join(testLogDir, 'wrapper.log'));
});

test('rotación de titaniopos-mega-pos.log: rota a .1 al superar el tope y mantiene 1 respaldo', () => {
  assert.equal(MAX_LOG_BYTES, 5 * 1024 * 1024);
  const dir = mkTempDir('vpos-log-rot-');
  const logFile = path.join(dir, 'titaniopos-mega-pos.log');
  const backupFile = `${logFile}.1`;

  appendLogLine('linea-1', logFile, 128);
  assert.equal(fs.existsSync(backupFile), false);
  assert.match(fs.readFileSync(logFile, 'utf8'), /linea-1/);

  fs.writeFileSync(logFile, 'A'.repeat(200), 'utf8');
  appendLogLine('linea-2', logFile, 128);
  assert.equal(fs.existsSync(backupFile), true);
  assert.equal(fs.readFileSync(backupFile, 'utf8'), 'A'.repeat(200));
  assert.match(fs.readFileSync(logFile, 'utf8'), /linea-2/);
  assert.ok(fs.statSync(logFile).size < 128);

  fs.writeFileSync(logFile, 'B'.repeat(200), 'utf8');
  appendLogLine('linea-3', logFile, 128);
  assert.equal(fs.readFileSync(backupFile, 'utf8'), 'B'.repeat(200));
  assert.match(fs.readFileSync(logFile, 'utf8'), /linea-3/);
  assert.equal(fs.existsSync(`${logFile}.2`), false);
});

test('rotación y escritura toleran errores de bloqueo en Windows sin lanzar excepciones', () => {
  const fakeFs = {
    statSync: () => ({ size: 99999999 }),
    existsSync: () => true,
    unlinkSync: () => { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; },
    renameSync: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
    appendFileSync: () => { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; },
  };
  assert.equal(rotateLogIfNeeded('C:\\fake\\mega.log', 100, fakeFs), false);
  assert.doesNotThrow(() => appendLogLine('hola', 'C:\\fake\\mega.log', 100, fakeFs));
});

test('VOUCHER_SUBDIRS incluye logs y ensureVoucherDirs crea y valida escritura en logs', () => {
  assert.ok(Array.isArray(guard.VOUCHER_SUBDIRS));
  assert.ok(guard.VOUCHER_SUBDIRS.includes('logs'));

  const dir = mkTempDir('vpos-voucher-logs-');
  const base = path.join(dir, 'voucher');
  const r = guard.ensureVoucherDirs(dir, () => {}, base);
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(path.join(base, 'logs')));
  const info = guard.inspectVoucherDirs(dir, base);
  assert.equal(info.writable, true);
  assert.deepEqual(info.missing, []);
});
