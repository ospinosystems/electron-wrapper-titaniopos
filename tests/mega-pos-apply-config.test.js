// node --test tests/mega-pos-apply-config.test.js
// Pruebas de applyConfigToIni, applyPinpadVerifone, applyAllConfigToIni y
// applyVposUniversalActivation bajo el esquema VPOS 3.16.0 (CRLF e idempotencia).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoots = [];
const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-apply-log-'));
tempRoots.push(tempLogDir);
process.env.TITANIOPOS_MEGA_POS_LOG_FILE = path.join(tempLogDir, 'test-mega-pos.log');

after(() => {
  for (const r of tempRoots) fs.rmSync(r, { recursive: true, force: true });
});

const {
  _internals: {
    applyAllConfigToIni,
    applyConfigToIni,
    applyPinpadVerifone,
    applyVposUniversalActivation,
    resolvePinpadSections,
  },
} = require('../mega-pos-manager');
const { normalizeMegaPos } = require('../titaniopos-settings-file');

const INI = [
  '[server]', 'host=200.71.151.226', 'port=24300', '',
  '[SeqNum]', 'seqnum=1', '',
  '[vtid]', 'vtid=VTERM007', 'id=0007', '',
  '[SSL]', 'active=0', '',
].join('\r\n');

const INI_WITH_PINPAD = [
  INI,
  '[driverComunicacionSerial]', 'driverComunicacionSerial=0', '',
  '[pinpad]', 'marca=VERIFONE', 'tipoPuerto=USB', 'dataSensibleEncriptada=1', 'puerto=COM9', '',
  '[pinpad-verifone]', 'modelo=ENGAGE', 'comandosNuevos=1', 'tipoPinblock=DUKPT', 'mantenerConexion=1', '',
].join('\r\n');

const INI_WITH_EXTRA_VERIFONE_KEYS = [
  INI,
  '[driverComunicacionSerial]', 'driverComunicacionSerial=1', '',
  '[pinpad]', 'marca=VERIFONE', 'tipoPuerto=USB', 'dataSensibleEncriptada=1', 'puerto=COM9', '',
  '[pinpad-verifone]',
  'modelo=ENGAGE',
  'comandosNuevos=1',
  'tipoPinblock=DUKPT',
  'mantenerConexion=1',
  '',
  'puerto=USB',
  'dataSensibleEncriptada=1',
  '[pinpad-datos]',
  'datos=',
  '',
].join('\r\n');

const fixture = (content = INI) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'vpos-apply-'));
  tempRoots.push(runtime);
  fs.mkdirSync(path.join(runtime, 'conf'));
  fs.writeFileSync(path.join(runtime, 'conf', 'vposconf.ini'), content, 'utf8');
  return runtime;
};

const section = (runtime, name) => {
  const txt = fs.readFileSync(path.join(runtime, 'conf', 'vposconf.ini'), 'utf8');
  const m = txt.match(new RegExp(`\\[${name}\\]\\r?\\n([^[]*)`, 'i'));
  return Object.fromEntries(m[1].trim().split(/\r?\n/).filter(Boolean).map((l) => l.split('=')));
};

test('escribe host/puerto/ssl y la identidad de la caja preservando CRLF', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ serverHost: 'ssl.megasoftve.com', serverPort: '4772', ssl: true, vtid: 'VTERM001', id: '0001' }));
  assert.deepEqual(section(r, 'server'), { host: 'ssl.megasoftve.com', port: '4772' });
  assert.deepEqual(section(r, 'SSL'), { active: '1' });
  assert.deepEqual(section(r, 'vtid'), { vtid: 'VTERM001', id: '0001' });
  const raw = fs.readFileSync(path.join(r, 'conf', 'vposconf.ini'), 'utf8');
  assert.ok(raw.includes('\r\n'), 'debe preservar CRLF');
  assert.equal(/(?<!\r)\n/.test(raw), false, 'no debe mezclar LF sueltos');
});

test('VTID vacío en settings deja [vtid] vacío en el archivo ini', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ vtid: '', id: '' }));
  assert.deepEqual(section(r, 'vtid'), { vtid: '', id: '' });
  assert.deepEqual(section(r, 'server'), { host: 'ssl.megasoftve.com', port: '4772' });
});

test('conserva intactas otras secciones (SeqNum permanece sin cambios)', () => {
  const r = fixture();
  applyConfigToIni(r, normalizeMegaPos({ vtid: 'X' }));
  assert.deepEqual(section(r, 'SeqNum'), { seqnum: '1' });
});

test('applyPinpadVerifone aplica el esquema VPOS 3.16.0 (puerto y dataSensibleEncriptada bajo [pinpad])', () => {
  const r = fixture();
  const cfg = normalizeMegaPos({ vtid: 'VTERM001' });
  applyPinpadVerifone(r, cfg);
  assert.deepEqual(section(r, 'pinpad'), {
    marca: 'VERIFONE',
    tipoPuerto: 'USB',
    dataSensibleEncriptada: '1',
  });
  assert.deepEqual(section(r, 'pinpad-verifone'), {
    modelo: 'ENGAGE',
    comandosNuevos: '1',
    tipoPinblock: 'DUKPT',
    mantenerConexion: '1',
  });
  assert.deepEqual(section(r, 'driverComunicacionSerial'), {
    driverComunicacionSerial: '1',
  });
});

test('applyPinpadVerifone omite claves de [pinpad] si aparecen duplicadas dentro de [pinpad-verifone]', () => {
  const r = fixture(INI_WITH_EXTRA_VERIFONE_KEYS);
  const cfg = normalizeMegaPos({ vtid: 'VTERM007' });
  const wrote = applyPinpadVerifone(r, cfg);
  assert.equal(wrote, true);
  assert.deepEqual(section(r, 'pinpad-verifone'), {
    modelo: 'ENGAGE',
    comandosNuevos: '1',
    tipoPinblock: 'DUKPT',
    mantenerConexion: '1',
  });
  assert.deepEqual(section(r, 'pinpad'), {
    marca: 'VERIFONE',
    tipoPuerto: 'USB',
    dataSensibleEncriptada: '1',
    puerto: 'COM9',
  });
  assert.equal(applyPinpadVerifone(r, cfg), false);
});

test('applyPinpadVerifone aplica perfil Banesco preservando otras claves de [pinpad]', () => {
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
  });
  assert.deepEqual(section(r, 'driverComunicacionSerial'), {
    driverComunicacionSerial: '1',
  });
});

test('applyAllConfigToIni aplica tienda + pinpad en una sola escritura atómica, preserva CRLF y es idempotente', () => {
  const r = fixture(INI_WITH_EXTRA_VERIFONE_KEYS);
  const iniPath = path.join(r, 'conf', 'vposconf.ini');
  const cfg = normalizeMegaPos({ serverHost: 'ssl.megasoftve.com', serverPort: '4772', ssl: true, vtid: 'VTERM007', id: '0008' });

  assert.equal(applyAllConfigToIni(r, cfg), true);
  assert.deepEqual(section(r, 'server'), { host: 'ssl.megasoftve.com', port: '4772' });
  assert.deepEqual(section(r, 'vtid'), { vtid: 'VTERM007', id: '0008' });
  assert.deepEqual(section(r, 'SSL'), { active: '1' });
  assert.deepEqual(section(r, 'pinpad-verifone'), {
    modelo: 'ENGAGE',
    comandosNuevos: '1',
    tipoPinblock: 'DUKPT',
    mantenerConexion: '1',
  });
  const raw = fs.readFileSync(iniPath, 'utf8');
  assert.ok(raw.includes('\r\n'));
  assert.equal(/(?<!\r)\n/.test(raw), false);

  const mtimeBefore = fs.statSync(iniPath).mtimeMs;
  assert.equal(applyAllConfigToIni(r, cfg), false, 'segunda pasada no debe reescribir en disco');
  assert.equal(fs.statSync(iniPath).mtimeMs, mtimeBefore);
});

test('applyVposUniversalActivation activa COMPRA_MEDIOS_PAGO preservando CRLF y sin reescribir si ya está activo', () => {
  const r = fixture();
  const uniPath = path.join(r, 'conf', 'vposuniversal.ini');
  fs.writeFileSync(uniPath, '[OTRA]\r\nfoo=bar\r\n\r\n[COMPRA_MEDIOS_PAGO]\r\nactivo=0\r\n', 'utf8');
  assert.equal(applyVposUniversalActivation(r), true);
  const raw = fs.readFileSync(uniPath, 'utf8');
  assert.equal(raw, '[OTRA]\r\nfoo=bar\r\n\r\n[COMPRA_MEDIOS_PAGO]\r\nactivo=1\r\n');
  assert.equal(applyVposUniversalActivation(r), false);
});

test('resolvePinpadSections y normalizeMegaPos normalizan valores y conservan defaults 3.16.0', () => {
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
      comandosNuevos: '0',
      tipoPinblock: 'TRIPLEDES',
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
