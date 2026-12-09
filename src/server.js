// HTTP-сервер агента: API «АТОЛ. Web Requests» под /api/v2.
//
// Что есть (спецификация — openapi.yaml из самого Web Requests 1.0.4.0,
// http://<пк>:16732/docs/openapi.yaml):
//   GET    /api/v2/serverInfo                        (без авторизации, как у Web Requests)
//   GET    /api/v2/utils/mapping, /utils/deviceParametersStruct   (тоже без авторизации)
//   GET|PUT /api/v2/settings                         — общие настройки (settings.js)
//   GET    /api/v2/devices, POST /api/v2/devices
//   GET|PUT|DELETE /api/v2/devices/{id}              ({id} = default — ККТ по умолчанию)
//   POST   /api/v2/setDefaultDevice { id }           — в спецификации нет, но им
//          пользуется страница самого Web Requests; ответы сняты с него
//   POST   /api/v2/activateDevice, /api/v2/deactivateDevice   (?deviceID=)
//   POST   /api/v2/requests                         (?deviceID=)
//   GET|DELETE /api/v2/requests/{uuid}               (?deviceID=)
//   GET    /api/v2/getRequestsQueueStatus            (?deviceID=)
//   POST   /api/v2/operations/query*                 — через JSON-задания драйвера
// ?deviceID выбирает ККТ, без него — ККТ по умолчанию (как в спецификации и
// как было в Веб-сервере ККТ). Касса берёт deviceID из адреса «Атол Сервер»
// (http://<пк>:16732/api/v2/?deviceID=2) и шлёт его с заданием и опросом.
//
// Сверх Web Requests: GET|POST /api/v2/agentHttps и GET /agent.crt — HTTPS
// агента по кнопке (tls.js); GET|POST /api/v2/agentUpdate — версия и
// самообновление (update.js); POST /api/v2/agentRestart — перезапуск службой;
// POST /api/v2/agentService {action:'stop'|'start'} — остановить / запустить службу;
// GET|POST|DELETE /api/v2/agentUsers — учётные записи сервера (users.js).
//
// ТС ПИоТ (piot.js): /piot/* — сквозной путь к модулю проверки кодов
// маркировки (/piot/api/v3/codes/check → <модуль>/api/v3/codes/check), ответ
// модуля — как есть, с его HTTP-кодом; GET|PUT|POST /api/v2/agentPiot — адрес
// модуля, «Проверить связь» и подтверждение нового сертификата. Свои ошибки
// (нет связи, сертификат сменился) — 502 в формате ошибок агента.
// ЕСМ (esm.js): GET /api/v2/agentEsm?deviceID= — состояние ТС ПИоТ для ККТ;
// POST {action: 'openShift' | 'closeShift' | 'reopenShift', operator} |
// {action: 'register'} | {action: 'lm', login, password} — настройка «под ключ».
// Состояние смены (shift) агент читает у самой ККТ: closed | opened | expired.
//
// Страница настроек — GET / (файлы в src/ui), на тех же запросах. Авторизация
// у неё та же, что у API: браузер спросит логин и пароль, если учётки заведены.
//
// Ошибки — как у Web Requests: { error: { code: 505, description } } и
// HTTP-код по смыслу (400, 401, 404, 409).
//
// CORS: касса открыта со страницы https://app.kktsite.ru и ходит на агент по
// http://localhost или адресу в локальной сети. Отвечаем на предварительный
// запрос и для доступа к локальной сети (Access-Control-Allow-Private-Network)
// — Web Requests этого заголовка не шлёт, а старые версии Chrome без него не
// пускают страницу из интернета к локальному адресу.

import { bDebugOn } from './debug.js';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { AgentError, Device } from './device.js';
import { oDriverInfo } from './driver.js';
import { oShtrihDriverInfo } from './shtrih-drv.js';
import { pPiotPortHolder } from './port-holder.js';
import { pComproxyState } from './comproxy.js';
import { oMapping } from './mapping.js';
import { oPolicyAccess, oPutPolicyAccess, pPortList, pFindKkt, pShtrihSwitch, pShtrihSetSocks } from './core.js';
import { bSamePort } from './serial-id.js';
import { oSocksStatus } from './socks.js';
import { oGetSettings, oPutSettings } from './settings.js';
import { oPiotStatus, oPutPiot, oTrustPiot, pPiotCheck, pPiotForward, PiotError, sPiotTarget } from './piot.js';
import { EsmError, pEsmRegister, pEsmSetLm, pEsmState } from './esm.js';
import { pInstallState, pOpenInstallTerminal, pPackLicense, PiotInstallError, pSavePack, pStartJob, S_ESP_OFFER } from './piot-install.js';

/** Адрес модуля ПИоТ для журнала: какой модуль ответил (тест 25.11.2026) — без логина и пароля. */
function sPiotLogTarget() {
  try {
    const oUrl = new URL(sPiotTarget());
    oUrl.username = '';
    oUrl.password = '';
    return oUrl.href.replace(/\/+$/, '');
  } catch {
    return '?';
  }
}
import { aUserNames, bCheckBasic, fAddUser, fDeleteUser } from './users.js';

const N_MAX_BODY = 1024 * 1024;

// Страница настроек: четыре файла, читаются при запуске. Отдаются только они —
// путь из запроса в файловую систему не попадает.
const O_UI = Object.fromEntries([
  ['/', 'settings.html', 'text/html'],
  ['/settings.js', 'settings.js', 'text/javascript'],
  ['/settings.css', 'settings.css', 'text/css'],
  ['/wizard.js', 'wizard.js', 'text/javascript'],
  ['/vendors.js', 'vendors.js', 'text/javascript'],
].map(([sPath, sFile, sType]) => [sPath, {
  aBody: readFileSync(new URL(`./ui/${sFile}`, import.meta.url)),
  sType: `${sType}; charset=utf-8`,
}]));

// /operations/query* → JSON-задание драйвера. Ответ — то, что вернул драйвер:
// у Web Requests поля местами другие (он собирает их не JSON-заданием), но
// касса этими путями не пользуется — они для служебных страниц и проверок.
const O_OPERATIONS = {
  queryDeviceStatus: 'getDeviceStatus',
  queryDeviceInfo: 'getDeviceInfo',
  queryShiftStatus: 'getShiftStatus',
  queryShiftTotals: 'getShiftTotals',
  queryFnInfo: 'getFnInfo',
  queryFnStatus: 'getFnStatus',
  queryOfdExchangeStatus: 'ofdExchangeStatus',
  queryIsmExchangeStatus: 'ismExchangeStatus',
  queryLicenses: 'getLicenses',
};

/** Заводской номер подключённой ККТ ('' — не подключена или не ответила). */
async function pDeviceSerial(oDevice) {
  if (!oDevice.oHandle) return '';
  try {
    const oInfo = await oDevice.pOperation({ type: 'getDeviceInfo' });
    return String(oInfo?.deviceInfo?.serial ?? oInfo?.serial ?? '');
  } catch {
    return '';
  }
}

/** Смена у самой ККТ: {state: closed | opened | expired, number} или null (не ответила). */
async function pDeviceShift(oDevice) {
  if (!oDevice.oHandle) return null;
  try {
    const oStatus = (await oDevice.pOperation({ type: 'getShiftStatus' }))?.shiftStatus;
    return oStatus?.state ? { state: String(oStatus.state), number: Number(oStatus.number) || 0 } : null;
  } catch {
    return null;
  }
}

/**
 * Задание в очередь ККТ, как от кассы, и дождаться результата (до nTimeoutMs).
 * Ошибка задания — AgentError с текстом драйвера.
 */
async function pRunQueued(oDevice, aTasks, nTimeoutMs = 120e3) {
  const sUuid = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  oDevice.oAddRequest(sUuid, aTasks);
  const nUntil = Date.now() + nTimeoutMs;
  for (;;) {
    const aResults = oDevice.oGetRequest(sUuid).results;
    const oFailed = aResults.find((o) => o.status === 'error' || o.status === 'canceled');
    if (oFailed) throw new AgentError(409, oFailed.error?.description || 'ККТ не выполнила задание');
    if (aResults.every((o) => o.status === 'ready')) return aResults.map((o) => o.result);
    if (Date.now() > nUntil) throw new AgentError(504, 'ККТ не ответила вовремя — проверьте состояние смены и повторите');
    await new Promise((f) => setTimeout(f, 300));
  }
}

/** Дата-время с часовым поясом ПК, как в serverInfo Web Requests. */
function sLocalDateTime(oDate = new Date()) {
  const nOffset = -oDate.getTimezoneOffset();
  const sSign = nOffset >= 0 ? '+' : '-';
  const fPad = (n) => String(Math.abs(n)).padStart(2, '0');
  const oLocal = new Date(oDate.getTime() + nOffset * 60000);
  return oLocal.toISOString().slice(0, 19) + sSign + fPad(Math.trunc(nOffset / 60)) + ':' + fPad(nOffset % 60);
}

const S_OS = { win32: 'windows', darwin: 'macos' }[process.platform] || process.platform;

function fCors(oReq, oRes) {
  const sOrigin = oReq.headers.origin;
  oRes.setHeader('Access-Control-Allow-Origin', sOrigin || '*');
  if (sOrigin) {
    oRes.setHeader('Access-Control-Allow-Credentials', 'true');
    oRes.setHeader('Vary', 'Origin');
  }
}

// Запрос со страницы самого агента, а не с чужого сайта в браузере кассира:
// CORS агента пускает любые сайты (касса, как у Web Requests), а установка
// ТС ПИоТ запускает программы с правами системы. Без Origin (curl) — можно.
function bSameOrigin(oReq) {
  const sSite = oReq.headers['sec-fetch-site'];
  if (sSite && sSite !== 'same-origin' && sSite !== 'none') return false;
  const sOrigin = oReq.headers.origin;
  if (!sOrigin) return true;
  try {
    return new URL(sOrigin).host === oReq.headers.host;
  } catch {
    return false;
  }
}

function fSend(oRes, nStatus, vBody) {
  const sBody = vBody === undefined ? '' : JSON.stringify(vBody);
  oRes.writeHead(nStatus, sBody ? { 'Content-Type': 'application/json; charset=utf-8' } : {});
  oRes.end(sBody);
}

function fSendError(oRes, nStatus, sDescription) {
  fSend(oRes, nStatus, { error: { code: 505, description: sDescription } });
}

function pReadBody(oReq) {
  return new Promise((fResolve, fReject) => {
    const aChunks = [];
    let nSize = 0;
    oReq.on('data', (aChunk) => {
      nSize += aChunk.length;
      if (nSize > N_MAX_BODY) {
        fReject(new AgentError(413, 'Слишком большой запрос'));
        oReq.destroy();
        return;
      }
      aChunks.push(aChunk);
    });
    oReq.on('end', () => fResolve(Buffer.concat(aChunks)));
    oReq.on('error', fReject);
  });
}

async function pReadJson(oReq) {
  const sText = (await pReadBody(oReq)).toString('utf8');
  if (!sText.trim()) return {};
  try {
    return JSON.parse(sText);
  } catch (oError) {
    throw new AgentError(400, oError.message);
  }
}

/**
 * oOptions: { oRegistry, sVersion, fLog, oHttps, oUpdater, oRestart }. oHttps —
 * контроллер HTTPS из tls.js, oUpdater — самообновление из update.js, oRestart —
 * { bCan, pRestart } перезапуск сервера службой (main.js); все необязательны.
 */
/** Порты, которые держат подключённые ККТ агента: [{ id, name, com, channel }]. */
/** COM-порт из адреса драйвера Посцентра: serial:///dev/ttyACM0, serial://ttyACM0, serial://COM3. */
export function sDriverUriCom(sUri) {
  const s = /^serial:\/\/([^?]+)/i.exec(String(sUri || ''))?.[1] ?? '';
  if (!s) return '';
  return s.startsWith('/') || /^COM\d+$/i.test(s) ? s : `/dev/${s}`;
}

function aHeldPortsOf(oRegistry) {
  // ККТ через драйвер Посцентра, которую хотят подключённой, держит порт и без
  // связи: агент переподключает её сам, и поиск, придя туда же (по сети USB —
  // TCP 7778, второе соединение ККТ не принимает), мешал ей подключиться —
  // «нет связи» без конца (Win7, 23.11.2026).
  return [...oRegistry.mDevices.values()].filter((o) => o.oHandle || (o.bWantActive && o.connectionSettings.port === 'driver')).map((o) => ({
    id: o.id,
    name: o.name,
    com: o.connectionSettings.port === 'com' ? o.connectionSettings.com
      : o.connectionSettings.port === 'driver' ? sDriverUriCom(o.connectionSettings.driverUri) : '',
    channel: o.oHandle?.sChannel || (o.connectionSettings.port === 'rndis' ? 'rndis' : ''),
    // Через драйвер по сети USB ККТ держит TCP 192.168.137.111:7778 — второе
    // соединение ККТ не обслуживает: поиск туда не ходит.
    rndisByDriver: o.connectionSettings.port === 'driver' && /^tcp:\/\/192\.168\.137\.111\b/i.test(o.connectionSettings.driverUri || ''),
    osNet: Boolean(o.oHandle?.bOsNet),
    // Режим USB Штриха — через саму ККТ (в очереди её обращений).
    // async: не подключённая ККТ бросает сразу — поиск ловит это как отказ.
    pMode: String(o.connectionSettings.model) === 'shtrih' ? async () => o.pShtrihMode(false) : null,
  }));
}

export function oCreateAgentServer({ oRegistry, sVersion, fLog = () => {}, oHttps = null, oUpdater = null, oRestart = null }) {
  const aHeldPorts = () => aHeldPortsOf(oRegistry);
  async function pRoute(oReq, oRes, oUrl) {
    const sPath = oUrl.pathname.replace(/\/+$/, '');
    const sMethod = oReq.method;
    const sDeviceId = oUrl.searchParams.get('deviceID') || '';

    if (sPath === '/api/v2/serverInfo' && sMethod === 'GET') {
      const oDriver = oDriverInfo();
      return fSend(oRes, 200, {
        serverVersion: sVersion,
        driverVersion: oDriver.version || '',
        os: S_OS,
        currentDateTime: sLocalDateTime(),
        // Сверх полей Web Requests: чем отличается агент и что с драйвером.
        product: 'kktsite-agent',
        driverPath: oDriver.path || '',
        driverError: oDriver.error || '',
        driverMissing: Boolean(oDriver.missing),
        driverWarning: oDriver.warning || '',
        canRestart: Boolean(oRestart?.bCan),
        stopped: Boolean(oRestart?.bStopped) && !oRestart?.bInstalling,
        piotInstalling: Boolean(oRestart?.bInstalling),
        shtrihDriverPath: oShtrihDriverInfo().path || '',
        shtrihDriverError: oShtrihDriverInfo().error || '',
        shtrihDriverArchError: oShtrihDriverInfo().archError || '',
        shtrihDriverRequested: oShtrihDriverInfo().requested || '',
      });
    }

    if (sPath === '/api/v2/utils/mapping' && sMethod === 'GET') return fSend(oRes, 200, oMapping());
    if (sPath === '/api/v2/utils/deviceParametersStruct' && sMethod === 'GET') {
      const { lastError, isConnecting, ...oStruct } = new Device({ id: '' }).oDescribe();
      return fSend(oRes, 200, { ...oStruct, name: '', hasLicense: false });
    }

    if (!bCheckBasic(oReq.headers.authorization)) {
      oRes.setHeader('WWW-Authenticate', 'Basic realm="kktsite-agent", charset="UTF-8"');
      return fSendError(oRes, 401, 'unauthorized');
    }

    const oUi = O_UI[oUrl.pathname];
    if (oUi && sMethod === 'GET') {
      oRes.writeHead(200, {
        'Content-Type': oUi.sType,
        'Cache-Control': 'no-cache',
        // Страница управляет ККТ: не встраивать в чужие страницы, скрипты — только свои.
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
      return oRes.end(oUi.aBody);
    }

    // HTTPS агента (tls.js) — своё, у Web Requests такого нет.
    if (oUrl.pathname === '/agent.crt' && sMethod === 'GET' && oHttps) {
      const sPem = oHttps.sCertificatePem();
      if (!sPem) return fSendError(oRes, 404, 'Сертификат ещё не выпущен');
      oRes.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="kktsite-agent.crt"',
      });
      return oRes.end(sPem);
    }
    if (sPath === '/api/v2/agentHttps' && oHttps) {
      if (sMethod === 'GET') return fSend(oRes, 200, oHttps.oStatus());
      if (sMethod === 'POST') {
        const { action } = await pReadJson(oReq);
        if (action === 'issue') {
          try {
            await oHttps.pIssue();
          } catch (oError) {
            throw new AgentError(409, `Сертификат выпущен, но HTTPS не включился: ${oError.message}`);
          }
        } else if (action === 'disable') {
          await oHttps.pDisable();
        } else {
          throw new AgentError(400, "action: 'issue' — выпустить сертификат и включить, 'disable' — выключить");
        }
        return fSend(oRes, 200, oHttps.oStatus());
      }
    }

    // Перезапуск сервера (после обновления драйвера Атола: драйвер загружается
    // при запуске). Ответить сразу, а перезапуститься — когда очереди опустеют;
    // поднимет служба. Без службы перезапускать некому — 409.
    if (sPath === '/api/v2/agentRestart' && sMethod === 'POST') {
      if (!oRestart?.bCan) throw new AgentError(409, 'Сервер запущен не службой — перезапустите его вручную');
      fSend(oRes, 200, {});
      setImmediate(() => oRestart.pRestart().catch((oError) => fLog(`Перезапуск: ${oError.message}`, 'warn')));
      return undefined;
    }

    // Остановить / запустить службу (кнопка на вкладке «Доступ»). Остановленный
    // агент — без драйверов и ККТ: отвечает только страница и эти вызовы.
    if (sPath === '/api/v2/agentService' && sMethod === 'POST') {
      if (!oRestart?.bCan) throw new AgentError(409, 'Сервер запущен не службой — остановите или запустите его вручную');
      const { action } = await pReadJson(oReq);
      if (action !== 'stop' && action !== 'start') throw new AgentError(400, "action: 'stop' — остановить службу, 'start' — запустить");
      fSend(oRes, 200, {});
      setImmediate(() => oRestart.pSetStopped(action === 'stop').catch((oError) => fLog(`Служба: ${oError.message}`, 'warn')));
      return undefined;
    }

    // Учётные записи сервера (basic-авторизация, users.js). Первая включает
    // вход, удаление последней — выключает.
    if (sPath === '/api/v2/agentUsers') {
      if (sMethod === 'GET') return fSend(oRes, 200, { users: aUserNames() });
      if (sMethod === 'POST') {
        const { name, password } = await pReadJson(oReq);
        try {
          fAddUser(String(name ?? ''), String(password ?? ''));
        } catch (oError) {
          throw new AgentError(400, oError.message);
        }
        return fSend(oRes, 200, { users: aUserNames() });
      }
      if (sMethod === 'DELETE') {
        try {
          fDeleteUser(oUrl.searchParams.get('name') || '');
        } catch (oError) {
          throw new AgentError(404, oError.message);
        }
        return fSend(oRes, 200, { users: aUserNames() });
      }
    }

    // Установка ТС ПИоТ из архива ЕСП (piot-install.js) — работает и в режиме
    // установки (агент без драйверов): страница следит за ходом.
    //   GET  ?pack=<путь> — найденные архивы, план, ход и журнал (Linux — команда);
    //   POST { action: 'install', pack } — Windows: задание и перезапуск в режим установки;
    //   PUT  agentPiotPack?name=<имя.zip> — архив со страницы (тело — сам файл).
    if (sPath === '/api/v2/agentPiotInstall' || sPath === '/api/v2/agentPiotPack') {
      const sDriverVersion = oDriverInfo().loaded ? String(oDriverInfo().version || '') : '';
      try {
        if (sPath === '/api/v2/agentPiotInstall' && sMethod === 'GET' && oUrl.searchParams.get('license')) {
          return fSend(oRes, 200, { text: await pPackLicense(oUrl.searchParams.get('pack') || ''), offer: S_ESP_OFFER });
        }
        if (sPath === '/api/v2/agentPiotInstall' && sMethod === 'GET') {
          return fSend(oRes, 200, await pInstallState({ sPack: oUrl.searchParams.get('pack') || '', sVendor: oUrl.searchParams.get('vendor') || '', sDriverVersion, bInstalling: Boolean(oRestart?.bInstalling) }));
        }
        if (!bSameOrigin(oReq)) throw new AgentError(403, 'Установка ТС ПИоТ — только со страницы сервера кассы');
        if (sPath === '/api/v2/agentPiotPack' && sMethod === 'PUT') {
          if (oRestart?.bInstalling) throw new AgentError(409, 'Идёт установка ТС ПИоТ — дождитесь окончания');
          return fSend(oRes, 200, await pSavePack(oReq, oUrl.searchParams.get('name') || ''));
        }
        if (sPath === '/api/v2/agentPiotInstall' && sMethod === 'POST') {
          const { action, pack, acceptLicense, lmCompat } = await pReadJson(oReq);
          // Linux: окно терминала на рабочем столе с командой установки (sudo спросит пароль там).
          if (action === 'terminal') return fSend(oRes, 200, await pOpenInstallTerminal({ sPack: String(pack || ''), bAccepted: acceptLicense === true, bLmCompat: lmCompat === true }));
          if (action !== 'install') throw new AgentError(400, "action: 'install' или 'terminal' (с pack — путь архива из списка)");
          if (oRestart?.bInstalling) throw new AgentError(409, 'Установка ТС ПИоТ уже идёт');
          if (!oRestart?.bCan) throw new AgentError(409, 'Сервер запущен не службой — установка ТС ПИоТ невозможна: после неё сервер должен перезапуститься');
          const oJob = await pStartJob({ sPack: String(pack || ''), sDriverVersion, bAccepted: acceptLicense === true, sBy: oReq.socket.remoteAddress || '' });
          fLog(`ТС ПИоТ: установка из ${oJob.pack} — перезапуск в режим установки`);
          fSend(oRes, 200, { job: oJob });
          setImmediate(() => oRestart.pRestart().catch((oError) => fLog(`Перезапуск: ${oError.message}`, 'warn')));
          return undefined;
        }
      } catch (oError) {
        if (oError instanceof PiotInstallError) throw new AgentError(409, oError.message);
        throw oError;
      }
    }

    // Остановленная служба: всё, что ниже (ККТ, задания, настройки, обновление), — нет.
    if (oRestart?.bStopped) throw new AgentError(503, 'Служба агента остановлена — запустите её на странице агента, вкладка «Доступ»');

    // Версия и самообновление (update.js) — своё, у Web Requests такого нет.
    if (sPath === '/api/v2/agentUpdate' && oUpdater) {
      if (sMethod === 'GET') return fSend(oRes, 200, oUpdater.oStatus());
      if (sMethod === 'POST') {
        const { action, auto } = await pReadJson(oReq);
        try {
          if (action === 'check') await oUpdater.pCheck();
          else if (action === 'install') await oUpdater.pInstall();
          else if (action === 'auto') oUpdater.fSetAuto(auto);
          else throw new AgentError(400, "action: 'check' | 'install' | 'auto' (с auto: true/false)");
        } catch (oError) {
          if (oError instanceof AgentError) throw oError;
          throw new AgentError(409, oError.message);
        }
        return fSend(oRes, 200, oUpdater.oStatus());
      }
    }

    // ТС ПИоТ (piot.js): сквозной путь к модулю и его настройка.
    if (sPath === '/piot' || sPath.startsWith('/piot/')) {
      const aBody = sMethod === 'GET' || sMethod === 'HEAD' ? undefined : await pReadBody(oReq);
      // Касса бросила запрос (не дождалась) — не держать и запрос к модулю.
      // Без AbortController: в Node 12 (сборка для Windows 7) его нет.
      let fAbort = null, bGone = false;
      oRes.on('close', () => { if (!oRes.writableFinished) { bGone = true; fAbort?.(); } });
      const nStart = Date.now();
      const sTail = oUrl.pathname.slice('/piot'.length) || '/';
      try {
        const oAnswer = await pPiotForward({
          sMethod,
          sPath: sTail + oUrl.search,
          aBody,
          sContentType: oReq.headers['content-type'],
          sAccept: oReq.headers.accept,
          fOnAbort: (f) => { fAbort = f; if (bGone) f(); },
          fLog,
        });
        // Коды маркировки в журнал не пишем — только адрес модуля, путь и итог.
        // Отказ 4xx — с причиной модуля (errorCode/errorDescription или code/message):
        // без неё в журнале агента видно лишь «400». Код маркировки в тексте
        // закрываем.
        let sWhy = '';
        if (oAnswer.nStatus >= 400 && oAnswer.nStatus < 500 && /json/i.test(oAnswer.sContentType)) {
          try {
            const oJson = JSON.parse(oAnswer.aBody.toString('utf8'));
            const vCode = oJson.errorCode !== undefined ? oJson.errorCode : oJson.code;
            const sText = String(oJson.errorDescription || oJson.message || oJson.description || '').replace(/01\d{14}21[^\s\]"']+/g, '[код]').slice(0, 200);
            if (sText || vCode !== undefined) sWhy = ` — модуль: ${vCode !== undefined ? `код ${vCode}` : ''}${sText ? `: ${sText}` : ''}`;
          } catch { /* не JSON — причины нет */ }
        }
        fLog(`ПИоТ: ${sMethod} ${sPiotLogTarget()}${sTail} → ${oAnswer.nStatus} (${Date.now() - nStart} мс)${sWhy}`);
        oRes.writeHead(oAnswer.nStatus, oAnswer.sContentType ? { 'Content-Type': oAnswer.sContentType } : {});
        return oRes.end(oAnswer.aBody);
      } catch (oError) {
        if (oError.name === 'AbortError') return undefined;
        if (!(oError instanceof PiotError)) throw oError;
        fLog(`ПИоТ: ${sMethod} ${sPiotLogTarget()}${sTail} — ${oError.message}`, 'warn');
        return fSendError(oRes, 502, oError.message);
      }
    }
    if (sPath === '/api/v2/agentPiot') {
      if (sMethod === 'GET') return fSend(oRes, 200, oPiotStatus());
      if (sMethod === 'PUT') return fSend(oRes, 200, oPutPiot(await pReadJson(oReq)));
      if (sMethod === 'POST') {
        const oBody = await pReadJson(oReq);
        if (oBody.action === 'check') return fSend(oRes, 200, await pPiotCheck({ fLog }));
        if (oBody.action === 'trust') return fSend(oRes, 200, oTrustPiot(oBody));
        throw new AgentError(400, "action: 'check' — проверить связь, 'trust' (с fingerprint) — доверять новому сертификату");
      }
    }

    // ЕСМ «под ключ» для ККТ deviceID: смена, регистрация ТС ПИоТ, ЛМ ЧЗ.
    if (sPath === '/api/v2/agentEsm') {
      // GET без ККТ (мастер ТС ПИоТ: ККТ его производителя ещё не добавлена) —
      // состояние самого ЕСМ, а не ККТ по умолчанию: та может быть другого производителя.
      const oDevice = sMethod === 'GET' && !sDeviceId ? null : oRegistry.oGet(sDeviceId);
      const sSerial = oDevice ? await pDeviceSerial(oDevice) : '';
      // Драйвер Посцентра загружен — его модулю ТС ПИоТ нужен :4042: занят чужим (служба АТОЛ) — мастер предупредит.
      // КОМ-прокси (Вики): :4042 — его DkktAgent; занят модулем Посцентра в агенте или службой АТОЛ — тоже.
      const pState = async () => {
        const oComproxy = await pComproxyState().catch(() => null);
        const bPort = oShtrihDriverInfo().loaded || Boolean(oComproxy);
        return { ...await pEsmState(sSerial), deviceSerial: sSerial, piotTarget: sPiotTarget(), shift: oDevice ? await pDeviceShift(oDevice) : null, piotPort: bPort ? await pPiotPortHolder() : null, comproxy: oComproxy };
      };
      if (sMethod === 'GET') return fSend(oRes, 200, await pState());
      if (sMethod === 'POST') {
        const oBody = await pReadJson(oReq);
        try {
          // Смена: открыть, закрыть или переоткрыть (истекла — закрыть и открыть
          // одним заданием). Кассир — в отчёты о закрытии и открытии смены.
          const O_SHIFT = {
            openShift: [['openShift'], 'открыта'],
            closeShift: [['closeShift'], 'закрыта'],
            reopenShift: [['closeShift', 'openShift'], 'переоткрыта'],
          };
          if (O_SHIFT[oBody.action]) {
            const [aTypes, sDone] = O_SHIFT[oBody.action];
            const sName = String(oBody.operator ?? '').trim();
            if (!sName) throw new AgentError(400, 'Укажите кассира: его имя войдёт в отчёт о смене');
            await pRunQueued(oDevice, aTypes.map((type) => ({ type, operator: { name: sName.slice(0, 64) } })));
            fLog(`ЕСМ: ККТ [${oDevice.id}] — смена ${sDone} (кассир ${sName})`);
            return fSend(oRes, 200, await pState());
          }
          if (oBody.action === 'register') {
            // Перед регистрацией — смена у самой ККТ: страница могла быть открыта давно.
            const oShift = await pDeviceShift(oDevice);
            let tspiotId;
            let oState;
            try {
              ({ tspiotId, state: oState } = await pEsmRegister(sSerial, { sShift: oShift?.state || '' }));
            } catch (oError) {
              if (oError instanceof EsmError) fLog(`ЕСМ: ККТ [${oDevice.id}] — ТС ПИоТ не зарегистрирован: ${oError.message}`);
              throw oError;
            }
            fLog(`ЕСМ: ККТ [${oDevice.id}] — ТС ПИоТ зарегистрирован, ${tspiotId}`);
            // Модуль этой ККТ — на своём порту (вторая ККТ — 51402 и т. д.): если
            // адрес модуля не задавали руками, ставим его.
            if (oState.piotUrl && !oPiotStatus().url && oState.piotUrl !== sPiotTarget()) oPutPiot({ url: oState.piotUrl });
            return fSend(oRes, 200, await pState());
          }
          if (oBody.action === 'lm') {
            await pEsmSetLm(sSerial, oBody);
            return fSend(oRes, 200, await pState());
          }
        } catch (oError) {
          if (oError instanceof EsmError) throw new AgentError(409, oError.message);
          throw oError;
        }
        throw new AgentError(400, "action: 'openShift' | 'closeShift' | 'reopenShift' (с operator), 'register' или 'lm' (с login и password)");
      }
    }

    // Ключ лицензии и адрес сервера политик для kkt-core (Штрих-М): присылает
    // касса, когда кассир вошёл в учётку; ключ наружу — только хвостом.
    if (sPath === '/api/v2/agentPolicy') {
      if (sMethod === 'GET') {
        const { license, policyUrl } = oPolicyAccess();
        return fSend(oRes, 200, { license: license ? '…' + license.slice(-4) : '', policyUrl });
      }
      if (sMethod === 'PUT') {
        try {
          return fSend(oRes, 200, oPutPolicyAccess(await pReadJson(oReq)));
        } catch (oError) {
          if (oError instanceof AgentError) throw oError;
          throw new AgentError(400, oError.message);
        }
      }
    }

    // Обмен с сервером политик сейчас за все ККТ через kkt-core (кнопка
    // «Синхронизировать» в «Лицензии»): разрешение, устаревшее на сервере, — не ждать интервала.
    if (sPath === '/api/v2/agentPolicySync' && sMethod === 'POST') return fSend(oRes, 200, { devices: await oRegistry.pPolicySync() });

    // COM-порты ПК с распознанными ККТ (страница: выбор порта Штриха-М).
    if (sPath === '/api/v2/agentPorts' && sMethod === 'GET') return fSend(oRes, 200, await pPortList());
    // SOCKS-сервер агента для ККТ (socks.js; включается в общих настройках).
    if (sPath === '/api/v2/agentSocks' && sMethod === 'GET') return fSend(oRes, 200, oSocksStatus());
    // SOCKS в Штрихе: POST { from: { channel, com? }, socks: true|false } — с
    // перезагрузкой ККТ. Подключённую ККТ на это время отключаем, как при смене канала.
    if (sPath === '/api/v2/agentShtrihSocks' && sMethod === 'POST') {
      const { from: oFrom = {}, socks: bSocks } = await pReadJson(oReq);
      const oHeld = aHeldPorts().find((o) => (oFrom.channel === 'rndis' ? o.channel === 'rndis' || o.rndisByDriver : o.com && bSamePort(String(o.com), String(oFrom.com))));
      try {
        if (oHeld) await oRegistry.pSetActive(oHeld.id, false);
        return fSend(oRes, 200, { ...await pShtrihSetSocks(oFrom, Boolean(bSocks)), ...(oHeld ? { deactivated: oHeld.id } : {}) });
      } catch (oError) {
        if (oHeld) oRegistry.pSetActive(oHeld.id, true).catch(() => {});
        if (oError instanceof AgentError) throw oError;
        throw new AgentError(409, `SOCKS в ККТ не переключить: ${oError.message}`);
      }
    }
    // ККТ на этом ПК — окно «Добавить ККТ»: по всем каналам (COM, сеть USB);
    // порты подключённых ККТ агента не открываются — помечены heldBy.
    if (sPath === '/api/v2/agentFind' && sMethod === 'GET') return fSend(oRes, 200, await pFindKkt(aHeldPorts()));
    // Перевести Штрих-М на другой канал: POST { from: { channel, com? }, to }.
    // Порт держит подключённая ККТ агента — VCOM ↔ PPP через неё (без
    // отключения), иначе её отключаем: окно настроек подключит её заново.
    if (sPath === '/api/v2/agentSwitch' && sMethod === 'POST') {
      const { from: oFrom = {}, to: sTo } = await pReadJson(oReq);
      const oHeld = aHeldPorts().find((o) => (oFrom.channel === 'rndis' ? o.channel === 'rndis' || o.rndisByDriver : o.com && bSamePort(String(o.com), String(oFrom.com))));
      try {
        if (oHeld && oFrom.channel !== 'rndis' && sTo !== 'rndis') {
          const oDevice = oRegistry.oGet(oHeld.id);
          await oDevice.pShtrihMode(true, sTo === 'ppp');
          return fSend(oRes, 200, { channel: oDevice.oHandle?.sChannel || sTo, com: oFrom.com, name: oHeld.name, heldBy: oHeld.id });
        }
        if (oHeld) await oRegistry.pSetActive(oHeld.id, false);
        return fSend(oRes, 200, { ...await pShtrihSwitch(oFrom, sTo), ...(oHeld ? { deactivated: oHeld.id } : {}) });
      } catch (oError) {
        // Не вышло — ККТ, отключённую на это время, подключаем обратно.
        if (oHeld) oRegistry.pSetActive(oHeld.id, true).catch(() => {});
        if (oError instanceof AgentError) throw oError;
        throw new AgentError(409, `Канал не сменить: ${oError.message}`);
      }
    }
    // Режим USB Штриха-М: GET — какой сейчас; POST { marking: true|false } —
    // переключить (до минуты: ККТ может перезагрузиться).
    if (sPath === '/api/v2/agentShtrihMode') {
      const oDevice = oRegistry.oGet(sDeviceId);
      if (sMethod === 'GET') return fSend(oRes, 200, await oDevice.pShtrihMode(false));
      if (sMethod === 'POST') return fSend(oRes, 200, await oDevice.pShtrihMode(true, Boolean((await pReadJson(oReq)).marking)));
    }

    if (sPath === '/api/v2/settings') {
      if (sMethod === 'GET') return fSend(oRes, 200, oGetSettings());
      if (sMethod === 'PUT') {
        oPutSettings(await pReadJson(oReq));
        return fSend(oRes, 200, {});
      }
    }

    if (sPath === '/api/v2/setDefaultDevice' && sMethod === 'POST') {
      oRegistry.fSetDefaultById((await pReadJson(oReq)).id);
      return fSend(oRes, 200, {});
    }

    if (sPath === '/api/v2/devices') {
      if (sMethod === 'GET') return fSend(oRes, 200, oRegistry.aList());
      if (sMethod === 'POST') {
        const oDevice = oRegistry.oAdd(await pReadJson(oReq));
        return fSend(oRes, 201, oDevice.oDescribe());
      }
    }

    const aDevice = /^\/api\/v2\/devices\/([^/]+)$/.exec(sPath);
    if (aDevice) {
      const sId = decodeURIComponent(aDevice[1]);
      if (sMethod === 'GET') return fSend(oRes, 200, oRegistry.oGet(sId).oDescribe());
      if (sMethod === 'PUT') return fSend(oRes, 200, (await oRegistry.pUpdate(sId, await pReadJson(oReq))).oDescribe());
      if (sMethod === 'DELETE') {
        await oRegistry.pDelete(sId);
        return fSend(oRes, 200, {});
      }
    }

    if ((sPath === '/api/v2/activateDevice' || sPath === '/api/v2/deactivateDevice') && sMethod === 'POST') {
      // Идентификатор можно передать и в теле — для совместимости с релизом
      // 10.7.0.0 Web Requests принимает оба варианта.
      const oBody = await pReadJson(oReq);
      const sId = sDeviceId || oBody.deviceID || '';
      await oRegistry.pSetActive(oRegistry.oGet(sId).id, sPath === '/api/v2/activateDevice');
      return fSend(oRes, 200, {});
    }

    if (sPath === '/api/v2/requests' && sMethod === 'POST') {
      const oBody = await pReadJson(oReq);
      const oDevice = oRegistry.oGet(sDeviceId);
      // ККТ включили после запуска агента — подключить сейчас, а не ждать
      // следующей попытки по таймеру.
      await oDevice.pReconnect();
      return fSend(oRes, 201, oDevice.oAddRequest(oBody.uuid, oBody.request));
    }

    const aRequest = /^\/api\/v2\/requests\/([^/]+)$/.exec(sPath);
    if (aRequest) {
      const sUuid = decodeURIComponent(aRequest[1]);
      const oDevice = oRegistry.oGet(sDeviceId);
      if (sMethod === 'GET') return fSend(oRes, 200, oDevice.oGetRequest(sUuid));
      if (sMethod === 'DELETE') {
        oDevice.fCancelRequest(sUuid);
        return fSend(oRes, 200, {});
      }
    }

    if (sPath === '/api/v2/getRequestsQueueStatus' && sMethod === 'GET') {
      return fSend(oRes, 200, oRegistry.oGet(sDeviceId).oQueueStatus());
    }

    const aOperation = /^\/api\/v2\/operations\/([A-Za-z]+)$/.exec(sPath);
    if (aOperation && sMethod === 'POST') {
      const sTask = O_OPERATIONS[aOperation[1]];
      if (!sTask) return fSendError(oRes, 501, `Операция ${aOperation[1]} агентом пока не поддерживается`);
      await pReadJson(oReq);
      return fSend(oRes, 200, await oRegistry.oGet(sDeviceId).pOperation({ type: sTask }));
    }

    return fSendError(oRes, 404, `Нет такого метода: ${sMethod} ${oUrl.pathname}`);
  }

  return createServer((oReq, oRes) => {
    fCors(oReq, oRes);
    if (oReq.method === 'OPTIONS') {
      oRes.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      oRes.setHeader('Access-Control-Allow-Headers', oReq.headers['access-control-request-headers'] || 'Content-Type, Authorization');
      oRes.setHeader('Access-Control-Max-Age', '600');
      if (oReq.headers['access-control-request-private-network'] === 'true') {
        oRes.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      oRes.writeHead(204);
      return oRes.end();
    }
    const oUrl = new URL(oReq.url, 'http://agent');
    // Отладочный журнал (debug.js): запрос к API и время ответа; страницу настроек — нет.
    if (bDebugOn() && oUrl.pathname.startsWith('/api/')) {
      const nAt = Date.now();
      oRes.once('finish', () => fLog(`[отладка] ${oReq.method} ${oUrl.pathname}${oUrl.searchParams.get('deviceID') ? `?deviceID=${oUrl.searchParams.get('deviceID')}` : ''} → ${oRes.statusCode}, ${Date.now() - nAt} мс`));
    }
    pRoute(oReq, oRes, oUrl).catch((oError) => {
      if (oError instanceof AgentError) return fSendError(oRes, oError.nHttp, oError.message);
      // kkt-core сообщает об ошибке задания объектом { code, description }, а не Error.
      const sText = oError?.message || oError?.description || String(oError);
      fLog(`Ошибка ${oReq.method} ${oUrl.pathname}: ${oError?.stack || sText}`, 'error');
      fSendError(oRes, 500, sText);
    });
  });
}
