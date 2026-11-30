// node --test tests/printer-direct-pilot.test.js
// Retiro del modo directo (PILOT_ALL = false), aseguramiento de modo normal y vigilante (> 3 min).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const {
  PILOT_ALL,
  isPilotMatch,
  applyPrinterDirectPilot,
  setPrinterDirectMode,
} = require('../printer-direct-pilot');

const LIST = [{ store: 'calabozo2', host: 'caja1' }];

test('match: tienda + equipo, sin distinguir mayúsculas ni espacios', () => {
  assert.equal(isPilotMatch('calabozo2', 'caja1', LIST, false), true);
  assert.equal(isPilotMatch(' Calabozo2 ', 'CAJA1', LIST, false), true);
  assert.equal(isPilotMatch('calabozo2', 'caja2', LIST, false), false);
  assert.equal(isPilotMatch('calabozo', 'caja1', LIST, false), false);
  assert.equal(isPilotMatch('', 'caja1', LIST, false), false);
  assert.equal(isPilotMatch('calabozo2', '', LIST, false), false);
  assert.equal(isPilotMatch(null, undefined, LIST, false), false);
});

test('PILOT_ALL = false: modo directo retirado de la flota por defecto', () => {
  assert.equal(PILOT_ALL, false);
  assert.equal(isPilotMatch('otra', 'cajaX', LIST), false);
  assert.equal(isPilotMatch('otra', 'cajaX', LIST, true), true);
});

function fakeSettings(initial) {
  const state = JSON.parse(JSON.stringify(initial));
  const writes = [];
  return {
    writes,
    readSettings: () => JSON.parse(JSON.stringify(state)),
    writeSettings: (_app, next) => { writes.push(JSON.parse(JSON.stringify(next))); Object.assign(state, next); return next; },
  };
}

test('caja fuera de piloto con PILOT_ALL=false (default): no enciende modo directo', () => {
  const settings = fakeSettings({ caja: { storeCode: 'elorza' }, printerDirectMode: { enabled: null } });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'CAJA8', list: LIST });
  assert.equal(r.changed, false);
  assert.equal(r.enabled, null);
  assert.equal(r.reason, 'not-pilot');
  assert.equal(settings.writes.length, 0);
});

test('caja piloto sin decisión previa (list explícito): escribe enabled=true una sola vez', () => {
  const settings = fakeSettings({ caja: { storeCode: 'calabozo2' }, printerDirectMode: { enabled: null, pilot: '', at: null } });
  const r1 = applyPrinterDirectPilot({}, { settings, hostname: 'CAJA1', list: LIST, all: false });
  assert.equal(r1.changed, true);
  assert.equal(r1.reason, 'pilot');
  assert.equal(settings.writes.length, 1);
  assert.equal(settings.writes[0].printerDirectMode.enabled, true);
  assert.equal(settings.writes[0].printerDirectMode.pilot, 'calabozo2/caja1');
  assert.ok(settings.writes[0].printerDirectMode.at);
  // Segunda pasada: ya decidido, no vuelve a escribir.
  const r2 = applyPrinterDirectPilot({}, { settings, hostname: 'CAJA1', list: LIST, all: false });
  assert.equal(r2.changed, false);
  assert.equal(r2.reason, 'already-set');
  assert.equal(settings.writes.length, 1);
});

test('caja que no es piloto: no escribe nada', () => {
  const settings = fakeSettings({ caja: { storeCode: 'elorza' }, printerDirectMode: { enabled: null } });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'caja1', list: LIST, all: false });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'not-pilot');
  assert.equal(settings.writes.length, 0);
});

test('decisión previa (false, puesta por soporte) nunca se pisa aunque sea piloto', () => {
  const settings = fakeSettings({ caja: { storeCode: 'calabozo2' }, printerDirectMode: { enabled: false } });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'caja1', list: LIST, all: false });
  assert.equal(r.changed, false);
  assert.equal(r.enabled, false);
  assert.equal(settings.writes.length, 0);
});

test('error leyendo el settings no lanza', () => {
  const settings = { readSettings: () => { throw new Error('disco'); }, writeSettings: () => {} };
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'caja1', list: LIST, all: false });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'error');
});

// ── Override explícito all=true y comando remoto printer_direct_mode ──────────

test('override all=true: una caja fuera de la lista se enciende marcada "all:"', () => {
  const settings = fakeSettings({ caja: { storeCode: 'elorza' }, printerDirectMode: { enabled: null } });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'CAJA8', list: LIST, all: true });
  assert.equal(r.changed, true);
  assert.equal(r.reason, 'fleet');
  assert.equal(settings.writes[0].printerDirectMode.enabled, true);
  assert.equal(settings.writes[0].printerDirectMode.pilot, 'all:elorza/caja8');
});

test('override all=true: una caja de la lista conserva su marca de piloto', () => {
  const settings = fakeSettings({ caja: { storeCode: 'calabozo2' }, printerDirectMode: { enabled: null } });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'caja1', list: LIST, all: true });
  assert.equal(r.reason, 'pilot');
  assert.equal(settings.writes[0].printerDirectMode.pilot, 'calabozo2/caja1');
});

test('override all=true: caja sin código de tienda también se enciende', () => {
  const settings = fakeSettings({ caja: {}, printerDirectMode: {} });
  const r = applyPrinterDirectPilot({}, { settings, hostname: 'DESKTOP-X', list: LIST, all: true });
  assert.equal(r.changed, true);
  assert.equal(settings.writes[0].printerDirectMode.pilot, 'all:/desktop-x');
});

test('comando remoto: apagar escribe enabled=false y all=true no lo vuelve a encender', () => {
  const settings = fakeSettings({ caja: { storeCode: 'elorza' }, printerDirectMode: { enabled: true, pilot: 'all:elorza/caja8' } });
  const r = setPrinterDirectMode({}, false, { settings });
  assert.deepEqual({ success: r.success, enabled: r.enabled, previous: r.previous }, { success: true, enabled: false, previous: true });
  assert.equal(settings.writes[0].printerDirectMode.enabled, false);
  assert.equal(settings.writes[0].printerDirectMode.pilot, 'remote');
  const again = applyPrinterDirectPilot({}, { settings, hostname: 'CAJA8', list: LIST, all: true });
  assert.equal(again.changed, false);
  assert.equal(again.reason, 'already-set');
  assert.equal(settings.writes.length, 1);
});

test('comando remoto: volver a encender y validar el valor', () => {
  const settings = fakeSettings({ caja: {}, printerDirectMode: { enabled: false } });
  assert.equal(setPrinterDirectMode({}, true, { settings }).enabled, true);
  assert.equal(settings.writes[0].printerDirectMode.enabled, true);
  assert.equal(setPrinterDirectMode({}, 'no', { settings }).success, false);
  assert.equal(settings.writes.length, 1);
});

// ── Retiro del modo directo en PowerShell y fallback ESC/POS ─────────────────

test('bin/printer-direct-mode.ps1 asegura modo normal sin depender de printerDirectMode', () => {
  const psPath = path.join(__dirname, '..', 'bin', 'printer-direct-mode.ps1');
  const src = fs.readFileSync(psPath, 'utf8');
  const codeOnly = src
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

  assert.match(codeOnly, /mode\s*=\s*'normal'/);
  assert.match(codeOnly, /\$ATTR_DIRECT\s*=\s*0x0002/);
  assert.match(codeOnly, /Invoke-PrintUi\s+\$f\.name\s+'-direct'/);
  assert.match(codeOnly, /Set-CimInstance\s+-InputObject\s+\$w\s+-Property\s+@\{\s*Direct\s*=\s*\$false\s*\}/);
  assert.match(codeOnly, /if\s*\(\$queued\s+-gt\s+0\)\s*\{\s*\$result\.spool\s*=\s*Restart-SpoolerClean\s*\}/);
  assert.doesNotMatch(codeOnly, /printerDirectMode/);
  assert.doesNotMatch(codeOnly, /'\+direct'/);
  assert.doesNotMatch(codeOnly, /Direct\s*=\s*\$true/);

  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath, '-PrinterName', '__TITANIO_TEST_NOEXIST__', '-DryRun'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.match(out, /DONE/);
  }
});

test('bin/printer-queue-watchdog.ps1 retira modo directo y purga tickets > 3 minutos', () => {
  const wdPath = path.join(__dirname, '..', 'bin', 'printer-queue-watchdog.ps1');
  const src = fs.readFileSync(wdPath, 'utf8');

  assert.match(src, /\$ATTR_DIRECT\s*=\s*0x0002/);
  assert.match(src, /\$STALE_MINUTES\s*=\s*3\b/);
  assert.match(src, /\$stillDirect/);
  assert.match(src, /printer-direct-mode\.ps1/);
  assert.match(src, /\$cutoff\s*=\s*\(Get-Date\)\.AddMinutes\(-\$STALE_MINUTES\)/);
  assert.match(src, /\$_\.SubmittedTime\s+-and\s+\$_\.SubmittedTime\s+-lt\s+\$cutoff/);
  assert.match(src, /Remove-PrintJob\s+-InputObject\s+\$j/);

  if (process.platform === 'win32') {
    // Valida el filtro de corte exacto (> 3 min borrado, <= 3 min conservado) en PowerShell.
    const psCheck = `
      $STALE_MINUTES = 3
      $now = Get-Date
      $cutoff = $now.AddMinutes(-$STALE_MINUTES)
      $jobs = @(
        [pscustomobject]@{ Id = 1; SubmittedTime = $now.AddMinutes(-4) },
        [pscustomobject]@{ Id = 2; SubmittedTime = $now.AddMinutes(-1) },
        [pscustomobject]@{ Id = 3; SubmittedTime = $null }
      )
      $stale = @($jobs | Where-Object { $_.SubmittedTime -and $_.SubmittedTime -lt $cutoff } | ForEach-Object { $_.Id })
      $stale -join ','
    `;
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCheck],
      { encoding: 'utf8', windowsHide: true }
    ).trim();
    assert.equal(out, '1');
  }
});

test('printer-handlers: error spoolerRejected de printWithDirect no reintenta por ESC/POS', async () => {
  const origLoad = Module._load;
  let escposCalled = false;

  const mockConfig = {
    loadConfig: () => ({ printerName: 'XP-58', method: 'direct', paperWidth: 58 }),
  };
  const mockMethods = {
    printWithESCPOS: async () => {
      escposCalled = true;
      return { success: true };
    },
    printWithNativeAPI: async () => ({ success: true }),
  };
  const mockDirect = {
    ensureHelper: async () => 'C:\\bin\\TitanioPOSRawPrintHelper.exe',
    printWithDirect: async () => {
      const err = new Error('No se pudo imprimir el ticket: la impresora no está disponible');
      err.spoolerRejected = true;
      throw err;
    },
    printRawBufferDirect: async () => ({ success: true }),
  };

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { ipcMain: { handle: () => {} } };
    if (request === './printer-config') return mockConfig;
    if (request === './printer-methods') return mockMethods;
    if (request === './printer-direct') return mockDirect;
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve('../printer-handlers')];
    const { printWithConfiguredPrinter } = require('../printer-handlers');
    const res = await printWithConfiguredPrinter({}, 'TICKET TEST');
    assert.equal(res.success, false);
    assert.match(res.error, /no está disponible/);
    assert.equal(escposCalled, false);
  } finally {
    delete require.cache[require.resolve('../printer-handlers')];
    Module._load = origLoad;
  }
});
