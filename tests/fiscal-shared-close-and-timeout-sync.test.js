// node --test tests/fiscal-shared-close-and-timeout-sync.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const {
  writeSettings,
  readFiscalResponsesFile,
  writeFiscalResponsesFile,
} = require('../titaniopos-settings-file');

function loadFiscalHandlersWithCapturedIpc() {
  const handlers = new Map();
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'electron') {
      return {
        ipcMain: {
          handle: (channel, fn) => {
            handlers.set(channel, fn);
          },
        },
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const resolved = require.resolve('../fiscal-handlers');
    delete require.cache[resolved];
    const mod = require('../fiscal-handlers');
    return { mod, handlers };
  } finally {
    Module._load = origLoad;
  }
}

function makeTempApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titaniopos-hka-fix-'));
  return {
    dir,
    getVersion: () => '1.0.285',
    getPath: (name) => {
      if (name === 'documents') return path.join(dir, 'Documents');
      if (name === 'userData') return path.join(dir, 'UserData');
      return dir;
    },
  };
}

test('tfhka.py: warn_tail_failed espera post-flight hasta salir de status 05 -> 04 antes de soltar el puerto', () => {
  const pyExe = path.join(__dirname, '..', 'python-embed', 'python.exe');
  assert.ok(fs.existsSync(pyExe), `python-embed no encontrado en ${pyExe}`);
  const fiscalDir = path.join(__dirname, '..', 'fiscal-server');

  const script = `
import sys, json, os
sys.path.insert(0, ${JSON.stringify(fiscalDir)})
import tfhka

sleeps = []
tfhka.time.sleep = lambda s: sleeps.append(s)

class FakeTfhka(tfhka.Tfhka):
    def __init__(self, status_seq):
        super().__init__(port='COM6', timeout=8)
        self.retry_interval = 0.0
        self.status_seq = list(status_seq)
        self.events = []

    def open(self):
        self.events.append('open')
        return True

    def close(self):
        self.events.append('close')

    def _read_status_locked(self):
        st = self.status_seq.pop(0) if self.status_seq else {"status": "04", "error": "00", "error_valid": True}
        self.events.append('status:' + st['status'])
        return st

    def _write_and_read(self, data, timeout=None):
        inner = data[1:-2].decode(tfhka.ENCODING, errors='ignore') if len(data) >= 3 and data[0] == tfhka.STX else ''
        self.events.append('cmd:' + inner)
        if inner == '199':
            return bytes([tfhka.NAK])
        return bytes([tfhka.ACK])

# Caso 1: pre=04, pago '102' ACK, '199' NAK mientras HKA cierra en 05 -> 05 -> 05 -> 04
sleeps.clear()
p1 = FakeTfhka([
    {"status": "04", "error": "00", "error_valid": True},  # pre-flight
    {"status": "05", "error": "00", "error_valid": True},  # lectura inmediata tras NAK en 199
    {"status": "05", "error": "00", "error_valid": True},  # intento post-flight 1
    {"status": "05", "error": "00", "error_valid": True},  # intento post-flight 2
    {"status": "04", "error": "00", "error_valid": True},  # intento post-flight 3 -> cerrado
])
r1 = p1.print_invoice(['i05Caja: 2 - 101', '!0000000100000001000ITEM', '102', '199'])
sleeps_1 = list(sleeps)

# Caso 2: HKA permanece en 05 durante los 20 sondeos -> agota timeout sin perder warn_tail_failed
sleeps.clear()
p2 = FakeTfhka(
    [{"status": "04", "error": "00", "error_valid": True}]
    + [{"status": "05", "error": "00", "error_valid": True}] * 25
)
r2 = p2.print_invoice(['i05Caja: 2 - 102', '!0000000100000001000ITEM', '102', '199'])
sleeps_2 = list(sleeps)

print("RESULT_JSON=" + json.dumps({
    "r1_ok": r1["ok"],
    "r1_reason": r1["reason"],
    "r1_post_status": r1["post_status"]["status"],
    "r1_sleeps": len(sleeps_1),
    "r1_last_two_events": p1.events[-2:],
    "r2_ok": r2["ok"],
    "r2_reason": r2["reason"],
    "r2_post_status": r2["post_status"]["status"],
    "r2_sleeps": len(sleeps_2),
}))
sys.stdout.flush()
os._exit(0)
`;

  const stdout = execFileSync(pyExe, ['-B', '-c', script], { encoding: 'utf8', timeout: 10000 });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT_JSON='));
  assert.ok(line, `Salida inesperada de python: ${stdout}`);
  const res = JSON.parse(line.replace('RESULT_JSON=', ''));

  assert.equal(res.r1_ok, true);
  assert.equal(res.r1_reason, 'warn_tail_failed');
  assert.equal(res.r1_post_status, '04');
  assert.equal(res.r1_sleeps, 3);
  assert.deepEqual(res.r1_last_two_events, ['status:04', 'close']);

  assert.equal(res.r2_ok, true);
  assert.equal(res.r2_reason, 'warn_tail_failed');
  assert.equal(res.r2_post_status, '05');
  assert.equal(res.r2_sleeps, 20);
});

test('fiscal-mark-sync-error pasa un job pending a error preservando resultado y fiscal-get-pending-responses lo devuelve', async () => {
  const app = makeTempApp();
  try {
    const { mod, handlers } = loadFiscalHandlersWithCapturedIpc();
    mod.registerFiscalHandlers(app);

    writeFiscalResponsesFile(app, [
      {
        id: 'job-pending-timeout',
        orderUuid: 'uuid-1',
        orderNumber: '#1001',
        storeCode: 'CANT01',
        cashRegisterNumber: '2',
        documentType: 'factura',
        status: 'pending',
        response: { status: 'ok', job_id: 'job-pending-timeout', resultado: { parcial: true } },
        createdAt: new Date().toISOString(),
        syncedToBackend: false,
        syncAttempts: 0,
      },
      {
        id: 'job-completed-net-err',
        orderUuid: 'uuid-2',
        orderNumber: '#1002',
        storeCode: 'CANT01',
        cashRegisterNumber: '2',
        documentType: 'factura',
        status: 'completado',
        response: { numero_fiscal: '00001234' },
        createdAt: new Date().toISOString(),
        syncedToBackend: false,
        syncAttempts: 0,
      },
    ]);

    const getPending = handlers.get('fiscal-get-pending-responses');
    const markSyncError = handlers.get('fiscal-mark-sync-error');

    const before = await getPending();
    assert.equal(before.success, true);
    assert.deepEqual(before.responses.map((r) => r.id), ['job-completed-net-err']);

    const msg = 'Tiempo de espera agotado (90 s) confirmando la factura fiscal';
    const markRes = await markSyncError(null, 'job-pending-timeout', msg, false);
    assert.equal(markRes.success, true);
    assert.equal(markRes.permanent, false);

    // Un job ya completado con fallo de red al sincronizar NO debe degradarse a 'error'
    const markCompRes = await markSyncError(null, 'job-completed-net-err', 'Network Error', false);
    assert.equal(markCompRes.success, true);

    const saved = readFiscalResponsesFile(app);
    const timedOutRow = saved.find((r) => r.id === 'job-pending-timeout');
    assert.equal(timedOutRow.status, 'error');
    assert.equal(timedOutRow.syncError, msg);
    assert.equal(timedOutRow.error, msg);
    assert.ok(timedOutRow.processedAt);
    assert.deepEqual(timedOutRow.response.resultado, { parcial: true });
    assert.equal(timedOutRow.response.error, msg);

    const completedRow = saved.find((r) => r.id === 'job-completed-net-err');
    assert.equal(completedRow.status, 'completado');
    assert.equal(completedRow.syncError, 'Network Error');

    const after = await getPending();
    assert.equal(after.success, true);
    assert.deepEqual(
      after.responses.map((r) => r.id),
      ['job-pending-timeout', 'job-completed-net-err'],
    );
  } finally {
    fs.rmSync(app.dir, { recursive: true, force: true });
  }
});

test('fiscal-check-job-status con HTTP 404 pasa a error un job pending >= 15 s y respeta jobs recientes < 15 s', async () => {
  const app = makeTempApp();
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: 'Trabajo no encontrado' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    writeSettings(app, {
      fiscal: {
        enabled: true,
        fiscalMode: true,
        serverUrl: `http://127.0.0.1:${port}`,
      },
    });

    const { mod, handlers } = loadFiscalHandlersWithCapturedIpc();
    mod.registerFiscalHandlers(app);

    const now = Date.now();
    writeFiscalResponsesFile(app, [
      {
        id: 'job-404-old',
        orderUuid: 'uuid-old',
        orderNumber: '#2001',
        storeCode: 'CANT01',
        cashRegisterNumber: '2',
        documentType: 'factura',
        status: 'pending',
        response: { status: 'ok', job_id: 'job-404-old' },
        createdAt: new Date(now - 20_000).toISOString(),
        syncedToBackend: false,
        syncAttempts: 0,
      },
      {
        id: 'job-404-fresh',
        orderUuid: 'uuid-fresh',
        orderNumber: '#2002',
        storeCode: 'CANT01',
        cashRegisterNumber: '2',
        documentType: 'factura',
        status: 'pending',
        response: { status: 'ok', job_id: 'job-404-fresh' },
        createdAt: new Date(now - 2_000).toISOString(),
        syncedToBackend: false,
        syncAttempts: 0,
      },
    ]);

    const checkStatus = handlers.get('fiscal-check-job-status');
    const getPending = handlers.get('fiscal-get-pending-responses');

    // Job reciente (< 15 s): NO se marca error todavía
    const freshRes = await checkStatus(null, 'job-404-fresh');
    assert.equal(freshRes.success, false);
    assert.equal(freshRes.statusCode, 404);
    let saved = readFiscalResponsesFile(app);
    assert.equal(saved.find((r) => r.id === 'job-404-fresh').status, 'pending');

    // Job antiguo (>= 15 s): se marca error persistido y sube en fiscal-get-pending-responses
    const oldRes = await checkStatus(null, 'job-404-old');
    assert.equal(oldRes.success, true);
    assert.equal(oldRes.estado, 'error');
    assert.equal(oldRes.statusCode, 404);
    assert.equal(oldRes.error, mod.MISSING_JOB_ERROR_MSG);

    saved = readFiscalResponsesFile(app);
    const oldRow = saved.find((r) => r.id === 'job-404-old');
    assert.equal(oldRow.status, 'error');
    assert.equal(oldRow.error, mod.MISSING_JOB_ERROR_MSG);
    assert.ok(oldRow.processedAt);
    assert.equal(oldRow.response.error, mod.MISSING_JOB_ERROR_MSG);
    assert.equal(oldRow.response.httpStatus, 404);

    const pending = await getPending();
    assert.equal(pending.success, true);
    assert.deepEqual(pending.responses.map((r) => r.id), ['job-404-old']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(app.dir, { recursive: true, force: true });
  }
});
