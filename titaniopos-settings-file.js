/**
 * Caja, impresora térmica y config fiscal: Documentos/TitanioPOS-Settings/titaniopos-settings.json
 * Cola de respuestas fiscales (HKA): mismo directorio, fiscal-responses.json (aparte; no se mezcla con caja/thermal)
 */

const path = require('path');
const fs = require('fs');

const SETTINGS_DIR = 'TitanioPOS-Settings';
const SETTINGS_FILENAME = 'titaniopos-settings.json';

/** @deprecated - migración */
const LEGACY_CAJA_DIR = 'TitanioPOS-Caja';
const LEGACY_FISCAL_DIR = 'TitanioPOS-Fiscal';
const LEGACY_USERDATA_PRINTER = 'printer-config.json';
const THERMAL_PRINTER_FILE = 'thermal-printer.json';
const FISCAL_CONFIG_FILE = 'fiscal-config.json';
const FISCAL_RESPONSES_FILE = 'fiscal-responses.json';

const DEFAULT_CAJA = {
  cashRegisterNumber: null,
  // Código de la tienda: lo usa view-updater para identificar la caja en el
  // latest.json (X-Store-Code). Con él, los envíos dirigidos no dependen de la
  // IP; sin él, una tienda detrás de Cloudflare/WARP no recibe nada dirigido.
  storeCode: null,
  pinpadIp: null,
  operationMode: 'POS',
  // Tipo de estación: 'register' (caja tradicional) | 'dispatch' (estación de despacho).
  stationType: 'register',
};

const DEFAULT_THERMAL = {
  printerName: '',
  usbPort: 'USB003',
  // Direct EXE (winspool RAW): el método más confiable y rápido. El handler
  // igual auto-promueve escpos→direct cuando el helper está disponible.
  method: 'direct',
  paperWidth: '80mm',
  debugPdf: false,
  lastUpdated: null,
};

const DEFAULT_FISCAL = {
  enabled: false,
  fiscalMode: false,
  comPort: 'COM1',
  // Puerto real del fiscal-server empaquetado (fiscal-server/.env). 127.0.0.1
  // explícito para evitar la resolución IPv6 de 'localhost'.
  serverUrl: 'http://127.0.0.1:3005',
  storeCode: '',
  cashRegisterNumber: '',
  lastConfigUpdate: '',
  // Controla si el server Python arranca con la app. OFF por defecto para
  // no afectar rendimiento en PCs viejas que no usan facturación fiscal.
  serverEnabled: false,
  // Código de barras en la factura fiscal HKA80. ON por defecto.
  printBarcode: true,
  // Marca de migración única para activar el código de barras en cajas existentes.
  barcodeDefaultMigrated: true,
  // Comando exacto del código de barras. Formato HKA80 validado:
  // 'j<tipo><posición><texto>{code}' (tipo 2=CODE128, posición 0=cuerpo 1=pie,
  // texto 0=sin número 1=con número). {code} = número de orden.
  // Default: barra al pie con el número debajo.
  barcodeRaw: 'j211{code}',
  // Diferenciador de canal ecommerce en máquina fiscal HKA80 (i06Canal).
  ecommerceChannelLine: false,
};

const DEFAULT_UI = {
  reduceAnimations: false,
  // Pantalla del cliente en el segundo monitor (customer-display.js):
  // 'auto' = abrirla si hay otro monitor; 'off' = nunca.
  customerDisplay: 'auto',
  // Abrir la app en pantalla completa real (main.js createWindow). F11 alterna.
  fullscreenOnStart: true,
};

// Impresora de etiquetas (RC-8610). La config canónica vive en el FRONT
// (useUserConfigStore.labelPrinterConfig, localStorage) porque la eligió así la
// primera versión; este espejo en el settings existe para que el proceso main
// pueda imprimir etiquetas SIN pasar por el renderer — lo necesita el servidor
// de impresión en red (/print-label) cuando otra caja manda una etiqueta. El
// front lo sincroniza al guardar la config y al imprimir en local.
const DEFAULT_LABEL_PRINTER = {
  printerName: '',
  usbPort: 'USB003',
  method: 'native',
  variant: 'oficial',
  widthMm: 57,
  heightMm: 44,
  layout: 'classic',
  lastUpdated: null,
};

// Smart POS (Megasoft VPOS RESTService). Estos valores se escriben en
// vpos-rest/conf/vposconf.ini antes de arrancar el servicio:
//   [server] host/port  -> Merchant Server de Megasoft (adquiriente)
//   [SSL]    active      -> conexión SSL caja-Merchant (producción la exige)
//   [vtid]   vtid        -> terminal virtual asignado por Megasoft (uno por caja)
//            id           -> número de caja en la tienda (p.ej. 0001); la
//                            afiliación bancaria NO va aquí (vive en el
//                            Merchant Server, asociada al vtid)
// Defaults = ambiente de PRODUCCIÓN (correo Megasoft 2026-07-06); solo falta
// cargar el vtid/id propio de cada caja cuando Megasoft los genere.
const DEFAULT_MEGA_POS = {
  enabled: false,
  serverHost: 'ssl.megasoftve.com',
  serverPort: '4772',
  ssl: true,
  vtid: '',
  id: '',
  // Canal SECUNDARIO del Merchant Server (respaldo). Vacío = sin secundario,
  // salvo que el primario NO sea el de Megasoft: en ese caso el secundario
  // implícito es ssl.megasoftve.com:4772 (ver resolveMegaPosChannels).
  secondaryHost: '',
  secondaryPort: '',
  secondarySsl: true,
  // Canal con el que arranca el VPOS: 'primary' | 'secondary'. Lo cambia la UI
  // de la caja o el comando remoto `mega_pos_switch_channel`.
  activeChannel: 'primary',
  // Perfil del pinpad Verifone ([pinpad], [pinpad-verifone], [driverComunicacionSerial]).
  // Los defaults conservan el perfil ENGAGE/DUKPT validado en Megasoft; Banesco
  // requiere comandosNuevos=0, tipoPinblock=TRIPLEDES, dataSensibleEncriptada=0.
  pinpadModel: 'ENGAGE',
  pinpadPort: 'USB',
  pinpadNewCommands: true,
  pinpadPinblock: 'DUKPT',
  pinpadEncryptData: true,
  pinpadKeepConnection: true,
  serialDriver: true,
  lastConfigUpdate: '',
};

// Impresión en red entre cajas — modelo FLEX (por impresora, no excluyente).
//
// Una caja puede compartir y recibir A LA VEZ, y elegir por impresora: p. ej.
// compartir su etiquetera mientras factura por la máquina fiscal de otra caja.
//   shareEnabled + shareTicket/shareFiscal/shareLabel — qué expone esta caja
//     en la LAN vía el mini servidor HTTP (POST /print, /print-label, GET /health).
//   useRemoteTicket/useRemoteFiscal/useRemoteLabel + hostIp — qué manda esta
//     caja a la anfitriona. Son ABSOLUTOS (sin puerta de mode).
//   mode — resumen LEGADO derivado ('share' si comparte; si no, 'receive' si
//     consume algo remoto). Lo leen builds viejas de la caja y el checkHost de
//     los clientes; no es fuente de verdad en el formato flex.
//   hostFiscal/hostLabel — último snapshot de los parámetros de la anfitriona
//     (formato fiscal / dimensiones de etiqueta) para operar aunque el /health
//     no responda en el momento.
//   hosts — anfitriona POR IMPRESORA ({ ticket, fiscal, label }, null = usa la
//     local). Es la fuente de verdad de qué se consume y de dónde: la tickera
//     puede venir de una caja y la fiscal de otra. hostIp/hostName/... y los
//     useRemote* de la raíz quedan como RESUMEN derivado (la primera anfitriona
//     en uso) para las vistas que solo conocen una anfitriona.
//
// Migración: una config guardada por versiones anteriores (sin shareEnabled, o
// sin hosts) se traduce en normalizePrintShare preservando EXACTAMENTE su
// comportamiento: su única anfitriona pasa a ser la de cada impresora en uso.
const DEFAULT_PRINT_SHARE = {
  mode: 'off',
  shareEnabled: false,
  shareTicket: true,
  shareFiscal: true,
  shareLabel: true,
  sharePort: 3020,
  hostIp: '',
  hostPort: 3020,
  // Alias de la anfitriona para no depender de UN solo dato: hostName = nombre
  // Windows que ella misma reporta en /health; hostIps = sus IPs de LAN (las
  // trae el mapa de la tienda y las refresca /health); hostLastIp = la IP que
  // respondió la última vez. Si `hostIp` (lo que escribió el usuario) no
  // resuelve, print-share prueba estos en orden en vez de fallar.
  hostName: '',
  hostIps: [],
  hostLastIp: '',
  useRemoteTicket: false,
  useRemoteFiscal: false,
  useRemoteLabel: false,
  hosts: { ticket: null, fiscal: null, label: null },
  hostFiscal: null,
  hostLabel: null,
  lastUpdated: null,
};

const PRINT_SHARE_KINDS = ['ticket', 'fiscal', 'label'];

// Modo directo de la tickera (ver bin/printer-direct-mode.ps1 y
// printer-direct-pilot.js). `enabled`: null = no decidido (el script no toca
// nada), true = aplicar, false = revertir. Vive en su propia sección porque
// el guardado de la impresora desde la vista reemplaza thermalPrinter entero.
const DEFAULT_PRINTER_DIRECT_MODE = {
  enabled: null,
  pilot: '',
  at: null,
};

const DEFAULT_SETTINGS = {
  schemaVersion: 1,
  caja: { ...DEFAULT_CAJA },
  thermalPrinter: { ...DEFAULT_THERMAL },
  labelPrinter: { ...DEFAULT_LABEL_PRINTER },
  fiscal: { ...DEFAULT_FISCAL },
  ui: { ...DEFAULT_UI },
  megaPos: { ...DEFAULT_MEGA_POS },
  printShare: { ...DEFAULT_PRINT_SHARE },
  printerDirectMode: { ...DEFAULT_PRINTER_DIRECT_MODE },
};


function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizeCaja(raw) {
  const base = { ...DEFAULT_CAJA, ...raw };
  const out = {
    cashRegisterNumber: base.cashRegisterNumber ?? null,
    // OJO: conservar SIEMPRE. La normalización de la 1.0.214 no lo incluía y,
    // como readSettings reescribe el archivo normalizado, cada arranque BORRABA
    // el storeCode del disco → identityHeaders() quedó vacío en toda la flota y
    // los envíos dirigidos pasaron a depender solo de la IP.
    storeCode: base.storeCode ?? null,
    pinpadIp: base.pinpadIp ?? null,
    operationMode: base.operationMode === 'SELF_SERVICE' ? 'SELF_SERVICE' : 'POS',
    stationType: base.stationType === 'dispatch' ? 'dispatch' : 'register',
  };
  // Toggles de habilitación (megaPos/pinpad): se incluyen SOLO si el JSON ya los
  // trae. Así una caja que viene de una versión anterior (sin estos campos) NO
  // recibe un default que pise el valor real que el front trae de localStorage;
  // el front hace un backfill único con el valor bueno y a partir de ahí viven en
  // el JSON (config de la máquina) y sobreviven a un "clear site data".
  if (typeof base.megaPosEnabled === 'boolean') out.megaPosEnabled = base.megaPosEnabled;
  if (typeof base.pinpadEnabled === 'boolean') out.pinpadEnabled = base.pinpadEnabled;
  return out;
}

function normalizeThermal(raw) {
  return { ...DEFAULT_THERMAL, ...raw };
}

function normalizeLabelPrinter(raw) {
  const base = { ...DEFAULT_LABEL_PRINTER, ...(raw || {}) };
  const toMm = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  const method = String(base.method || '').toLowerCase() === 'tspl' ? 'tspl' : 'native';
  const rawVariant = String(base.variant || '').toLowerCase();
  const variant = rawVariant === 'n1' || rawVariant === 'v1' ? rawVariant : 'oficial';
  return {
    printerName: String(base.printerName ?? ''),
    usbPort: String(base.usbPort || DEFAULT_LABEL_PRINTER.usbPort),
    method,
    variant,
    widthMm: toMm(base.widthMm, DEFAULT_LABEL_PRINTER.widthMm),
    heightMm: toMm(base.heightMm, DEFAULT_LABEL_PRINTER.heightMm),
    layout: String(base.layout || DEFAULT_LABEL_PRINTER.layout),
    lastUpdated: base.lastUpdated ?? null,
  };
}

function normalizeFiscal(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const base = { ...DEFAULT_FISCAL, ...input };
  // Migración idempotente de una sola vez: cajas existentes con el viejo default
  // printBarcode: false pasan a true al actualizar; si después alguien lo apaga
  // manualmente (barcodeDefaultMigrated === true), se respeta.
  const alreadyMigrated = input.barcodeDefaultMigrated === true;
  const printBarcode = alreadyMigrated ? base.printBarcode !== false : true;
  return {
    ...base,
    printBarcode,
    barcodeDefaultMigrated: true,
    ecommerceChannelLine: Boolean(base.ecommerceChannelLine),
  };
}

function normalizeUi(raw) {
  return { ...DEFAULT_UI, ...(raw || {}) };
}

function normPinpadBool(v, def) {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '0' || s === 'false' || s === 'no') return false;
    if (s === '1' || s === 'true' || s === 'si' || s === 'sí') return true;
  }
  return Boolean(v);
}

function normalizeMegaPos(raw) {
  const base = { ...DEFAULT_MEGA_POS, ...(raw || {}) };
  return {
    enabled: Boolean(base.enabled),
    // Host/puerto vacíos (configs guardadas antes de tener defaults) caen al
    // Merchant Server de producción. El puerto 4763 fue el default anterior
    // (incorrecto): se corrige a 4772, el puerto SSL real del Merchant.
    serverHost: String(base.serverHost || DEFAULT_MEGA_POS.serverHost),
    serverPort: ((p) => (p === '4763' ? '4772' : p))(String(base.serverPort || DEFAULT_MEGA_POS.serverPort)),
    ssl: base.ssl === undefined || base.ssl === null ? true : Boolean(base.ssl),
    vtid: String(base.vtid ?? ''),
    id: String(base.id ?? ''),
    secondaryHost: String(base.secondaryHost ?? '').trim(),
    secondaryPort: String(base.secondaryPort ?? '').replace(/\D+/g, ''),
    secondarySsl: base.secondarySsl === undefined || base.secondarySsl === null ? true : Boolean(base.secondarySsl),
    activeChannel: base.activeChannel === 'secondary' ? 'secondary' : 'primary',
    pinpadModel: String(base.pinpadModel || '').trim().toUpperCase() === 'EVO' ? 'EVO' : 'ENGAGE',
    pinpadPort: String(base.pinpadPort || '').trim().toUpperCase() === 'RS232' ? 'RS232' : 'USB',
    pinpadNewCommands: normPinpadBool(base.pinpadNewCommands, DEFAULT_MEGA_POS.pinpadNewCommands),
    pinpadPinblock: String(base.pinpadPinblock || '').trim().toUpperCase() === 'TRIPLEDES' ? 'TRIPLEDES' : 'DUKPT',
    pinpadEncryptData: normPinpadBool(base.pinpadEncryptData, DEFAULT_MEGA_POS.pinpadEncryptData),
    pinpadKeepConnection: normPinpadBool(base.pinpadKeepConnection, DEFAULT_MEGA_POS.pinpadKeepConnection),
    serialDriver: normPinpadBool(base.serialDriver, DEFAULT_MEGA_POS.serialDriver),
    lastConfigUpdate: String(base.lastConfigUpdate ?? ''),
  };
}

/**
 * Canales del Merchant Server que tiene esta caja y cuál está en uso.
 *
 * - `primary`: lo configurado en serverHost/serverPort/ssl (default Megasoft).
 * - `secondary`: lo configurado en secondary*; si está vacío y el primario NO es
 *   el Merchant de Megasoft, el secundario implícito es ese (ssl.megasoftve.com).
 *   Si el primario YA es Megasoft y no hay secundario, `secondary` es null.
 * - `active`: el canal que de verdad se aplica (`effective`). Pedir 'secondary'
 *   sin tener uno cae al primario, nunca a un host vacío.
 *
 * @param {object} cfg  salida de normalizeMegaPos
 */
function resolveMegaPosChannels(cfg) {
  const c = normalizeMegaPos(cfg);
  const primary = { host: c.serverHost, port: c.serverPort, ssl: c.ssl };
  let secondary = null;
  if (c.secondaryHost) {
    secondary = { host: c.secondaryHost, port: c.secondaryPort || DEFAULT_MEGA_POS.serverPort, ssl: c.secondarySsl };
  } else if (c.serverHost.toLowerCase() !== DEFAULT_MEGA_POS.serverHost) {
    secondary = { host: DEFAULT_MEGA_POS.serverHost, port: DEFAULT_MEGA_POS.serverPort, ssl: true };
  }
  const active = c.activeChannel === 'secondary' && secondary ? 'secondary' : 'primary';
  return { primary, secondary, active, effective: active === 'secondary' ? secondary : primary };
}

/** IPs/nombres de respaldo de la anfitriona: strings no vacíos, sin repetir, máximo 8. */
function normalizeHostIps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const v of raw) {
    const s = String(v || '').trim();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

function toPrintSharePort(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : def;
}

/**
 * Una anfitriona: lo que configuró el usuario (hostIp = nombre Windows o IP,
 * hostPort) más sus alias aprendidos. null si no hay a quién apuntar.
 */
function normalizePrintShareHost(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hostIp = String(raw.hostIp || '').trim();
  if (!hostIp) return null;
  return {
    hostIp,
    hostPort: toPrintSharePort(raw.hostPort, DEFAULT_PRINT_SHARE.hostPort),
    hostName: String(raw.hostName || '').trim(),
    hostIps: normalizeHostIps(raw.hostIps),
    hostLastIp: String(raw.hostLastIp || '').trim(),
  };
}

function normalizePrintShare(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const toPort = toPrintSharePort;
  const legacyMode = base.mode === 'share' || base.mode === 'receive' ? base.mode : 'off';
  // shareEnabled presente = formato flex (lo escribe la UI/save nuevos).
  const isFlex = typeof base.shareEnabled === 'boolean';

  let shareEnabled, shareTicket, shareFiscal, shareLabel;
  let useRemoteTicket, useRemoteFiscal, useRemoteLabel;
  if (isFlex) {
    shareEnabled = base.shareEnabled === true;
    shareTicket = base.shareTicket !== false;
    shareFiscal = base.shareFiscal !== false;
    shareLabel = base.shareLabel !== false;
    useRemoteTicket = base.useRemoteTicket === true;
    useRemoteFiscal = base.useRemoteFiscal === true;
    useRemoteLabel = base.useRemoteLabel === true;
  } else {
    // Config de versiones anteriores (modo excluyente): traducirla SIN cambiar
    // el comportamiento que esa caja ya tenía. En 'share' no se consumía nada
    // remoto aunque quedara un hostIp guardado; en 'receive' regían los
    // toggles con sus defaults históricos (ticket/etiquetas ON, fiscal OFF).
    shareEnabled = legacyMode === 'share';
    shareTicket = true;
    shareFiscal = true;
    shareLabel = true;
    useRemoteTicket = legacyMode === 'receive' && base.useRemoteTicket !== false;
    useRemoteFiscal = legacyMode === 'receive' && base.useRemoteFiscal === true;
    useRemoteLabel = legacyMode === 'receive' && base.useRemoteLabel !== false;
  }

  // Anfitriona por impresora. Con `hosts` en disco, manda `hosts`; una config
  // anterior (una sola anfitriona + flags) la reparte entre lo que consumía.
  const rootHost = normalizePrintShareHost(base);
  const hosts = {};
  if (base.hosts && typeof base.hosts === 'object') {
    for (const kind of PRINT_SHARE_KINDS) hosts[kind] = normalizePrintShareHost(base.hosts[kind]);
  } else {
    const uses = { ticket: useRemoteTicket, fiscal: useRemoteFiscal, label: useRemoteLabel };
    for (const kind of PRINT_SHARE_KINDS) hosts[kind] = uses[kind] ? normalizePrintShareHost(rootHost) : null;
  }
  useRemoteTicket = hosts.ticket !== null;
  useRemoteFiscal = hosts.fiscal !== null;
  useRemoteLabel = hosts.label !== null;

  const consumesRemote = useRemoteTicket || useRemoteFiscal || useRemoteLabel;
  // Resumen para las vistas de UNA anfitriona: la primera en uso; si no se
  // consume nada, la última que se configuró (para volver a activarla).
  const summary = hosts.ticket || hosts.fiscal || hosts.label || rootHost;

  return {
    // Resumen legado para builds viejas: 'share' gana (era el comportamiento
    // excluyente); una caja que solo consume queda como 'receive'.
    mode: shareEnabled ? 'share' : consumesRemote ? 'receive' : 'off',
    shareEnabled,
    shareTicket,
    shareFiscal,
    shareLabel,
    sharePort: toPort(base.sharePort, DEFAULT_PRINT_SHARE.sharePort),
    hostIp: summary ? summary.hostIp : '',
    hostPort: summary ? summary.hostPort : toPort(base.hostPort, DEFAULT_PRINT_SHARE.hostPort),
    hostName: summary ? summary.hostName : '',
    hostIps: summary ? [...summary.hostIps] : [],
    hostLastIp: summary ? summary.hostLastIp : '',
    useRemoteTicket,
    useRemoteFiscal,
    useRemoteLabel,
    hosts,
    hostFiscal: base.hostFiscal && typeof base.hostFiscal === 'object' ? base.hostFiscal : null,
    hostLabel: base.hostLabel && typeof base.hostLabel === 'object' ? base.hostLabel : null,
    lastUpdated: base.lastUpdated ?? null,
  };
}

function normalizeSettings(raw) {
  if (!raw || typeof raw !== 'object') return clone(DEFAULT_SETTINGS);
  // Formato viejo (pre-unificación): storeCode/cashRegisterNumber vivían en la
  // raíz del JSON. Se migran a la sección caja sin pisar lo que ya tenga.
  const caja = { ...(raw.caja || {}) };
  if (caja.storeCode == null && raw.storeCode != null) caja.storeCode = raw.storeCode;
  if (caja.cashRegisterNumber == null && raw.cashRegisterNumber != null) caja.cashRegisterNumber = raw.cashRegisterNumber;
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    caja: normalizeCaja(caja),
    thermalPrinter: normalizeThermal(raw.thermalPrinter || raw.printer || {}),
    labelPrinter: normalizeLabelPrinter(raw.labelPrinter || {}),
    fiscal: normalizeFiscal(raw.fiscal || {}),
    ui: normalizeUi(raw.ui || {}),
    megaPos: normalizeMegaPos(raw.megaPos || raw.smartPos || {}),
    printShare: normalizePrintShare(raw.printShare || {}),
    printerDirectMode: normalizePrinterDirectMode(raw.printerDirectMode || {}),
  };
}

function normalizePrinterDirectMode(raw) {
  const base = { ...DEFAULT_PRINTER_DIRECT_MODE, ...(raw || {}) };
  return {
    enabled: base.enabled === true ? true : base.enabled === false ? false : null,
    pilot: String(base.pilot ?? ''),
    at: base.at ?? null,
  };
}

function getTitanioposSettingsDir(app) {
  const documentsPath = app.getPath('documents');
  const dir = path.join(documentsPath, SETTINGS_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getSettingsPath(app) {
  return path.join(getTitanioposSettingsDir(app), SETTINGS_FILENAME);
}

/**
 * @returns {typeof DEFAULT_SETTINGS}
 */
// Lee y parsea un JSON; null si no existe, está vacío o corrupto.
function readJsonOrNull(p) {
  try {
    if (!fs.existsSync(p)) return null;
    const data = fs.readFileSync(p, 'utf-8').trim();
    return data ? JSON.parse(data) : null;
  } catch (e) {
    console.error('[SETTINGS] Error leyendo', p, ':', e.message);
    return null;
  }
}

// Escritura DURABLE: tmp + fsync + rename (nunca queda un archivo a medias) y el
// último contenido válido se conserva como .prev. Un corte de luz durante
// writeFileSync dejaba el JSON vacío/truncado → la caja arrancaba con DEFAULTS
// (fiscal apagada, COM1, sin tiquera) = "se desconfiguró sola".
function writeJsonDurable(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const json = JSON.stringify(obj, null, 2);
  const tmp = `${p}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, json, 0, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, p);
  // Respaldo = el estado recién escrito (válido por construcción). Si el
  // principal se pierde/corrompe, readSettings vuelve a este.
  try { fs.copyFileSync(p, `${p}.prev`); } catch (_) { /* respaldo best-effort */ }
}

function readSettings(app) {
  const p = getSettingsPath(app);
  const main = readJsonOrNull(p);
  if (main) return normalizeSettings(main);
  // Principal ausente/vacío/corrupto: recuperar desde el respaldo .prev.
  const prev = readJsonOrNull(`${p}.prev`);
  if (prev) {
    console.warn('[SETTINGS] titaniopos-settings.json inválido; restaurado desde .prev');
    try { writeJsonDurable(p, normalizeSettings(prev)); } catch (_) { /* se reintenta en el próximo write */ }
    return normalizeSettings(prev);
  }
  return clone(DEFAULT_SETTINGS);
}

function writeSettings(app, next) {
  if (next && typeof next === 'object' && 'fiscalResponses' in next) {
    const { fiscalResponses, ...rest } = next;
    next = rest;
  }
  const normalized = normalizeSettings(next);
  writeJsonDurable(getSettingsPath(app), normalized);
  return normalized;
}

function getFiscalResponsesPath(app) {
  return path.join(getTitanioposSettingsDir(app), FISCAL_RESPONSES_FILE);
}

function readFiscalResponsesFile(app) {
  const data = readSafeJson(getFiscalResponsesPath(app));
  return Array.isArray(data) ? data : [];
}

function writeFiscalResponsesFile(app, responses) {
  writeJsonDurable(getFiscalResponsesPath(app), Array.isArray(responses) ? responses : []);
}

/**
 * one-shot: leyó en versiones anteriores fiscalResponses dentro de titaniopos-settings.json
 */
function splitFiscalResponsesFromUnifiedIfPresent(app) {
  const p = getSettingsPath(app);
  if (!fs.existsSync(p)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (raw == null || typeof raw !== 'object' || !('fiscalResponses' in raw)) return;
    const fr = raw.fiscalResponses;
    delete raw.fiscalResponses;
    fs.writeFileSync(p, JSON.stringify(raw, null, 2), 'utf-8');
    if (Array.isArray(fr) && fr.length > 0) {
      const existing = readFiscalResponsesFile(app);
      if (existing.length === 0) {
        writeFiscalResponsesFile(app, fr);
      } else {
        const byId = new Map(existing.map((r) => [r.id, r]));
        for (const r of fr) {
          if (r && r.id != null && !byId.has(r.id)) byId.set(r.id, r);
        }
        writeFiscalResponsesFile(app, Array.from(byId.values()));
      }
      console.log('[SETTINGS] Cola fiscal migrada a', getFiscalResponsesPath(app));
    }
  } catch (e) {
    console.warn('[SETTINGS] splitFiscalResponsesFromUnifiedIfPresent:', e.message);
  }
}

function readSafeJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const t = fs.readFileSync(filePath, 'utf-8').trim();
    if (!t) return null;
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/**
 * Construye el archivo unificado la primera vez: desde su propio .json, TitanioPOS-Caja, TitanioPOS-Fiscal, AppData.
 */
function migrateToUnifiedSettings(app) {
  try {
    const target = getSettingsPath(app);
    if (fs.existsSync(target)) {
      return;
    }

    const documentsPath = app.getPath('documents');
    const userData = app.getPath('userData');
    const cajaDir = path.join(documentsPath, LEGACY_CAJA_DIR);
    const legacyFiscalDir = path.join(documentsPath, LEGACY_FISCAL_DIR);
    const oldPrinter = path.join(userData, LEGACY_USERDATA_PRINTER);

    const legacyCandidatePaths = [
      path.join(legacyFiscalDir, FISCAL_CONFIG_FILE),
      path.join(legacyFiscalDir, FISCAL_RESPONSES_FILE),
      path.join(cajaDir, 'caja-config.json'),
      path.join(cajaDir, THERMAL_PRINTER_FILE),
      path.join(cajaDir, FISCAL_CONFIG_FILE),
      path.join(cajaDir, FISCAL_RESPONSES_FILE),
      oldPrinter,
    ];
    const hasLegacyFiles = legacyCandidatePaths.some(
      (p) => fs.existsSync(p) && fs.statSync(p).size > 0,
    );
    if (!hasLegacyFiles) {
      return;
    }

    const merged = clone(DEFAULT_SETTINGS);

    const fLegacy = readSafeJson(path.join(legacyFiscalDir, FISCAL_CONFIG_FILE));
    if (fLegacy) merged.fiscal = normalizeFiscal(fLegacy);

    const rLegacy = readSafeJson(path.join(legacyFiscalDir, FISCAL_RESPONSES_FILE));
    let collectedResponses = Array.isArray(rLegacy) ? rLegacy : null;

    const cCaja = readSafeJson(path.join(cajaDir, 'caja-config.json'));
    if (cCaja) merged.caja = normalizeCaja(cCaja);

    const tCaja = readSafeJson(path.join(cajaDir, 'thermal-printer.json'));
    if (tCaja) {
      merged.thermalPrinter = normalizeThermal(tCaja);
    } else {
      const tUser = readSafeJson(oldPrinter);
      if (tUser) merged.thermalPrinter = normalizeThermal(tUser);
    }

    const fCaja = readSafeJson(path.join(cajaDir, FISCAL_CONFIG_FILE));
    if (fCaja) merged.fiscal = normalizeFiscal(fCaja);

    const rCaja = readSafeJson(path.join(cajaDir, FISCAL_RESPONSES_FILE));
    if (Array.isArray(rCaja)) collectedResponses = rCaja;

    writeSettings(app, merged);
    if (Array.isArray(collectedResponses) && collectedResponses.length > 0) {
      writeFiscalResponsesFile(app, collectedResponses);
    }
    console.log('[SETTINGS] Archivo unificado creado en', target);
  } catch (e) {
    console.warn('[SETTINGS] Migración:', e.message);
  }
}

module.exports = {
  getTitanioposSettingsDir,
  getSettingsPath,
  getFiscalResponsesPath,
  readSettings,
  writeSettings,
  readFiscalResponsesFile,
  writeFiscalResponsesFile,
  splitFiscalResponsesFromUnifiedIfPresent,
  normalizeCaja,
  normalizeThermal,
  normalizeLabelPrinter,
  normalizeFiscal,
  normalizeUi,
  normalizeMegaPos,
  resolveMegaPosChannels,
  normalizePrintShare,
  normalizePrintShareHost,
  PRINT_SHARE_KINDS,
  DEFAULT_SETTINGS,
  DEFAULT_CAJA,
  DEFAULT_LABEL_PRINTER,
  DEFAULT_FISCAL,
  DEFAULT_UI,
  DEFAULT_MEGA_POS,
  DEFAULT_PRINT_SHARE,
  migrateToUnifiedSettings,
  SETTINGS_DIR,
  SETTINGS_FILENAME,
};
