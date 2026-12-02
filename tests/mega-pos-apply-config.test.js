// node --test tests/mega-pos-apply-config.test.js
// applyConfigToIni & applyPinpadVerifone: lo que el settings de la caja escribe en vposconf.ini.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _internals: { applyConfigToIni, applyPinpadVerifone, resolvePinpadSections } } = require('../mega-pos-manager');
const { normalizeMegaPos } = require('../titaniopos-settings-file');

const INI = [
  '[server]', 'host=200.71.151.226', 'port=24300', '',
  '[SeqNum]', 'seqnum=1', '',
  '[vtid]', 'vtid=GTGUARA07', 'id=0007', '',
  '[SSL]', 'active=0', '',
].join('\r\n');

const INI_WITH_PINPAD = [
  INI,
  '[driverComunicacionSerial]', 'driverComunicacionSerial=0', '',
  '[pinpad]', 'marca=VERIFONE', 'tipoPuerto=USB', 'dataSensibleEncriptada=1', 'puerto=COM9', '',
  '[pinpad-verifone]', 'modelo=ENGAGE', 'comandosNuevos=1', 'tipoPinblock=DUKPT', 'mantenerConexion=1', '',
].join('\r\n');

const fixture = (content = INI) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-apply-'));
  fs.mkdirSync(path.join(runtime, 'conf'));
  fs.writeFileSync(path.join(runtime, 'conf', 'vposconf.ini'), content);
  return runtime;
};
const section = (runtime, name) => {
  const txt = fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'utf8');
  const m = txt.match(new RegExp(`\\[${name}\\]\\r?\\n([^[]*)`, 'i'));
  return Object.fromEntries(m[1].trim().split(/\r?\n/).filter(Boolean).map((l) => l.split('=')));
};

test('escribe host/puerto/ssl y la identidad de la caja', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ serverHost: 'ssl.megasoftve.com', serverPort: '4772', ssl: true, vtid: 'GTMARA01', id: '0001' }));
  assert.deepEqual(section(r, 'server'), { host: 'ssl.megasoftve.com', port: '4772' });
  assert.deepEqual(section(r, 'SSL'), { active: '1' });
  assert.deepEqual(section(r, 'vtid'), { vtid: 'GTMARA01', id: '0001' });
  fs.rmSync(r, { recursive: true, force: true });
});

test('VTID vacío en el settings SÍ limpia el ini (antes quedaba el terminal anterior)', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ vtid: '', id: '' }));
  assert.deepEqual(section(r, 'vtid'), { vtid: '', id: '' });
  // host/puerto nunca quedan vacíos: normalizeMegaPos cae al Merchant por defecto.
  assert.deepEqual(section(r, 'server'), { host: 'ssl.megasoftve.com', port: '4772' });
  fs.rmSync(r, { recursive: true, force: true });
});

test('no toca otras secciones (SeqNum queda igual)', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ vtid: 'X' }));
  assert.deepEqual(section(r, 'SeqNum'), { seqnum: '1' });
  fs.rmSync(r, { recursive: true, force: true });
});

test('applyPinpadVerifone aplica defaults ENGAGE/DUKPT cuando faltan campos pinpad', () => {
  const r = fixture();
  const cfg = normalizeMegaPos({ vtid: 'GTMARA01' });
  applyPinpadVerifone(r, cfg);
  assert.deepEqual(section(r, 'pinpad'), {
    marca: 'VERIFONE',
    tipoPuerto: 'USB',
    dataSensibleEncriptada: '1',
  });
  assert.deepEqual(section(r, 'pinpad-verifone'), {
    modelo: 'ENGAGE',
    puerto: 'USB',
    comandosNuevos: '1',
    tipoPinblock: 'DUKPT',
    dataSensibleEncriptada: '1',
    mantenerConexion: '1',
  });
  assert.deepEqual(section(r, 'driverComunicacionSerial'), {
    driverComunicacionSerial: '1',
  });
  fs.rmSync(r, { recursive: true, force: true });
});

test('applyPinpadVerifone aplica perfil Banesco (comandosNuevos=0, TRIPLEDES, dataSensibleEncriptada=0) preservando otras claves de [pinpad]', () => {
  const r = fixture(INI_WITH_PINPAD);
  const cfg = normalizeMegaPos({
    pinpadModel: 'EVO',
    pinpadPort: 'RS232',
    pinpadNewCommands: false,
    pinpadPinblock: 'TRIPLEDES',
    pinpadEncryptData: false,
    pinpadKeepConnection: true,
    serialDriver: true,
  });
  applyPinpadVerifone(r, cfg);
  assert.deepEqual(section(r, 'pinpad'), {
    marca: 'VERIFONE',
    tipoPuerto: 'RS232',
    dataSensibleEncriptada: '0',
    puerto: 'COM9',
  });
  assert.deepEqual(section(r, 'pinpad-verifone'), {
    modelo: 'EVO',
    comandosNuevos: '0',
    tipoPinblock: 'TRIPLEDES',
    mantenerConexion: '1',
    puerto: 'RS232',
    dataSensibleEncriptada: '0',
  });
  assert.deepEqual(section(r, 'driverComunicacionSerial'), {
    driverComunicacionSerial: '1',
  });
  fs.rmSync(r, { recursive: true, force: true });
});

test('resolvePinpadSections y normalizeMegaPos sanean valores raros y conservan defaults', () => {
  const banesco = normalizeMegaPos({
    pinpadModel: ' engage ',
    pinpadPort: 'usb',
    pinpadNewCommands: '0',
    pinpadPinblock: 'tripledes',
    pinpadEncryptData: 0,
    pinpadKeepConnection: 'false',
    serialDriver: '0',
  });
  assert.equal(banesco.pinpadModel, 'ENGAGE');
  assert.equal(banesco.pinpadPort, 'USB');
  assert.equal(banesco.pinpadNewCommands, false);
  assert.equal(banesco.pinpadPinblock, 'TRIPLEDES');
  assert.equal(banesco.pinpadEncryptData, false);
  assert.equal(banesco.pinpadKeepConnection, false);
  assert.equal(banesco.serialDriver, false);

  assert.deepEqual(resolvePinpadSections(banesco), {
    pinpad: { marca: 'VERIFONE', tipoPuerto: 'USB', dataSensibleEncriptada: '0' },
    'pinpad-verifone': {
      modelo: 'ENGAGE',
      puerto: 'USB',
      comandosNuevos: '0',
      tipoPinblock: 'TRIPLEDES',
      dataSensibleEncriptada: '0',
      mantenerConexion: '0',
    },
    driverComunicacionSerial: { driverComunicacionSerial: '0' },
  });

  const fallback = normalizeMegaPos({ pinpadModel: 'OTRO', pinpadPort: 'COM', pinpadPinblock: 'AES' });
  assert.equal(fallback.pinpadModel, 'ENGAGE');
  assert.equal(fallback.pinpadPort, 'USB');
  assert.equal(fallback.pinpadPinblock, 'DUKPT');
  assert.equal(fallback.pinpadNewCommands, true);
  assert.equal(fallback.pinpadEncryptData, true);
  assert.equal(fallback.pinpadKeepConnection, true);
  assert.equal(fallback.serialDriver, true);
});
