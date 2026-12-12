# Megasoft VPOS 3.16.0 (Mega POS) — mapa de la integración

Integración del punto de venta Megasoft (Merchant Server + pinpad Verifone P200)
en TitanioPos. Este documento describe la arquitectura vigente de VPOS 3.16.0,
sus rutas locales en Windows y los módulos que la administran.

## Datos de producción

| Dato | Valor |
|---|---|
| Merchant Server | `ssl.megasoftve.com` |
| Puerto | `4772` (conexión SSL) |
| VPOS | `3.16.0` REST (Java 21 embebido) |
| Servicio local | `http://127.0.0.1:8085/vpos/...` |
| Pinpad | Verifone P200 (`ENGAGE`, USB / COM9) |
| Bancos | Bancaribe y Banesco (TDC/TDD) |
| Razón social | Comercializadora y Distribuidora el Arabito 222, F.P. — RIF V-216282228 |
| Aplicativo declarado | ArabitoFacturacion v1.0 (integrador: Titanio Group 1 C.A) |

## Módulos de este repositorio

| Archivo | Función |
|---|---|
| `bin/vpos-runtime-setup.ps1` | Script ejecutado por el instalador NSIS: prepara `C:\voucher\{vouchers,archivosControl,logs,cierres,precierres,reportesMesero}` y `C:\timer`, sincroniza el runtime `vpos-rest` hacia el marcador vigente (`vpos-3.16.0-r2`) preservando byte a byte los archivos de terminal (`conf\<VTID>\<VTID>.ini`, `<VTID>.ini_copia` y `conf\winpos.ini`) y archiva una copia de respaldo del runtime previo. |
| `build/installer.nsh` | Extrae `resources\vpos-rest`, ejecuta `bin\vpos-runtime-setup.ps1` y registra las exclusiones de Windows Defender para el runtime, el JRE embebido y las carpetas `C:\voucher` y `C:\timer`. |
| `mega-pos-manager.js` | Administra el ciclo de vida del servicio Java `ve.com.megasoft.vpos.service.VposWebService` en `127.0.0.1:8085`. Sincroniza el runtime si hace falta, aplica la configuración de tienda/pinpad en `conf/vposconf.ini` y `conf/vposuniversal.ini` en una sola escritura atómica preservando CRLF, prioriza `log4j-api`/`log4j-core`/`log4j-1.2-api` en el classpath pasando `-Dlog4j.configurationFile=<runtime>/conf/log4j2.xml`, sondea `/vpos/ping` de forma secuencial y detiene el servicio ordenadamente con `GET /vpos/terminate`. |
| `mega-pos-state-guard.js` | Inspección de solo lectura de `conf/<VTID>/<VTID>.ini`, verificación de archivos base de `conf/` (`vposconf.ini`, `vposuniversal.ini`) y validación de escritura en `C:\voucher\{vouchers,archivosControl,logs}` y `C:\timer`. |
| `mega-pos-handlers.js` | Handlers IPC: `mega-pos-transaction` (compra/anulación), `mega-pos-task` (cierre, precierre, reimpresión), `mega-pos-ping`, `mega-pos-last-tx`, `mega-pos-vouchers`, `mega-pos-read-voucher`, `mega-pos-network-diag`, `mega-pos-install-driver`, `mega-pos-detect-pinpad`. Aprobado = `codRespuesta === "00"`. |
| `main.js` | Registra los handlers de configuración (`mega-pos-config-get/save`, `mega-pos-restart`, `mega-pos-switch-channel`, `mega-pos-health`, `mega-pos-repair`, `mega-pos-config-dump/files`, `mega-pos-read-config-file`) y coordina el apagado ordenado al cerrar o actualizar la aplicación. |
| `preload.js` | Expone la API `megaPos*` al renderer vía `contextBridge`. |
| `titaniopos-settings-file.js` | Bloque `megaPos` del archivo de settings unificado: `enabled`, `serverHost`, `serverPort`, `ssl`, `vtid`, `id`, canal secundario (`secondaryHost`/`secondaryPort`/`secondarySsl`, `activeChannel`) y parámetros del pinpad Verifone. |
| `vpos-rest/` | Distribución oficial VPOS 3.16.0 de Megasoft (empaquetada vía `runtime.7z` en `extraResources`). |
| `drivers/verifone/` | Instalador MSI del driver Verifone P200 (`COM9`). |

## Archivos de configuración del VPOS 3.16.0

La aplicación sincroniza estos parámetros desde `titaniopos-settings.json` antes
de iniciar el servicio (omitiendo escrituras si el contenido no cambió y
preservando terminaciones de línea CRLF):

| Archivo | Secciones gestionadas |
|---|---|
| `conf/vposconf.ini` | `[server]` (`host`, `port`), `[SSL]` (`active`), `[vtid]` (`vtid`, `id`), `[driverComunicacionSerial]` (`driverComunicacionSerial`), `[pinpad]` (`marca=VERIFONE`, `tipoPuerto`, `dataSensibleEncriptada`), `[pinpad-verifone]` (`modelo`, `comandosNuevos`, `tipoPinblock`, `mantenerConexion`). |
| `conf/vposuniversal.ini` | `[COMPRA_MEDIOS_PAGO] activo=1`. |
| `conf/log4j2.xml` | Configuración oficial de logs de VPOS (`C:\voucher\logs\vpos.log` y `C:\voucher\logs\vposerr.log`). |
| `conf/confSeguridad.ini` | Credenciales internas del componente VPOS (sin modificaciones). |

## Rutas locales en Windows

| Ruta | Descripción |
|---|---|
| `%APPDATA%\titaniopos-electron\vpos-rest\` | Copia runtime escribible del servicio VPOS 3.16.0 (marcador `.installed-version` = `vpos-3.16.0-r2`). |
| `%APPDATA%\titaniopos-electron\vpos-rest\conf\<VTID>\<VTID>.ini` | Archivo de estado y secuencia del terminal, gestionado directamente por VPOS (junto con `<VTID>.ini_copia`). |
| `%APPDATA%\titaniopos-electron\vpos-rest\conf\winpos.ini` | Llave operativa de logon del terminal, gestionada por VPOS y preservada en sincronizaciones de runtime. |
| `Documentos\TitanioPOS-Settings\titaniopos-settings.json` | Configuración persistente de la caja (bloque `megaPos`). |
| `C:\voucher\` | Directorio de salida del VPOS (`vouchers`, `archivosControl`, `logs`, `cierres`, `precierres`, `reportesMesero`). |
| `C:\voucher\logs\vpos.log` | Log principal de VPOS 3.16.0 emitido por Log4j2 vía `conf\log4j2.xml`. |
| `C:\timer\` | Directorio de temporizadores del VPOS (`[path] pathtimer`). |
| `%USERPROFILE%\titaniopos-mega-pos.log` | Log del gestor de servicio con rotación automática a 5 MB (1 respaldo `.1`). |

## Ciclo de vida del servicio (`127.0.0.1:8085`)

- **Arranque:** asegura que el arranque quede centralizado en TitanioPos, verifica disponibilidad del puerto `8085`, sincroniza runtime y configuración, inicia Java 21 con `conf/log4j2.xml` y sondea `GET /vpos/ping` de forma secuencial.
- **Apagado:** envía `GET /vpos/terminate` y aguarda hasta `2,5 s` la salida normal del proceso Java; solo si el proceso continúa activo en `:8085` recurre a detención dirigida por PID.
- **Cierre / actualización de la app:** `shutdownBackgroundServers()` coordina el cierre ordenado de los servidores locales antes de salir o ejecutar `autoUpdater.quitAndInstall`.

## Repositorios relacionados

| Componente | Descripción |
|---|---|
| Frontend POS (`src/lib/api/mega-pos-transaction.ts`) | Cliente Electron del flujo de cobro, tareas y verificación de servicio (`runMegaPosTransaction`, `runMegaPosTask`, `pingMegaPos`, `isMegaPosApproved`). |
| Frontend POS (`src/app/(auth)/settings/caja/page.tsx`) | Configuración de caja: VTID, servidor, canal, pinpad, pruebas de servicio y visor de archivos en solo lectura. |
| Backend | Recibe los pagos con método `mega_pos` y almacena la respuesta JSON del terminal en `orders_payments.pinpad_response`. |

## Checklist de despliegue por caja

1. Ejecutar el instalador de TitanioPos (despliega `vpos-rest`, ejecuta `vpos-runtime-setup.ps1` y registra exclusiones de Defender automáticamente).
2. Conectar el pinpad Verifone P200 por USB e instalar el driver desde Settings → Caja (`COM9`).
3. Cargar el **VTID** asignado por Megasoft en Settings → Caja (el `id` de caja se completa automáticamente desde el número de caja a 4 dígitos) y guardar para reiniciar el servicio.
4. Ejecutar **Probar servicio** y validar una transacción de prueba con tarjeta.
5. Activar el interruptor **Mega POS** en la caja.
