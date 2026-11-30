// node --test tests/fiscal-lan-and-barcode.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function loadWithMockElectron(modulePath) {
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'electron') {
      return { ipcMain: { handle: () => {} } };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = origLoad;
  }
}

const {
  DEFAULT_FISCAL,
  normalizeFiscal,
  readSettings,
  writeSettings,
  getSettingsPath,
} = require('../titaniopos-settings-file');
const printShare = loadWithMockElectron('../print-share');
const fiscalHandlers = loadWithMockElectron('../fiscal-handlers');

function makeTempApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titaniopos-fiscal-test-'));
  return {
    dir,
    getVersion: () => '1.0.280',
    getPath: (name) => {
      if (name === 'documents') return path.join(dir, 'Documents');
      if (name === 'userData') return path.join(dir, 'UserData');
      return dir;
    },
  };
}

test('getLanIps prioriza IPs LAN reales (192.168.*, 10.*) antes que WARP/VPN/CGNAT y excluye 169.254.*', () => {
  const fakeIfaces = {
    CloudflareWARP: [{ family: 'IPv4', internal: false, address: '172.16.0.2' }],
    Tailscale: [{ family: 'IPv4', internal: false, address: '100.88.10.2' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.25.160.1' }],
    'OpenVPN TAP': [{ family: 'IPv4', internal: false, address: '10.8.0.5' }],
    'Link Local': [{ family: 'IPv4', internal: false, address: '169.254.12.34' }],
    WiFi: [{ family: 'IPv4', internal: false, address: '10.20.1.15' }],
    Ethernet: [
      { family: 'IPv6', internal: false, address: 'fe80::1' },
      { family: 'IPv4', internal: false, address: '192.168.1.104' },
    ],
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  };

  const ips = printShare.getLanIps(fakeIfaces);
  assert.deepEqual(ips, [
    '192.168.1.104',
    '10.20.1.15',
    '172.16.0.2',
    '172.25.160.1',
    '10.8.0.5',
    '100.88.10.2',
  ]);
  assert.equal(ips.includes('169.254.12.34'), false);
  assert.equal(ips.includes('127.0.0.1'), false);
});

test('prioritizeIps y fiscalHostCandidates ponen IPs LAN antes que NetBIOS y WARP 172.16.0.2', () => {
  const ordered = printShare.prioritizeIps([
    '169.254.1.2',
    '100.64.0.9',
    '172.16.0.2',
    '10.0.0.4',
    '192.168.1.104',
  ]);
  assert.deepEqual(ordered, [
    '192.168.1.104',
    '10.0.0.4',
    '172.16.0.2',
    '100.64.0.9',
    '169.254.1.2',
  ]);

  const candidates = printShare.fiscalHostCandidates({
    hostIp: 'CAJA-4',
    hostPort: 3020,
    hostName: 'CAJA-4',
    hostLastIp: '172.16.0.2',
    hostIps: ['172.16.0.2', '100.90.1.1', '192.168.1.104'],
  });
  assert.deepEqual(candidates, ['192.168.1.104', 'CAJA-4', '172.16.0.2', '100.90.1.1']);
});

test('getRemoteFiscalTarget ordena IPs LAN primero en url y candidates', () => {
  const app = makeTempApp();
  try {
    writeSettings(app, {
      printShare: {
        shareEnabled: false,
        hosts: {
          ticket: null,
          label: null,
          fiscal: {
            hostIp: 'CAJA-4',
            hostPort: 3020,
            hostName: 'CAJA-4',
            hostLastIp: '172.16.0.2',
            hostIps: ['172.16.0.2', '192.168.1.104'],
          },
        },
        hostFiscal: { port: 3005, enabled: true },
      },
    });
    const target = printShare.getRemoteFiscalTarget(app);
    assert.equal(target.url, 'http://192.168.1.104:3005');
    assert.equal(target.hostIp, '192.168.1.104');
    assert.deepEqual(target.candidates, ['192.168.1.104', 'CAJA-4', '172.16.0.2']);
  } finally {
    fs.rmSync(app.dir, { recursive: true, force: true });
  }
});

test('makeFiscalRequest hace fallback rápido entre múltiples IPs/hostname y evita reintentar POST tras conectar', async () => {
  assert.deepEqual(
    fiscalHandlers.buildFiscalCandidateHosts('CAJA-4', ['172.16.0.2', '192.168.1.104']),
    ['192.168.1.104', 'CAJA-4', '172.16.0.2']
  );
  assert.deepEqual(
    fiscalHandlers.buildFiscalCandidateHosts('localhost', ['192.168.1.104']),
    ['127.0.0.1']
  );

  // Servidor HTTP real escuchando en 127.0.0.1 para probar fallback desde una IP muerta/cerrada.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, host: req.headers.host }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1) Primera IP falla por ECONNREFUSED o ECONNTIMEOUT -> cae rápido a 127.0.0.1
    const triedHosts = [];
    const mockRequestFn = (opts, cb) => {
      triedHosts.push(opts.hostname);
      if (opts.hostname === '192.168.1.250') {
        const req = new EventEmitter();
        req.write = () => {};
        req.setTimeout = () => {};
        req.destroy = (err) => {
          queueMicrotask(() => req.emit('error', err));
        };
        req.end = () => {
          const sock = new EventEmitter();
          sock.connecting = true;
          req.emit('socket', sock);
          // No emitimos 'connect': debe disparar connectTimeoutMs (ECONNTIMEOUT)
        };
        return req;
      }
      return http.request(opts, cb);
    };

    let succeededHost = null;
    const res = await fiscalHandlers.makeFiscalRequest(
      `http://CAJA-4:${port}/fiscal/status`,
      'GET',
      null,
      {
        candidates: ['192.168.1.250', 'CAJA-4', '127.0.0.1'],
        connectTimeoutMs: 40,
        requestFn: (opts, cb) => {
          if (opts.hostname === 'CAJA-4') {
            const req = new EventEmitter();
            req.write = () => {};
            req.setTimeout = () => {};
            req.destroy = () => {};
            req.end = () => {
              const err = new Error('getaddrinfo ENOTFOUND CAJA-4');
              err.code = 'ENOTFOUND';
              queueMicrotask(() => req.emit('error', err));
            };
            triedHosts.push(opts.hostname);
            return req;
          }
          return mockRequestFn(opts, cb);
        },
        onHostSuccess: (h) => { succeededHost = h; },
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.data.ok, true);
    assert.equal(succeededHost, '127.0.0.1');
    assert.deepEqual(triedHosts, ['192.168.1.250', '127.0.0.1']);

    // 2) En POST: si el error ocurre DESPUÉS de conectar (ECONNRESET), NO reintenta otra IP (anti-duplicados)
    const postTried = [];
    await assert.rejects(
      () =>
        fiscalHandlers.makeFiscalRequest(`http://192.168.1.104:${port}/fiscal`, 'POST', { x: 1 }, {
          candidates: ['192.168.1.104', '127.0.0.1'],
          connectTimeoutMs: 100,
          requestFn: (opts) => {
            postTried.push(opts.hostname);
            const req = new EventEmitter();
            req.write = () => {};
            req.setTimeout = () => {};
            req.destroy = () => {};
            req.end = () => {
              const err = new Error('socket hang up');
              err.code = 'ECONNRESET';
              queueMicrotask(() => req.emit('error', err));
            };
            return req;
          },
        }),
      (err) => err.code === 'ECONNRESET'
    );
    assert.deepEqual(postTried, ['192.168.1.104']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('DEFAULT_FISCAL.printBarcode es true y normalizeFiscal migra de forma idempotente', () => {
  assert.equal(DEFAULT_FISCAL.printBarcode, true);
  assert.equal(DEFAULT_FISCAL.barcodeDefaultMigrated, true);

  // Config nueva / vacía -> ON + marcada como migrada
  const fresh = normalizeFiscal({});
  assert.equal(fresh.printBarcode, true);
  assert.equal(fresh.barcodeDefaultMigrated, true);

  // Caja existente con viejo default printBarcode:false y sin marca -> migra a true
  const legacy = normalizeFiscal({ enabled: true, fiscalMode: true, printBarcode: false });
  assert.equal(legacy.printBarcode, true);
  assert.equal(legacy.barcodeDefaultMigrated, true);

  // Caja ya migrada donde alguien apagó manualmente el código -> se respeta false
  const manualOff = normalizeFiscal({
    enabled: true,
    fiscalMode: true,
    printBarcode: false,
    barcodeDefaultMigrated: true,
  });
  assert.equal(manualOff.printBarcode, false);
  assert.equal(manualOff.barcodeDefaultMigrated, true);

  // Roundtrip en disco: lee legacy -> sube a true; luego guarda false -> persiste false
  const app = makeTempApp();
  try {
    const settingsFile = getSettingsPath(app);
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ fiscal: { enabled: true, fiscalMode: true, printBarcode: false } }),
      'utf8'
    );
    const firstRead = readSettings(app);
    assert.equal(firstRead.fiscal.printBarcode, true);
    assert.equal(firstRead.fiscal.barcodeDefaultMigrated, true);

    assert.equal(fiscalHandlers.saveFiscalConfig(app, { printBarcode: false }), true);
    const secondRead = fiscalHandlers.loadFiscalConfig(app);
    assert.equal(secondRead.printBarcode, false);
    assert.equal(secondRead.barcodeDefaultMigrated, true);
  } finally {
    fs.rmSync(app.dir, { recursive: true, force: true });
  }
});

test('tfhka.py limita el comando post-cierre 199 a un único intento rápido sin romper comandos fiscales reales', () => {
  const pyExe = path.join(__dirname, '..', 'python-embed', 'python.exe');
  if (!fs.existsSync(pyExe)) {
    throw new Error(`python-embed no encontrado en ${pyExe}`);
  }
  const fiscalDir = path.join(__dirname, '..', 'fiscal-server');
  const script = `
import sys, json, os
sys.path.insert(0, ${JSON.stringify(fiscalDir)})
import tfhka

class FakeTfhka(tfhka.Tfhka):
    def __init__(self):
        super().__init__(port='COM1', timeout=8)
        self.retry_interval = 0.0
        self.calls = []
        self.fail_cmds = set()
        self.status_seq = []

    def open(self):
        return True

    def close(self):
        return None

    def _read_status_locked(self):
        if self.status_seq:
            return self.status_seq.pop(0)
        return {"status": "04", "error": "00", "error_valid": True}

    def _write_and_read(self, data, timeout=None):
        self.calls.append({"data": data.hex(), "timeout": timeout})
        # Detectar comando dentro de STX..ETX+LRC
        inner = data[1:-2].decode(tfhka.ENCODING, errors='ignore') if len(data) >= 3 and data[0] == tfhka.STX else ''
        if inner in self.fail_cmds:
            return b''
        return bytes([tfhka.ACK])

# 1) send_cmd('199') falla en timeout -> SOLO 1 intento (no 6) y timeout <= 2.0s
p1 = FakeTfhka()
p1.fail_cmds = {'199'}
ok_199 = p1.send_cmd('199')

# 2) Comando fiscal real '101' falla -> SÍ hace 1 + 5 = 6 intentos con timeout por defecto (None/8s)
p2 = FakeTfhka()
p2.fail_cmds = {'101'}
ok_101 = p2.send_cmd('101')

# 3) print_invoice con pago '101' OK y '199' sin respuesta -> 1 solo intento de '199', warn_tail_failed y ok=True
p3 = FakeTfhka()
p3.fail_cmds = {'199'}
inv = p3.print_invoice(['i05Caja: 3 - 100', '!0000000100000001000ITEM', '101', '199'])

print("RESULT_JSON=" + json.dumps({
    "ok_199": ok_199,
    "calls_199": len(p1.calls),
    "timeout_199": p1.calls[0]["timeout"],
    "ok_101": ok_101,
    "calls_101": len(p2.calls),
    "timeout_101": p2.calls[0]["timeout"],
    "inv_ok": inv["ok"],
    "inv_reason": inv["reason"],
    "inv_calls_total": len(p3.calls),
}))
sys.stdout.flush()
os._exit(0)
`;
  const stdout = execFileSync(pyExe, ['-B', '-c', script], { encoding: 'utf8', timeout: 10000 });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT_JSON='));
  assert.ok(line, `Salida inesperada de python: ${stdout}`);
  const r = JSON.parse(line.replace('RESULT_JSON=', ''));

  assert.equal(r.ok_199, false);
  assert.equal(r.calls_199, 1);
  assert.equal(r.timeout_199, 2.0);

  assert.equal(r.ok_101, false);
  assert.equal(r.calls_101, 6);
  assert.equal(r.timeout_101, null);

  assert.equal(r.inv_ok, true);
  assert.equal(r.inv_reason, 'warn_tail_failed');
  // 3 líneas exitosas (i05, item, 101) + 1 solo intento de 199 = 4 llamadas
  assert.equal(r.inv_calls_total, 4);
});
