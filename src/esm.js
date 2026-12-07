// ТС ПИоТ «Единый сервисный модуль» (ЕСМ) АО «ЕСП» — настройка из агента
// «под ключ»: агент сам открывает смену на своей ККТ, регистрирует экземпляр
// ТС ПИоТ и показывает его состояние. Окна «Теста драйвера» и программы ЕСМ
// пользователю не нужны.
//
// ЕСМ управляется REST API оркестратора (служба esm-orchestrator,
// http://127.0.0.1:51077) — так же работает и программа esm-gui. Методы
// описаны в инструкции ЕСП «Подключение нескольких ККТ к ТС ПИоТ»; формат
// ответов проверен на стенде 04.12.2026 (ЕСМ 1.6.4.3, Linux, АТОЛ 30Ф):
//   GET  /api/v1/dkktList             ККТ, которые ЕСМ видит через драйвер:
//                                     kktSerial, fnSerial, kktInn, kktRnm,
//                                     modelName, dkktPort, shiftState
//   GET  /api/v1/instances/info       экземпляры ТС ПИоТ (204 — нет ни одного)
//   POST /api/v1/tspiot               создать экземпляр {id, port, softPort, dkktPort}
//   PUT  /api/v1/tspiot               зарегистрировать {id, kktSerial, fnSerial,
//                                     kktInn} → {tspiotId}; нужна открытая смена
//   GET  /api/v1/instances/info/{id}  state, clientPort, licenses, regData
//   GET  /api/v1/status/{id}          esp, gismt, lm, lmController, … {code, error}
//   GET  /api/v1/instances/lm/{id}    состояние самого ЛМ ЧЗ через контроллер:
//                                     {code, lmStatus: {status, version, …}};
//                                     status — not_configured | initialization |
//                                     ready | sync_error (так же у ЛМ ЧЗ
//                                     GET :5995/api/v2/status). В /status/{id}
//                                     «lm» — лишь связь с ЛМ ЧЗ: код 0 и при
//                                     not_configured (стенд 05.12.2026)
//   POST /api/v1/notifications/{id}   {count, offset} → {notifications: [{id,
//                                     dateTime, notificationType (ERR…),
//                                     notificationModule (GISMT, DKKT…), header,
//                                     message}]}, новые первыми — так их читает
//                                     esm-gui; там причина, почему ЕСМ не
//                                     регистрируется в ГИС МТ (GET — лишь счётчик)
//   GET|PUT /api/v1/settings/lm/{id}  ЛМ ЧЗ: address, port (контроллер, 50063),
//                                     login, password (учётка самого ЛМ ЧЗ)
// Ошибки — {error: {code, text}}, иногда с HTTP 200.
//
// Драйвер ККТ «для ЕСМ» (АТОЛ — служба atol-grpc-service) ЕСМ находит сам;
// агенту для этого ничего настраивать не нужно (README, «ТС ПИоТ и ККТ»).

import { pHttpFetch } from './http-fetch.js';

export const S_ESM_URL = process.env.KKT_AGENT_ESM_URL || 'http://127.0.0.1:51077';
// Порты экземпляра по умолчанию — как у программы ЕСМ (первая ККТ); для
// следующих — по одному выше (инструкция ЕСП о нескольких ККТ).
const N_PORT = 50401;
const N_SOFT_PORT = 51401;

export class EsmError extends Error {}

async function pCall(sMethod, sPath, oBody) {
  let oRes;
  try {
    oRes = await pHttpFetch(S_ESM_URL + sPath, {
      method: sMethod,
      headers: oBody ? { 'Content-Type': 'application/json' } : {},
      body: oBody ? JSON.stringify(oBody) : undefined,
    });
  } catch (oError) {
    throw new EsmError(`ЕСМ не отвечает (${S_ESM_URL}): служба esm-orchestrator не установлена или не запущена`, { cause: oError });
  }
  const sText = await oRes.text();
  if (oRes.status === 204 || !sText) return { nStatus: oRes.status, oBody: null };
  let oJson;
  try {
    oJson = JSON.parse(sText);
  } catch {
    throw new EsmError(`ЕСМ ответил не JSON (HTTP ${oRes.status})`);
  }
  if (oJson?.error) {
    const oError = new EsmError(String(oJson.error.text || oJson.error.description || `ошибка ${oJson.error.code}`).replace(/^error \d+:\s*/, ''));
    oError.nCode = oJson.error.code;
    throw oError;
  }
  if (!oRes.ok) throw new EsmError(`ЕСМ ответил HTTP ${oRes.status}`);
  return { nStatus: oRes.status, oBody: oJson };
}

// Регистрация: ждать идентификатор ТС ПИоТ после PUT tspiot.
const N_REG_WAIT_MS = 15000;
const N_REG_POLL_MS = 2500;

const sDigits = (v) => String(v ?? '').replace(/^0+/, '');

/** ККТ, которые ЕСМ видит через драйвер. */
async function aDkktList() {
  return (await pCall('GET', '/api/v1/dkktList')).oBody?.kkt ?? [];
}

/** Экземпляры ТС ПИоТ ([] — нет ни одного). */
async function aInstances() {
  return (await pCall('GET', '/api/v1/instances/info')).oBody?.instances ?? [];
}

/**
 * Состояние ЛМ ЧЗ (instances/lm): { status, version, lastSync, error }.
 * lastSync — время последней синхронизации, ISO ('' — не было); у ЛМ ЧЗ —
 * секунды или миллисекунды Unix.
 */
export function oLmStateOf(oBody) {
  const oLm = oBody?.lmStatus;
  if (!oLm) return { status: '', version: '', lastSync: '', error: oBody?.error?.text || oBody?.error || 'ЛМ ЧЗ не отвечает' };
  const nSync = Number(oLm.lastSync) || 0;
  return {
    status: String(oLm.status || ''),
    version: String(oLm.version || ''),
    lastSync: nSync ? new Date(nSync > 1e12 ? nSync : nSync * 1000).toISOString() : '',
    error: '',
  };
}

export const S_LM_URL = process.env.KKT_AGENT_LM_URL || 'http://127.0.0.1:5995';

/** Состояние ЛМ ЧЗ у него самого (:5995/api/v2/status, без авторизации). */
export async function pLmDirectState(sEsmError) {
  let oBody;
  try {
    const oRes = await pHttpFetch(`${S_LM_URL}/api/v2/status`);
    if (!oRes.ok) throw new Error(`HTTP ${oRes.status}`);
    oBody = await oRes.json();
  } catch {
    return { status: '', version: '', lastSync: '', error: 'ЛМ ЧЗ не запущен: порт 5995 не отвечает' };
  }
  const oState = oLmStateOf({ lmStatus: oBody });
  return oState.status ? { ...oState, controllerError: sEsmError } : { ...oState, error: sEsmError };
}

/**
 * Почему ЕСМ не регистрируется в ГИС МТ — по последнему уведомлению об ошибке
 * установки контролируемого канала или регистрации: { text, message, at } или
 * null. Пока канала нет, ЕСП не выдаёт ЛМ ЧЗ идентификатор, и ЛМ ЧЗ остаётся
 * not_configured. sFn — номер ФН (МГМ — подсказка про поддержку ЕСП).
 */
export function oGismtProblemOf(aNotifications, sFn = '') {
  const oLast = (aNotifications || []).find((o) => o?.notificationType === 'ERR' && ['GISMT', 'DKKT'].includes(o.notificationModule));
  if (!oLast) return null;
  const sMessage = String(oLast.message || '');
  let sText;
  // ККТ не зарегистрирована для работы с маркированными товарами: ФН не
  // шифрует для ЕСМ (АТОЛ: ошибка 406, 05.12.2026).
  if (/Запрещена работа с маркированн/i.test(sMessage)) {
    sText = 'ККТ не в режиме работы с маркированными товарами — перерегистрируйте ККТ с этим признаком';
  } else if (/-928\b|ФН SID/.test(sMessage)) {
    // Сервер ЧЗ не принял ответ ФН: «UNWRAP failed, PKZ … 204» (-928, АТОЛ с
    // ФН-МГМ 9999999999999999) или «bad kkt hdr msg» (-925, Ритейл с МГМ
    // «fn 2.05/999»), 05.12.2026; ЕСМ пишет то -928, то «Не удалось получить ФН SID».
    sText = `сервер «Честного знака» не принял подтверждение от ФН${/-928\b/.test(sMessage) ? ' (код -928)' : ''}`;
    if (/^9+$/.test(sFn)) sText += '. ФН — МГМ: уточните в поддержке АО «ЕСП», принимает ли его «Честный знак»';
  } else if (/Нет связи/i.test(sMessage)) {
    sText = 'ЕСМ не может связаться с ККТ';
  } else {
    sText = [oLast.header, sMessage].filter(Boolean).join(': ');
  }
  return { text: sText, message: sMessage, at: String(oLast.dateTime || '') };
}

/**
 * Почему ТС ПИоТ не зарегистрирован, хотя ЕСМ принял данные ККТ: лицензии
 * нет, а сервер АО «ЕСП» на проверку отвечает «license: null» — в уведомлениях
 * ЕСМ «Ошибка проверки лицензии» (модуль ESP). Боевая АТОЛ 30Ф, 07.12.2026:
 * ЕСМ «зарегистрирован», а tspiotId нет. null — причины не видно.
 */
export function oRegProblemOf(aNotifications, oLicense = null) {
  if (oLicense?.isActive) return null;
  const oLast = (aNotifications || []).find((o) => o?.notificationModule === 'ESP' && /лиценз/i.test(String(o.message || '')));
  if (!oLast) return null;
  return {
    text: 'АО «ЕСП» не выдал лицензию ЕСМ на эту ККТ — назначьте её в кабинете ЕСП (lk.ao-esp.ru), ЕСМ сам повторит проверку',
    message: String(oLast.message || ''), at: String(oLast.dateTime || ''),
  };
}

/** Состояние одной проверки ЕСМ ({code, error}) — для страницы. */
const oCheck = (o) => (o ? { ok: o.code === 0, text: o.error || o.status || '' } : null);

/**
 * Состояние ЕСМ для ККТ с заводским номером sSerial (пусто — первая, что
 * видит ЕСМ): {available, version, kkt, instance, status, lm, piotUrl}.
 * ЕСМ не отвечает — {available: false, error}.
 */
export async function pEsmState(sSerial = '') {
  let sVersion;
  let aKkt;
  try {
    sVersion = (await pCall('GET', '/api/v1/info')).oBody?.version ?? '';
    aKkt = await aDkktList();
  } catch (oError) {
    return { available: false, error: oError.message };
  }
  const oKkt = (sSerial ? aKkt.find((o) => sDigits(o.kktSerial) === sDigits(sSerial)) : aKkt[0]) ?? null;
  const oState = {
    available: true,
    version: sVersion,
    kkts: aKkt.map((o) => o.kktSerial),
    kkt: oKkt && {
      serial: oKkt.kktSerial, fn: oKkt.fnSerial, inn: oKkt.kktInn, rnm: oKkt.kktRnm,
      model: oKkt.modelName, driver: [oKkt.manufacturer, oKkt.dkktVersion].filter(Boolean).join(' '),
      dkktPort: Number(oKkt.dkktPort) || 0, shiftOpened: /открыт/i.test(oKkt.shiftState || ''), shiftState: oKkt.shiftState || '',
    },
    instance: null,
  };
  if (!oKkt) return oState;
  const oInst = (await aInstances()).find((o) => sDigits(o.id) === sDigits(oKkt.kktSerial));
  if (!oInst) return oState;
  const sId = encodeURIComponent(oInst.id);
  const [oInfo, oStatus, oLm, oLmState, oNotes] = await Promise.all([
    pCall('GET', `/api/v1/instances/info/${sId}`).then((o) => o.oBody, (oError) => ({ error: oError.message })),
    pCall('GET', `/api/v1/status/${sId}`).then((o) => o.oBody, (oError) => ({ error: oError.message })),
    pCall('GET', `/api/v1/settings/lm/${sId}`).then((o) => o.oBody, () => null),
    pCall('GET', `/api/v1/instances/lm/${sId}`).then((o) => o.oBody, (oError) => ({ error: oError.message })),
    pCall('POST', `/api/v1/notifications/${sId}`, { count: 10, offset: 0 }).then((o) => o.oBody, () => null),
  ]);
  const oLicense = (oInfo?.licenses ?? []).find((o) => o.isActive) ?? oInfo?.licenses?.[0] ?? null;
  oState.instance = {
    id: oInst.id,
    softPort: oInst.softPort,
    serviceState: oInst.serviceState,
    state: oInfo?.state || oInfo?.error || '',
    registered: Boolean(oInfo?.regData?.tspiotId),
    tspiotId: oInfo?.regData?.tspiotId || '',
    license: oLicense && { active: Boolean(oLicense.isActive), till: oLicense.activeTill || '' },
  };
  oState.regProblem = oState.instance.registered ? null : oRegProblemOf(oNotes?.notifications, oLicense);
  oState.status = oStatus?.error ? { error: oStatus.error } : {
    esm: oStatus?.controlModule ? { ok: oStatus.controlModule.code === 0, text: oStatus.controlModule.status || oStatus.controlModule.error || '' } : null,
    esp: oCheck(oStatus?.esp),
    gismt: oCheck(oStatus?.gismt),
    lm: oCheck(oStatus?.lm),
    lmController: oCheck(oStatus?.lmController),
  };
  // Пароль ЛМ ЧЗ ЕСМ отдаёт открытым — наружу только логин.
  // Причина — только пока ЕСМ и правда не зарегистрирован в ГИС МТ: старые
  // уведомления остаются в списке и после.
  const bGismtPending = oStatus && !oStatus.error && (oStatus.gismt?.code > 0 || oStatus.controlModule?.code > 0);
  oState.gismtProblem = bGismtPending ? oGismtProblemOf(oNotes?.notifications, sDigits(oKkt.fnSerial)) : null;
  oState.lm = oLm && { address: oLm.address, port: oLm.port, login: oLm.login };
  oState.lmState = oLmStateOf(oLmState);
  // ЕСМ не знает состояния ЛМ ЧЗ (контроллер не поднялся: «ЛМ контроллер не
  // найден») — спросить сам ЛМ ЧЗ, если ЕСМ на этом ПК: так видно, что ЛМ ЧЗ
  // не запущен (Windows, 05.12.2026: службы остались остановлены).
  if (oState.lmState.error && /\/\/(127\.0\.0\.1|localhost)[:/]/.test(S_ESM_URL)) {
    oState.lmState = await pLmDirectState(oState.lmState.error);
  }
  oState.piotUrl = `https://localhost:${oInst.softPort || N_SOFT_PORT}`;
  return oState;
}

/**
 * Зарегистрировать ТС ПИоТ для ККТ: создать экземпляр (если его нет) и
 * отправить регистрационные данные ККТ — заводской номер, номер ФН, ИНН. Смена
 * на ККТ должна быть открыта: ЕСМ читает её данные через драйвер.
 */
export async function pEsmRegister(sSerial = '', { sShift = '', nWaitMs = N_REG_WAIT_MS } = {}) {
  // sShift — состояние смены, прочитанное агентом у самой ККТ (closed |
  // opened | expired): точнее текста ЕСМ, который истёкшую смену может и не
  // отличать. Проверяется до обращения к ЕСМ. Нет его — по тексту ЕСМ.
  if (sShift === 'expired') throw new EsmError('Смена открыта больше 24 часов: переоткройте её (закройте и откройте заново), затем регистрируйте ТС ПИоТ');
  if (sShift && sShift !== 'opened') throw new EsmError('Смена на ККТ закрыта: откройте смену, затем регистрируйте ТС ПИоТ');
  const oState = await pEsmState(sSerial);
  if (!oState.available) throw new EsmError(oState.error);
  const oKkt = oState.kkt;
  if (!oKkt) {
    throw new EsmError(oState.kkts.length
      ? `ЕСМ не видит эту ККТ (видит: ${oState.kkts.join(', ')})`
      : 'ЕСМ не видит ни одной ККТ: проверьте, что установлен драйвер ККТ из дистрибутива ЕСМ и его служба запущена');
  }
  if (!sShift && !oKkt.shiftOpened) throw new EsmError('Смена на ККТ закрыта: откройте смену, затем регистрируйте ТС ПИоТ');
  if (!oState.instance) {
    const aAll = await aInstances();
    const nShift = aAll.length ? Math.max(...aAll.map((o) => Number(o.softPort) - N_SOFT_PORT), ...aAll.map((o) => Number(o.port) - N_PORT)) + 1 : 0;
    await pCall('POST', '/api/v1/tspiot', {
      id: oKkt.serial, port: N_PORT + nShift, softPort: N_SOFT_PORT + nShift, dkktPort: oKkt.dkktPort || 4042,
    });
  }
  const { oBody } = await pCall('PUT', '/api/v1/tspiot', {
    id: oState.instance?.id ?? oKkt.serial, kktSerial: oKkt.serial, fnSerial: oKkt.fn, kktInn: oKkt.inn,
  });
  // ЕСМ отвечает без ошибки и тогда, когда регистрации не будет (нет
  // лицензии): пройдена — только когда у экземпляра есть идентификатор.
  // Подождать: лицензию ЕСМ проверяет сам, раз в ~10 с.
  let oAfter = await pEsmState(oKkt.serial);
  for (let nLeft = nWaitMs; !oAfter.instance?.registered && !oAfter.regProblem && nLeft > 0; nLeft -= N_REG_POLL_MS) {
    await new Promise((f) => setTimeout(f, Math.min(N_REG_POLL_MS, nLeft)));
    oAfter = await pEsmState(oKkt.serial);
  }
  if (!oAfter.instance?.registered) {
    const sState = oAfter.instance?.state && !/^не зарегистрирован$/i.test(oAfter.instance.state) ? ` (${oAfter.instance.state})` : '';
    throw new EsmError(oAfter.regProblem?.text
      || `ЕСМ принял данные ККТ, но ТС ПИоТ не зарегистрировал${sState}: смотрите уведомления ЕСМ`);
  }
  return { tspiotId: oBody?.tspiotId || oAfter.instance.tspiotId, state: oAfter };
}

/** Учётка ЛМ ЧЗ для экземпляра ТС ПИоТ этой ККТ (адрес контроллера — как был). */
export async function pEsmSetLm(sSerial, { login, password } = {}) {
  if (!login || !password) throw new EsmError('Укажите логин и пароль ЛМ ЧЗ — те, что задавали при его установке');
  const oState = await pEsmState(sSerial);
  if (!oState.available) throw new EsmError(oState.error);
  if (!oState.instance) throw new EsmError('Сначала зарегистрируйте ТС ПИоТ');
  const sId = encodeURIComponent(oState.instance.id);
  const oNow = (await pCall('GET', `/api/v1/settings/lm/${sId}`)).oBody ?? {};
  await pCall('PUT', `/api/v1/settings/lm/${sId}`, {
    address: oNow.address || '127.0.0.1', port: oNow.port || 50063, login: String(login), password: String(password),
  });
  return pEsmState(sSerial);
}
