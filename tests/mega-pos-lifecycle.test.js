// node --test tests/mega-pos-lifecycle.test.js
// Ciclo de vida del puerto 8085, pings secuenciales, apagado ordenado vía
// /vpos/terminate, detención dirigida de procesos Java VPOS, gestión de Startup
// y verificación de repairMegaPos.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const roots = [];
const mkTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
const logDir = mkTempDir('vpos-life-log-');
process.env.TITANIOPOS_MEGA_POS_LOG_FILE = path.join(logDir, 'test-mega-pos.log');

after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const manager = require('../mega-pos-manager');
const guard = require('../mega-pos-state-guard');
const {
  isPortInUse,
  terminateVposHttp,
  parseNetstatListeningPids,
  isVposJavaProcess,
  killExternalVpos,
  waitForPortFree,
  ensurePortAvailableForStart,
  launchVposProcess,
  ensureManagedStartup,
} = manager._internals;

const makeFakeProc = (pid = 4321) => {
  const p = new EventEmitter();
  p.pid = pid;
  p.exitCode = null;
  p.killed = false;
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  return p;
};

test('waitForVposReady + launchVposProcess: bucle secuencial (máximo 1 ping en vuelo) y 1 sola línea listo', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let pingCalls = 0;
  const logs = [];
  const fakeProc = makeFakeProc(9001);

  const res = await launchVposProcess({
    spawnFn: () => fakeProc,
    javaExe: 'java.exe',
    javaArgs: ['-version'],
    cwd: logDir,
    maxAttempts: 10,
    intervalMs: 5,
    logFn: (...a) => logs.push(a.join(' ')),
    logErrFn: (...a) => logs.push('ERR:' + a.join(' ')),
    ping: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      pingCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return pingCalls >= 3;
    },
  });

  assert.equal(res.success, true);
  assert.equal(maxInFlight, 1, 'debe mantener un solo ping en vuelo');
  assert.equal(pingCalls, 3);
  const readyLines = logs.filter((l) => l.includes('VPOS RESTService listo en :8085'));
  assert.equal(readyLines.length, 1, 'debe loguear exactamente una línea de listo');
});

test('launchVposProcess aborta inmediatamente si el hijo finaliza durante el arranque', async () => {
  const fakeProc = makeFakeProc(9002);
  let pingCalls = 0;
  let killed = 0;
  const t0 = Date.now();

  const res = await launchVposProcess({
    spawnFn: () => {
      setTimeout(() => {
        fakeProc.exitCode = 1;
        fakeProc.emit('exit', 1);
        fakeProc.emit('close', 1);
      }, 20);
      return fakeProc;
    },
    javaExe: 'java.exe',
    javaArgs: [],
    cwd: logDir,
    maxAttempts: 30,
    intervalMs: 500,
    killPid: async () => { killed += 1; },
    logFn: () => {},
    logErrFn: () => {},
    ping: async () => { pingCalls += 1; return false; },
  });

  const elapsed = Date.now() - t0;
  assert.equal(res.success, false);
  assert.equal(killed, 0, 'si el proceso ya salió no hace falta detenerlo');
  assert.ok(elapsed < 400, `debe abortar rápido sin esperar timeout completo (${elapsed}ms)`);
  assert.ok(pingCalls <= 2);
});

test('launchVposProcess detiene el proceso iniciado y restablece estado al vencer el timeout', async () => {
  const fakeProc = makeFakeProc(9003);
  const killedPids = [];
  const states = [];

  const res = await launchVposProcess({
    spawnFn: () => fakeProc,
    javaExe: 'java.exe',
    javaArgs: [],
    cwd: logDir,
    maxAttempts: 3,
    intervalMs: 5,
    killPid: async (pid) => { killedPids.push(pid); },
    logFn: () => {},
    logErrFn: () => {},
    onStateChange: (s) => states.push(s),
    ping: async () => false,
  });

  assert.equal(res.success, false);
  assert.deepEqual(killedPids, [9003]);
  assert.deepEqual(states[states.length - 1], { proc: null, running: false });
});

test('ensurePortAvailableForStart intenta /vpos/terminate primero y evita kill si libera ordenadamente', async () => {
  let busy = true;
  let terminated = 0;
  let killed = 0;
  const res = await ensurePortAvailableForStart({
    checkPort: async () => busy,
    ping: async () => busy,
    terminateHttp: async () => { terminated += 1; busy = false; return true; },
    killExternal: async () => { killed += 1; return { killed: [], foreign: [] }; },
    waitFree: ({ checkPort }) => waitForPortFree({ checkPort, maxAttempts: 3, intervalMs: 5 }),
    logFn: () => {},
    logErrFn: () => {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.method, 'terminate');
  assert.equal(terminated, 1);
  assert.equal(killed, 0);
});

test('ensurePortAvailableForStart detiene el arranque si un proceso ajeno ocupa :8085', async () => {
  const errs = [];
  const res = await ensurePortAvailableForStart({
    checkPort: async () => true,
    ping: async () => false,
    terminateHttp: async () => false,
    killExternal: async () => ({
      killed: [],
      foreign: [{ pid: 7777, name: 'python.exe', commandLine: 'python.exe server.py' }],
    }),
    waitFree: async () => false,
    logFn: () => {},
    logErrFn: (...a) => errs.push(a.join(' ')),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /Puerto 8085 ocupado por otro proceso/i);
  assert.match(res.error, /python\.exe/);
  assert.match(res.error, /7777/);
  assert.ok(errs.some((e) => e.includes('python.exe')));
});

test('stopMegaPosServer: /vpos/terminate ordenado -> fallback PID -> detención dirigida externa', async () => {
  const procA = makeFakeProc(5001);
  let aliveA = true;
  let pidKillsA = 0;
  let extKillsA = 0;
  const rA = await manager.stopMegaPosServer({
    proc: procA,
    ping: async () => aliveA,
    checkPort: async () => aliveA,
    terminateHttp: async () => {
      aliveA = false;
      procA.exitCode = 0;
      procA.emit('exit', 0);
      return true;
    },
    killPid: async () => { pidKillsA += 1; },
    killExternal: async () => { extKillsA += 1; return { killed: [], foreign: [] }; },
    terminateWaitMs: 50,
    exitTimeoutMs: 50,
    intervalMs: 10,
    maxAttempts: 3,
  });
  assert.equal(rA.stopped, true);
  assert.equal(pidKillsA, 0);
  assert.equal(extKillsA, 0);

  const procB = makeFakeProc(5002);
  let aliveB = true;
  const pidKillsB = [];
  const rB = await manager.stopMegaPosServer({
    proc: procB,
    ping: async () => aliveB,
    checkPort: async () => aliveB,
    terminateHttp: async () => false,
    killPid: async (pid) => {
      pidKillsB.push(pid);
      aliveB = false;
      procB.exitCode = 1;
      procB.emit('exit', 1);
      return true;
    },
    killExternal: async () => ({ killed: [], foreign: [] }),
    terminateWaitMs: 20,
    exitTimeoutMs: 50,
    intervalMs: 10,
    maxAttempts: 3,
  });
  assert.equal(rB.stopped, true);
  assert.deepEqual(pidKillsB, [5002]);

  let aliveC = true;
  let extKillsC = 0;
  let checksAfterKill = 0;
  const rC = await manager.stopMegaPosServer({
    proc: null,
    ping: async () => aliveC,
    checkPort: async () => {
      if (extKillsC > 0) {
        checksAfterKill += 1;
        if (checksAfterKill >= 2) aliveC = false;
      }
      return aliveC;
    },
    terminateHttp: async () => false,
    killExternal: async () => { extKillsC += 1; return { killed: [8888], foreign: [] }; },
    terminateWaitMs: 20,
    intervalMs: 10,
    maxAttempts: 5,
  });
  assert.equal(rC.stopped, true);
  assert.equal(extKillsC, 1);
  assert.ok(checksAfterKill >= 2);

  const rD = await manager.stopMegaPosServer({
    proc: null,
    ping: async () => false,
    checkPort: async () => true,
    terminateHttp: async () => false,
    killExternal: async () => ({ killed: [], foreign: [{ pid: 6666, name: 'nginx.exe', commandLine: '' }] }),
    intervalMs: 10,
    maxAttempts: 2,
  });
  assert.equal(rD.stopped, false);
  assert.equal(rD.foreign[0].name, 'nginx.exe');
});

test('parseNetstatListeningPids soporta LISTENING/ESCUCHANDO y killExternalVpos detiene solo Java/VPOS', async () => {
  const sample = [
    '  TCP    0.0.0.0:8085           0.0.0.0:0              LISTENING       4100',
    '  TCP    127.0.0.1:8085         0.0.0.0:0              ESCUCHANDO      4101',
    '  TCP    127.0.0.1:80850        0.0.0.0:0              LISTENING       9999',
    '  TCP    127.0.0.1:8085         127.0.0.1:52100        ESTABLISHED     4100',
  ].join('\r\n');
  assert.deepEqual(parseNetstatListeningPids(sample, 8085), [4100, 4101]);

  assert.equal(isVposJavaProcess({ name: 'java.exe', commandLine: '' }), true);
  assert.equal(isVposJavaProcess({ name: 'javaw.exe', commandLine: '' }), true);
  assert.equal(isVposJavaProcess({ name: 'node.exe', commandLine: 'node server.js' }), false);

  const killedPids = [];
  const execCalls = [];
  const inspectedLists = [];
  const fakeExec = async (cmd, args) => {
    execCalls.push({ cmd, args });
    return { stdout: '3001\r\n', stderr: '' };
  };
  const r = await killExternalVpos(fakeExec, {
    platform: 'win32',
    port: 8085,
    findPids: async () => [3001, 4100, 5200],
    inspectPids: async (pids) => {
      inspectedLists.push(pids);
      return [
        { pid: 3001, name: 'java.exe', commandLine: 'java ... VposWebService' },
        { pid: 4100, name: 'javaw.exe', commandLine: 'javaw -cp ...' },
        { pid: 5200, name: 'httpd.exe', commandLine: 'httpd.exe' },
      ];
    },
    killPid: async (pid) => { killedPids.push(pid); },
  });

  const psCall = execCalls.find((c) => c.cmd === 'powershell');
  assert.ok(psCall, 'debe ejecutar PowerShell en paso 1');
  const psCmd = psCall.args.join(' ');
  assert.match(psCmd, /try\s*\{\s*Stop-Process\s+-Id\s+\$_\.ProcessId\s+-Force\s+-ErrorAction\s+Stop;\s+\$_\.ProcessId\s*\}\s*catch\s*\{\}/);

  assert.deepEqual(inspectedLists, [[3001, 4100, 5200]]);
  assert.deepEqual(killedPids, [3001, 4100]);
  assert.deepEqual(r.killed, [3001, 4100]);
  assert.equal(r.foreign.length, 1);
  assert.equal(r.foreign[0].pid, 5200);
  assert.equal(execCalls.some((c) => c.cmd === 'taskkill' && c.args.includes('/IM')), false);
});

test('portBusy evita HTTP ping redundante cuando el puerto está libre (ensurePortAvailableForStart y stopMegaPosServer)', async () => {
  let pingCalls = 0;
  const startRes = await ensurePortAvailableForStart({
    checkPort: async () => false,
    ping: async () => { pingCalls += 1; return false; },
    terminateHttp: async () => { throw new Error('no debe llamar terminateHttp'); },
    killExternal: async () => { throw new Error('no debe llamar killExternal'); },
    logFn: () => {},
    logErrFn: () => {},
  });
  assert.deepEqual(startRes, { ok: true, cleared: false });
  assert.equal(pingCalls, 0);

  const stopRes = await manager.stopMegaPosServer({
    proc: null,
    checkPort: async () => false,
    ping: async () => { pingCalls += 1; return false; },
    terminateHttp: async () => { throw new Error('no debe llamar terminateHttp'); },
    killExternal: async () => { throw new Error('no debe llamar killExternal'); },
  });
  assert.deepEqual(stopRes, { stopped: true });
  assert.equal(pingCalls, 0);
});

test('pingVpos y terminateVposHttp resuelven false al vencer timeout (settled guard)', async () => {
  const openSockets = new Set();
  const server = http.createServer((_req, _res) => {
    // Sin respuesta para ejercitar req.setTimeout
  });
  server.on('connection', (sock) => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const t0 = Date.now();
    const [pOk, tOk] = await Promise.all([
      manager.pingVpos(port, 40),
      terminateVposHttp(port, 40),
    ]);
    const elapsed = Date.now() - t0;
    assert.equal(pOk, false);
    assert.equal(tOk, false);
    assert.ok(elapsed < 1000, `debe resolver rápido tras timeout (${elapsed}ms)`);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('stopMegaPosServerSerialized se serializa en ops detrás de una operación en curso (y stopMegaPosServer directo no)', async () => {
  const root = mkTempDir('vpos-serial-');
  const sourceDir = path.join(root, 'source', 'vpos-rest');
  const runtimeDir = path.join(root, 'runtime', 'vpos-rest');
  const voucherBase = path.join(root, 'voucher');
  const goodConf = '[server]\r\nhost=ssl.megasoftve.com\r\nport=4772\r\n\r\n[SeqNum]\r\nseqnum=1\r\n\r\n[vtid]\r\nvtid=VTERM007\r\nid=0008\r\n\r\n[path]\r\npath=C:\\voucher\\\r\n';
  const goodUni = '[COMPRA_MEDIOS_PAGO]\r\nactivo=1\r\n';
  for (const base of [sourceDir, runtimeDir]) {
    fs.mkdirSync(path.join(base, 'conf'), { recursive: true });
    fs.writeFileSync(path.join(base, 'conf', 'vposconf.ini'), goodConf, 'latin1');
    fs.writeFileSync(path.join(base, 'conf', 'vposuniversal.ini'), goodUni, 'latin1');
  }
  guard.ensureVoucherDirs(runtimeDir, () => {}, voucherBase);

  const events = [];
  let releaseRepair;
  const repairGate = new Promise((r) => { releaseRepair = r; });
  const fakeApp = { getPath: () => path.join(root, 'runtime') };

  const repairPromise = manager.repairMegaPos(fakeApp, {
    raiseSequence: false,
    _deps: {
      sourceDir,
      runtimeDir,
      vtid: 'VTERM007',
      voucherBaseOverride: voucherBase,
      ping: async () => true,
      stop: async () => {
        events.push('repair:stop:start');
        await repairGate;
        events.push('repair:stop:end');
        return { stopped: true };
      },
      start: async () => {
        events.push('repair:start');
        return { success: true, message: 'ok' };
      },
    },
  });

  await new Promise((r) => setTimeout(r, 15));

  const serializedStopPromise = manager.stopMegaPosServerSerialized({
    proc: null,
    checkPort: async () => {
      events.push('serialized-stop:checkPort');
      return false;
    },
    ping: async () => false,
  });

  const directStopRes = await manager.stopMegaPosServer({
    proc: null,
    checkPort: async () => {
      events.push('direct-stop:checkPort');
      return false;
    },
    ping: async () => false,
  });
  assert.deepEqual(directStopRes, { stopped: true });
  assert.ok(!events.includes('serialized-stop:checkPort'), 'stopMegaPosServerSerialized debe esperar a que termine repairMegaPos');

  releaseRepair();
  const [repairRes, serStopRes] = await Promise.all([repairPromise, serializedStopPromise]);
  assert.equal(repairRes.success, true);
  assert.deepEqual(serStopRes, { stopped: true });
  assert.deepEqual(events, [
    'repair:stop:start',
    'direct-stop:checkPort',
    'repair:stop:end',
    'repair:start',
    'serialized-stop:checkPort',
  ]);
});

test('ensureManagedStartup retira VposREST.vbs del Startup y respeta archivos no relacionados', () => {
  const dir = mkTempDir('vpos-startup-');
  const vbs = path.join(dir, 'VposREST.vbs');
  assert.equal(ensureManagedStartup({ startupDir: dir, logFn: () => {} }).removed, false);

  fs.writeFileSync(vbs, 'MsgBox "hello"', 'utf8');
  const unrelated = ensureManagedStartup({ startupDir: dir, logFn: () => {} });
  assert.equal(unrelated.removed, false);
  assert.equal(fs.existsSync(vbs), true);

  fs.writeFileSync(vbs, 'objWSHShell.Run "VposREST",0,True\r\n', 'utf8');
  const managed = ensureManagedStartup({ startupDir: dir, logFn: () => {} });
  assert.equal(managed.removed, true);
  assert.equal(fs.existsSync(vbs), false);
});

test('isPortInUse y terminateVposHttp funcionan contra un servidor local efímero (sin tocar :8085)', async () => {
  let terminateHit = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/vpos/terminate') {
      terminateHit = true;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EL SERVICIO A FINALIZADO SU EJECUCION');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(await isPortInUse(port, '127.0.0.1', 500), true);
    assert.equal(await terminateVposHttp(port, 1000), true);
    assert.equal(terminateHit, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await isPortInUse(port, '127.0.0.1', 500), false);
});

test('repairMegaPos conserva <VTID>.ini intacto: sin cambios cuando el entorno está listo y repone vposconf.ini si falta', async () => {
  const root = mkTempDir('vpos-repair-');
  const sourceDir = path.join(root, 'source', 'vpos-rest');
  const runtimeDir = path.join(root, 'runtime', 'vpos-rest');
  const voucherBase = path.join(root, 'voucher');
  const vtid = 'VTERM007';
  const goodConf = '[server]\r\nhost=ssl.megasoftve.com\r\nport=4772\r\n\r\n[SeqNum]\r\nseqnum=1\r\n\r\n[vtid]\r\nvtid=VTERM007\r\nid=0008\r\n\r\n[path]\r\npath=C:\\voucher\\\r\n';
  const goodUni = '[COMPRA_MEDIOS_PAGO]\r\nactivo=1\r\n';
  const sampleVtidIni = Buffer.alloc(16);

  for (const base of [sourceDir, runtimeDir]) {
    fs.mkdirSync(path.join(base, 'conf'), { recursive: true });
    fs.writeFileSync(path.join(base, 'conf', 'vposconf.ini'), goodConf, 'latin1');
    fs.writeFileSync(path.join(base, 'conf', 'vposuniversal.ini'), goodUni, 'latin1');
  }
  fs.mkdirSync(path.join(runtimeDir, 'conf', vtid), { recursive: true });
  fs.writeFileSync(guard.stateFilePath(runtimeDir, vtid), sampleVtidIni);
  guard.ensureVoucherDirs(runtimeDir, () => {}, voucherBase);

  let stopCalls = 0;
  let startCalls = 0;
  const fakeApp = { getPath: () => path.join(root, 'runtime') };

  const r1 = await manager.repairMegaPos(fakeApp, {
    raiseSequence: true,
    _deps: {
      sourceDir,
      runtimeDir,
      vtid,
      voucherBaseOverride: voucherBase,
      ping: async () => true,
      stop: async () => { stopCalls += 1; return { stopped: true }; },
      start: async () => { startCalls += 1; return { success: true, message: 'ok' }; },
    },
  });
  assert.equal(r1.success, true);
  assert.equal(r1.changed, false);
  assert.equal(r1.restarted, false);
  assert.equal(stopCalls, 0);
  assert.equal(startCalls, 0);
  assert.ok(r1.steps.some((s) => s.key === 'state' && s.detail.includes('Estado del terminal verificado')));
  assert.deepEqual(fs.readdirSync(path.join(runtimeDir, 'conf', vtid)), [`${vtid}.ini`]);

  fs.writeFileSync(path.join(runtimeDir, 'conf', 'vposconf.ini'), Buffer.alloc(200));
  const r2 = await manager.repairMegaPos(fakeApp, {
    raiseSequence: true,
    _deps: {
      sourceDir,
      runtimeDir,
      vtid,
      voucherBaseOverride: voucherBase,
      ping: async () => true,
      stop: async () => { stopCalls += 1; return { stopped: true }; },
      start: async () => { startCalls += 1; return { success: true, message: 'VPOS iniciado' }; },
    },
  });
  assert.equal(r2.success, true);
  assert.equal(r2.changed, true);
  assert.equal(r2.restarted, true);
  assert.equal(stopCalls, 1);
  assert.equal(startCalls, 1);
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'conf', 'vposconf.ini'), 'latin1'), goodConf);
  assert.deepEqual(fs.readdirSync(path.join(runtimeDir, 'conf', vtid)), [`${vtid}.ini`]);
  assert.deepEqual(fs.readFileSync(guard.stateFilePath(runtimeDir, vtid)), sampleVtidIni);

  const r3 = await manager.repairMegaPos(fakeApp, {
    raiseSequence: false,
    _deps: {
      sourceDir,
      runtimeDir,
      vtid,
      voucherBaseOverride: voucherBase,
      ping: async () => true,
      stop: async () => { stopCalls += 1; return { stopped: true }; },
      start: async () => { startCalls += 1; return { success: true, message: 'VPOS iniciado' }; },
    },
  });
  assert.equal(r3.success, true);
  assert.equal(r3.changed, true);
  assert.equal(r3.restarted, true);
  assert.equal(stopCalls, 2);
  assert.equal(startCalls, 2);
  assert.deepEqual(fs.readdirSync(path.join(runtimeDir, 'conf', vtid)), [`${vtid}.ini`]);
});
