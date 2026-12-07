// Мастер «ТС ПИоТ ЕСМ АО «ЕСП»» на вкладке «Маркировка»: какие шаги пройдены,
// какой текущий. Только расчёт — без DOM, чтобы проверять тестами
// (test/wizard.test.js); рисует settings.js.
//
// Шаги: архив → установка → ККТ (выбранного производителя, vendors.js) → смена → регистрация ТС ПИоТ → ЛМ ЧЗ →
// проверка кодов через ЕСМ. Состояние каждого — по тому, что есть на деле
// (ЕСМ отвечает, ККТ добавлена, смена открыта…), а не по нажатым кнопкам:
// после перезапуска сервера кассы мастер продолжает с нужного шага сам.

import { bPiotDevice, oKktVendor, sDeviceVendor, sVendorOfEsmDriver, sVendorOfPack } from './vendors.js';

export const A_WIZARD_STEPS = [
  ['pack', 'Архив ЕСМ'],
  ['install', 'Установка'],
  ['kkt', 'ККТ'],
  ['shift', 'Смена'],
  ['register', 'Регистрация ТС ПИоТ'],
  ['lm', 'Локальный модуль «Честного знака»'],
  ['piot', 'Проверка кодов через ЕСМ'],
];

export const bPinstBusy = (o) => Boolean(o?.installing || ['pending', 'running'].includes(o?.job?.state));

/** ККТ АТОЛ: модель — число (как у Web Requests); Штрих и Вики — строкой. */
export const bAtolDevice = (oDevice) => typeof oDevice?.connectionSettings?.model === 'number';

/**
 * Производитель для мастера, пока его не выбрали руками: ККТ, которую видит
 * ЕСМ (по её драйверу); выбранная ККТ; архив; Атол. Потом — пункт «Авто».
 */
export function sDefaultVendor({ oEsm = null, oDevice = null, oPack = null } = {}) {
  const aTry = [sVendorOfEsmDriver(oEsm?.kkt?.driver), sDeviceVendor(oDevice), sVendorOfPack(oPack?.vendor)];
  return aTry.find((s) => oKktVendor(s)?.piot) || 'atol';
}

const bComproxyName = (s) => /comproxy/i.test(s || '');

/**
 * Чужая программа держит порт ТС ПИоТ драйвера (:4042) — текст для шага «ККТ»,
 * иначе ''. Порт один на ПК: ЕСМ видит ККТ того, кто занял его первым —
 * модуль Посцентра в сервере кассы (Штрих-М), служба АТОЛ или КОМ-прокси (Вики).
 */
export function sPiotPortProblem(oEsm, sVendor) {
  const oPort = oEsm?.piotPort;
  if (!oPort) return '';
  const sName = oPort.name || '';
  const sWho = /atol/i.test(sName) ? 'службой АТОЛ для ЕСМ (atol-grpc-service)'
    : bComproxyName(sName) ? 'КОМ-прокси Кристалла (ККТ Вики)'
    : sName ? `программой ${sName}` : 'другой программой';
  if (sVendor === 'shtrih' && oPort.state === 'other') {
    return `порт 4042 занят ${sWho} — ЕСМ не увидит ККТ через драйвер Посцентра. Остановите её и отключите автозапуск, затем перезапустите сервер кассы`;
  }
  if (sVendor === 'viki' && oPort.state === 'self') {
    return 'порт 4042 занят драйвером Посцентра в сервере кассы (Штрих-М через драйвер) — ЕСМ не увидит Вики через КОМ-прокси. Порт держит модуль драйвера, пока Штрих-М подключён: отключите его на вкладке «ККТ» (или перенесите на другой компьютер), затем перезапустите КОМ-прокси';
  }
  // На Windows КОМ-прокси — ComProxySrv.exe; на Linux имя другой службы не узнать — только АТОЛ и наш КОМ-прокси.
  if (sVendor === 'viki' && oPort.state === 'other' && sName && !bComproxyName(sName)) {
    return `порт 4042 занят ${sWho} — ЕСМ не увидит Вики через КОМ-прокси. Остановите её и отключите автозапуск, затем перезапустите КОМ-прокси`;
  }
  return '';
}

/**
 * Сколько ждать, пока ЕСМ увидит только что подключённую ККТ, прежде чем
 * показать ошибку: его связь с портом драйвера (4042) повторяется с паузой —
 * на Windows до минуты (06.12.2026, все три производителя).
 */
export const N_ESM_SEE_WAIT_MS = 90e3;

/** Прошивка Вики, с которой работает DkktAgent (инструкция ЕСП v1.8, «Минимальные требования»). */
export const S_VIKI_MIN_FIRMWARE = '665.4.45';

/** Смена: у самой ККТ (shift), иначе — по тексту ЕСМ. */
export function sEsmShiftState(oEsm) {
  if (oEsm?.shift?.state) return oEsm.shift.state;
  return oEsm?.kkt?.shiftOpened ? 'opened' : 'closed';
}

const sLocalTime = (sIso) => new Date(sIso).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

/** Состояние ЛМ ЧЗ словами (agentEsm → lmState). */
export function sLmStatusText(oLmState) {
  if (!oLmState) return '—';
  if (oLmState.error) return oLmState.error;
  const sSync = oLmState.lastSync ? `, синхронизирован ${sLocalTime(oLmState.lastSync)}` : '';
  const O_TEXT = {
    ready: `готов${sSync}`,
    initialization: 'инициализация: загружает базы кодов',
    not_configured: 'не настроен: ждёт настроек от ЕСМ',
    sync_error: `ошибка синхронизации с «Честным знаком»${sSync}`,
  };
  return `${O_TEXT[oLmState.status] || oLmState.status || 'состояние неизвестно'}${oLmState.version ? ` (версия ${oLmState.version})` : ''}`;
}

/**
 * Шаги мастера: [{ id, title, state, summary }], state — done | current |
 * busy | failed | todo. Текущий — первый не пройденный; пройденные после
 * него остаются пройденными (смена истекла, а ТС ПИоТ зарегистрирован).
 *
 * oPinst — agentPiotInstall; oEsm — agentEsm (null — ещё не загружен);
 * aDevices — список ККТ; sDeviceId — ККТ, выбранная для ЕСМ; oFind — поиск
 * ККТ { busy, done, found: [] }; sVendor — производитель ККТ (vendors.js);
 * bDriver — драйвер этой ККТ загружен в сервер кассы (Посцентр: его ставит
 * тот же шаг «Установка» — без него ЕСМ не увидит Штрих-М); bEsmSeeWait —
 * ККТ подключена недавно (N_ESM_SEE_WAIT_MS), ЕСМ её ещё ищет: не ошибка.
 */
export function aWizardSteps({ oPinst = null, oEsm = null, aDevices = [], sDeviceId = '', oFind = {}, sVendor = 'atol', bDriver = true, bEsmSeeWait = false } = {}) {
  const oVendor = oKktVendor(sVendor) || oKktVendor('atol');
  const oProxy = oEsm?.comproxy || null;
  const bMine = (oD) => bPiotDevice(oVendor.id, oD, oProxy?.kktPort);
  const bBusy = bPinstBusy(oPinst);
  const bEsmUp = Boolean(oEsm?.available);
  const oPack = oPinst?.pack && !oPinst.pack.error ? oPinst.pack : null;
  const oJob = oPinst?.job;
  const oDevice = aDevices.find((o) => o.id === sDeviceId) || null;
  const oInst = oEsm?.instance || null;
  const o = {};

  // 1. Архив: нужен, только пока ЕСМ (или драйвер ККТ) не стоит.
  const bReady = bEsmUp && bDriver;
  const bOtherPack = Boolean(oPack?.vendor) && sVendorOfPack(oPack.vendor) !== oVendor.id;
  if (bReady) o.pack = ['done', oPack && !bOtherPack ? oPack.name : 'не нужен — ЕСМ уже установлен'];
  else if (bOtherPack) {
    o.pack = ['failed', `архив для ${oPack.vendorName}, а выбрана ${oVendor.kkt} — скачайте в кабинете ЕСП архив для своего производителя`];
  } else if (oPack) o.pack = ['done', oPack.name];
  else o.pack = [oPinst?.pack?.error || oPinst?.error ? 'failed' : 'todo', ''];

  // 2. Установка: пройдена, когда ЕСМ отвечает. Обновление из архива
  // поновее — по желанию, шаг его не требует.
  const bLeft = Boolean(oPack) && (oPinst.plan || []).some((oStep) => oStep.action === 'install');
  // В архиве новее того, что стоит, — шаг называется «Обновление», в строке — что обновится.
  const aUpdates = oPack ? (oPinst.plan || []).filter((oStep) => oStep.action === 'install' && oStep.update) : [];
  const bUpdate = bEsmUp && aUpdates.length > 0;
  if (bBusy) o.install = ['busy', 'идёт установка'];
  else if (bEsmUp && !bDriver && oJob?.state === 'failed') o.install = ['failed', oJob.error || 'установка не завершена'];
  else if (bEsmUp && !bDriver) o.install = ['todo', `ЕСМ ${oEsm.version || ''} стоит, нет ${oVendor.id === 'viki' ? oVendor.driverTitle : `драйвера ${oVendor.driverTitle.replace(/^Драйвер ККТ /, '')}`}`];
  else if (bUpdate) o.install = ['done', `ЕСМ ${oEsm.version || ''} — в архиве новее: ${aUpdates.map((oStep) => `${oStep.title} ${oStep.version}`).join(', ')}`];
  else if (bEsmUp) o.install = ['done', `ЕСМ ${oEsm.version || ''}`.trim() + (bLeft ? ' — в архиве есть что доустановить' : '')];
  else if (oJob?.state === 'failed') o.install = ['failed', oJob.error || 'установка не завершена'];
  else o.install = ['todo', ''];

  // 3. ККТ производителя: добавлена на сервер кассы (Штрих-М — через
  // драйвер Посцентра), и ЕСМ её видит.
  // Вики — через КОМ-прокси: его служба должна работать.
  const sPort = sPiotPortProblem(oEsm, oVendor.id);
  const bProxyDown = oVendor.id === 'viki' && oProxy && !oProxy.active;
  if (oDevice && bMine(oDevice) && oEsm?.kkt) o.kkt = ['done', `${oDevice.name}, ЗН ${oEsm.kkt.serial}`];
  else if (oFind.busy) o.kkt = ['busy', `ищу ${oVendor.kkt}`];
  else if (bProxyDown && bEsmUp) o.kkt = ['failed', 'служба КОМ-прокси не запущена'];
  else if (sPort && bEsmUp) o.kkt = ['failed', sPort];
  else if (oDevice && bMine(oDevice) && bEsmUp && oDevice.isActive && bEsmSeeWait) o.kkt = ['busy', 'жду, пока ЕСМ увидит ККТ'];
  else if (oDevice && bMine(oDevice) && bEsmUp) {
    o.kkt = ['failed', !oDevice.isActive ? 'ККТ не подключена к серверу кассы'
      : oVendor.id === 'viki' ? `ЕСМ не видит эту ККТ — ЕСМ работает с Вики на прошивке ${S_VIKI_MIN_FIRMWARE} и новее` : 'ЕСМ не видит эту ККТ'];
  } else o.kkt = ['todo', ''];

  // 4. Смена: открыта; закрыта, но ТС ПИоТ уже зарегистрирован, — откроет кассир.
  const sShift = oEsm?.kkt ? sEsmShiftState(oEsm) : '';
  const sNo = oEsm?.shift?.number ? ` № ${oEsm.shift.number}` : '';
  if (sShift === 'opened') o.shift = ['done', `открыта${sNo}`];
  else if (sShift === 'closed' && oInst?.registered) o.shift = ['done', 'закрыта — откроет кассир'];
  else if (sShift === 'expired') o.shift = ['failed', `открыта больше 24 часов${sNo}`];
  else o.shift = ['todo', ''];

  // 5. Регистрация.
  // ЕСМ данные принял, а регистрации нет — причина (нет лицензии ЕСП).
  if (oInst?.registered) o.register = ['done', oInst.tspiotId ? `идентификатор ${oInst.tspiotId}` : 'зарегистрирован'];
  else if (oInst && oEsm.regProblem) o.register = ['failed', oEsm.regProblem.text];
  else o.register = ['todo', ''];

  // 6. ЛМ ЧЗ: учётная запись сохранена в ЕСМ, и сам ЛМ ЧЗ готов (ready).
  // «lm» в статусе ЕСМ — только связь: код 0 и у ещё не настроенного ЛМ ЧЗ.
  const oLmState = oEsm?.lmState;
  if (!oInst || !oEsm.lm?.login || !oLmState) o.lm = ['todo', ''];
  else if (oLmState.status === 'ready') o.lm = ['done', `готов${oLmState.lastSync ? `, синхронизирован ${sLocalTime(oLmState.lastSync)}` : ''}`];
  // ЛМ ЧЗ настраивает ЕСМ после регистрации в ГИС МТ — она не идёт: причина.
  else if (oEsm.gismtProblem && oLmState.status === 'not_configured') {
    o.lm = ['failed', `ЕСМ не зарегистрирован в ГИС МТ: ${oEsm.gismtProblem.text}`];
  }
  else if (oLmState.status === 'initialization') o.lm = ['busy', 'загружает базы кодов — это может занять время'];
  else if (oLmState.status === 'not_configured') o.lm = ['busy', 'не настроен — ждёт настроек от ЕСМ'];
  else o.lm = ['failed', sLmStatusText(oLmState)];

  // 7. Касса проверяет коды через этот ЕСМ.
  o.piot = oInst && oEsm.piotUrl && oEsm.piotUrl === oEsm.piotTarget ? ['done', oEsm.piotUrl] : ['todo', ''];

  let bCurrent = false;
  const O_TITLE = { kkt: oVendor.kkt, ...(bUpdate && !bBusy ? { install: 'Обновление' } : {}) };
  return A_WIZARD_STEPS.map(([sId, sTitle0]) => {
    const sTitle = O_TITLE[sId] || sTitle0;
    let [sState, sSummary] = o[sId];
    if (sState !== 'done' && !bCurrent) {
      bCurrent = true;
      if (sState === 'todo') sState = 'current';
    }
    return { id: sId, title: sTitle, state: sState, summary: sSummary };
  });
}
