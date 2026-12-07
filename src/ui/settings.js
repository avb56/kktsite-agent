// Страница настроек агента. Работает только через API /api/v2 — те же
// запросы, что у страницы самого «АТОЛ. Web Requests» (devices, setDefaultDevice,
// activate/deactivateDevice, utils/mapping, settings), поэтому всё, что
// делается здесь, можно сделать и curl-ом.

import { aWizardSteps, bPinstBusy, N_ESM_SEE_WAIT_MS, S_VIKI_MIN_FIRMWARE, sDefaultVendor, sEsmShiftState, sLmStatusText, sPiotPortProblem } from './wizard.js';
import { A_KKT_VENDORS, bPiotDevice, oKktVendor, sDeviceVendor, sVendorOfPack } from './vendors.js';

// Порт КОМ-прокси для агента — один на ПК, не от выбранной ККТ: запоминаем из
// любого ответа agentEsm. Иначе выбор ККТ для ЕСМ (по этому порту) и ответ ЕСМ
// (по выбранной ККТ) гоняли друг друга по кругу, и мастер не рисовался.
let sComproxyKktPort = '';

/** ККТ годится для ЕСМ производителя (vendors.js); Вики — на порту КОМ-прокси. */
const bPiotKkt = (sVendor, oDevice) => bPiotDevice(sVendor, oDevice, sComproxyKktPort);

const S_API = '/api/v2/';
const N_REFRESH_MS = 3000;

const $ = (sId) => document.getElementById(sId);

let oMapping = null;
let aDevices = [];
const mChecks = new Map(); // id → результат «Проверить связь»: переживает перерисовку списка
const sBusy = new Set(); // id ККТ, по которым идёт запрос: кнопки неактивны
// id ККТ, которые сейчас подключаются (после добавления, «Подключить»): вместо
// «Не подключена» — «Подключаю…» и полоса. Поиск ККТ и драйвер — до десятков секунд.
const sConnecting = new Set();
const sChecking = new Set(); // идёт «Проверить связь» — та же полоса

const mModes = new Map(); // id Штриха-М → режим USB ({ usb, ppp, socks }) или { sError }
let aPorts = []; // COM-порты ПК с распознанными ККТ (agentPorts)
// ККТ через kkt-core: Штрих-М и Вики; остальные (модели — числа) — Атол через ДТО.
const bCore = (vModel) => vModel === 'shtrih' || vModel === 'viki';
const bShtrih = (vModel) => vModel === 'shtrih';
// Короткие имена производителей (Штрих-М, Вики) — из общей таблицы vendors.js.
const O_VENDOR_NAMES = Object.fromEntries(A_KKT_VENDORS.filter((o) => o.id !== 'atol').map((o) => [o.id, o.kkt.replace(/^ККТ /, '')]));
const sModelName = (vModel) => O_VENDOR_NAMES[vModel] ?? (String(vModel) === '500' ? 'Атол' : sDescribe('model', vModel));
// Каналы Штриха-М (режим USB Посцентра) — подписи на странице.
const O_SHTRIH_CHANNELS = {
  vcom: { title: 'USB-COM (VCOM)', hint: 'Только команды; своей сети у ККТ нет — документы не уходят в ОФД, коды не проверяются онлайн.' },
  ppp: { title: 'USB PPP', hint: 'COM-порт с сетью внутри: ККТ сама ходит в ОФД и ОИСМ через этот компьютер.' },
  rndis: { title: 'Сеть USB (RNDIS)', hint: 'ККТ — сетевая карта USB (192.168.137.111): ходит в ОФД и ОИСМ через этот компьютер.' },
  driver: {
    title: 'Через драйвер Посцентра (ТС ПИоТ)',
    hint: 'Для кассы с ТС ПИоТ: ЕСМ узнаёт о сменах, проверках кодов и чеках от драйвера Посцентра. Драйвер ставится отдельно (где он — вкладка «Общие»).'
      + ' ККТ — в сети USB через сеть этого компьютера или на COM-порту (VCOM).',
  },
};
// Каналы, между которыми агент переводит ККТ (режим USB); driver — не режим ККТ.
const A_SWITCH_CHANNELS = ['vcom', 'ppp', 'rndis'];
// Адрес ККТ для драйвера: сеть USB — TCP к ККТ, COM-порт — serial.
const S_DRIVER_URI_NET = 'tcp://192.168.137.111:7778?timeout=15000&protocol=v1';
const sDriverUriCom = (sCom) => `serial://${sCom}?baudrate=115200&timeout=15000&protocol=v1`;
let oServerInfo = {}; // serverInfo: состояние драйверов

// ——— индикатор занятости ———
// Замечание теста 25.11.2026: на всех асинхронных действиях — индикатор: на
// нажатой кнопке — кружок (fButtonBusy). Полосу вверху страницы убрали
// 27.11.2026 (решение пользователя): кружков на кнопках достаточно.
/** Кнопка занята: недоступна и с кружком. */
function fButtonBusy(oButton, bOn) {
  if (!oButton) return;
  oButton.disabled = bOn;
  oButton.classList.toggle('busy', bOn);
}

async function pApi(sMethod, sPath, vBody) {
  if (sMethod === 'GET') return pApiNow(sMethod, sPath, vBody);
  // Кнопка, которой запустили действие (формы «Сохранить» и прочие), — с
  // кружком на время запроса; уже занятую не трогаем — ею управляет сам обработчик.
  const oEl = document.activeElement;
  const oButton = oEl?.tagName === 'BUTTON' && !oEl.classList.contains('busy') ? oEl : null;
  fButtonBusy(oButton, true);
  try {
    return await pApiNow(sMethod, sPath, vBody);
  } finally {
    fButtonBusy(oButton, false);
  }
}

async function pApiNow(sMethod, sPath, vBody) {
  let oRes;
  try {
    oRes = await fetch(S_API + sPath, {
      method: sMethod,
      headers: vBody === undefined ? {} : { 'Content-Type': 'application/json' },
      body: vBody === undefined ? undefined : JSON.stringify(vBody),
    });
  } catch {
    throw new Error('Сервер кассы не отвечает');
  }
  const sText = await oRes.text();
  let vData = null;
  try { vData = sText ? JSON.parse(sText) : null; } catch { /* не JSON — ниже по коду ответа */ }
  if (!oRes.ok) throw new Error(vData?.error?.description || `Ошибка ${oRes.status}`);
  return vData;
}

// Уведомления — как в приложении кассы (oNotify из apps/app/src/App.jsx: Toolpad
// useNotifications): по одному, остальные ждут в очереди (счётчик в углу), 5 с, крестик;
// пока мышь над уведомлением — не исчезает.
const N_NOTIFY_MS = 5e3;
const O_NOTIFY_ICONS = {
  success: 'M20,12A8,8 0 0,1 12,20A8,8 0 0,1 4,12A8,8 0 0,1 12,4C12.76,4 13.5,4.11 14.2, 4.31L15.77,2.74C14.61,2.26 13.34,2 12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0, 0 22,12M7.91,10.08L6.5,11.5L11,16L21,6L19.59,4.58L11,13.17L7.91,10.08Z',
  warning: 'M12 5.99L19.53 19H4.47L12 5.99M12 2L1 21h22L12 2zm1 14h-2v2h2v-2zm0-6h-2v4h2v-4z',
  error: 'M11 15h2v2h-2zm0-8h2v6h-2zm.99-5C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z',
  info: 'M11,9H13V7H11M12,20C7.59,20 4,16.41 4,12C4,7.59 7.59,4 12,4C16.41,4 20,7.59 20, 12C20,16.41 16.41,20 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10, 10 0 0,0 12,2M11,17H13V11H11V17Z',
};
const S_WARN_ICON = 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z';
const S_CLOSE_ICON = 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z';
const aNotifyQueue = [];
let nNotifyTimer = 0;
let nNotifyLeft = 0;
let nNotifyStarted = 0;

const sSvg = (sPath) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${sPath}"/></svg>`;

function fNotifyShow(sText, sSeverity) {
  aNotifyQueue.push({ sText, sSeverity });
  if (aNotifyQueue.length === 1) fNotifyRender();
  else fNotifyBadge();
}

function fNotifyBadge() {
  const oBadge = $('notify').querySelector('.notify-badge');
  if (oBadge) {
    oBadge.textContent = String(aNotifyQueue.length);
    oBadge.hidden = aNotifyQueue.length < 2;
  }
}

function fNotifyRender() {
  const oBox = $('notify');
  const { sText, sSeverity } = aNotifyQueue[0];
  oBox.innerHTML = `<div class="notify-alert ${sSeverity}">
    <div class="notify-icon">${sSvg(O_NOTIFY_ICONS[sSeverity])}</div>
    <div class="notify-text"></div>
    <div class="notify-action"><button type="button" class="notify-close" title="Закрыть" aria-label="Закрыть">${sSvg(S_CLOSE_ICON)}</button></div>
  </div><span class="notify-badge" hidden></span>`;
  oBox.querySelector('.notify-text').textContent = sText;
  oBox.querySelector('.notify-close').addEventListener('click', fNotifyClose);
  fNotifyBadge();
  oBox.classList.remove('leaving');
  oBox.classList.add('away');
  oBox.hidden = false;
  oBox.getBoundingClientRect(); // чтобы выезд начался из-за края
  oBox.classList.remove('away');
  nNotifyLeft = N_NOTIFY_MS;
  fNotifyResume();
}

function fNotifyResume() {
  clearTimeout(nNotifyTimer);
  nNotifyStarted = Date.now();
  nNotifyTimer = setTimeout(fNotifyClose, nNotifyLeft);
}

function fNotifyPause() {
  clearTimeout(nNotifyTimer);
  nNotifyLeft = Math.max(nNotifyLeft - (Date.now() - nNotifyStarted), 1000);
}

function fNotifyClose() {
  const oBox = $('notify');
  if (!aNotifyQueue.length || oBox.classList.contains('leaving')) return;
  clearTimeout(nNotifyTimer);
  oBox.classList.add('leaving', 'away');
  setTimeout(() => {
    aNotifyQueue.shift();
    if (aNotifyQueue.length) fNotifyRender();
    else oBox.hidden = true;
  }, 195);
}

const oNotify = {
  info(sText) { fNotifyShow(sText, 'info'); },
  success(sText) { fNotifyShow(sText, 'success'); },
  warning(sText) { fNotifyShow(sText, 'warning'); },
  error(sText) { fNotifyShow(sText, 'error'); },
};

const sDescribe = (sField, vKey) =>
  oMapping?.[sField]?.find((o) => o.key === String(vKey))?.description ?? String(vKey ?? '');

function sConnectionSummary(oConn) {
  const aParts = [sModelName(oConn.model)];
  switch (oConn.port) {
    case 'usb': aParts.push(oConn.usbDevice && oConn.usbDevice !== 'auto' ? `USB ${oConn.usbDevice}` : 'USB, автоматически'); break;
    case 'com': aParts.push(bCore(oConn.model) ? (oConn.com || 'COM ?') : `${oConn.com || 'COM ?'}, ${oConn.baudRate} бод`); break;
    case 'rndis': aParts.push(O_SHTRIH_CHANNELS.rndis.title); break;
    case 'driver': aParts.push(`драйвер Посцентра, ${String(oConn.driverUri || '?').replace(/\?.*$/, '')}`); break;
    case 'tcp':
    case 'tcpip': aParts.push(`TCP/IP ${oConn.ipAddress || '?'}:${oConn.ipPort || 5555}`); break;
    case 'bluetooth': aParts.push(`Bluetooth ${oConn.mac || '?'}`); break;
    default: aParts.push(oConn.port);
  }
  if (!bCore(oConn.model)) aParts.push(`ОФД: ${oConn.ofdChannel === 'none' ? 'нет' : 'через кассу'}`);
  return aParts.join(' · ');
}

// ——— шапка и драйвер ———

async function pLoadServerInfo() {
  const oInfo = await pApi('GET', 'serverInfo');
  oServerInfo = oInfo;
  const aLine = [`kktsite-agent ${oInfo.serverVersion}`];
  aLine.push(oInfo.driverVersion ? `драйвер ДТО ${oInfo.driverVersion}` : 'драйвер ДТО не загружен');
  if (oInfo.shtrihDriverPath) aLine.push('драйвер Посцентра');
  fShowShtrihDriverState();
  aLine.push(oInfo.os);
  // Замечание о драйвере (Linux: библиотека с правами 666) — значком у «драйвер
  // ДТО» с подсказкой, а не плашкой над вкладками: это не авария, а совет.
  const oLine = $('server-line');
  oLine.replaceChildren();
  aLine.forEach((sPart, n) => {
    if (n) oLine.append(' · ');
    oLine.append(sPart);
    if (n === 1 && oInfo.driverWarning) {
      const oTip = document.createElement('button');
      oTip.type = 'button';
      oTip.className = 'tip-icon warn';
      oTip.setAttribute('aria-label', 'Замечание о драйвере');
      oTip.setAttribute('aria-describedby', 'driver-tip');
      oTip.innerHTML = sSvg(S_WARN_ICON);
      // Подсказка — соседним элементом: от кнопки ::after считал бы ширину по значку.
      const oText = document.createElement('span');
      oText.className = 'tip-text';
      oText.id = 'driver-tip';
      oText.setAttribute('role', 'tooltip');
      oText.textContent = oInfo.driverWarning;
      oLine.append(' ', oTip, oText);
    }
  });

  const oAlerts = $('driver-alerts');
  oAlerts.replaceChildren();
  const fAlert = (sClass, sText) => {
    const oDiv = document.createElement('div');
    oDiv.className = `alert ${sClass}`;
    oDiv.textContent = sText;
    oAlerts.append(oDiv);
    return oDiv;
  };
  if (oInfo.piotInstalling) {
    fAlert('warn', 'Идёт установка ТС ПИоТ: ККТ и драйверы не открыты, касса не печатает. По окончании сервер перезапустится сам — ход на вкладке «Маркировка».');
  } else if (oInfo.stopped) {
    const oDiv = fAlert('err', 'Служба агента остановлена: ККТ и драйверы не открыты, касса не печатает. ');
    const oButton = document.createElement('button');
    oButton.type = 'button';
    oButton.textContent = 'Запустить службу';
    oButton.addEventListener('click', () => pServiceAction('start', oButton));
    oDiv.append(oButton);
  } else if (oInfo.driverError && !oInfo.driverMissing) {
    // Драйвера Атола нет вовсе (касса со Штрихом) — не предупреждаем; есть, но
    // не грузится (другая разрядность, повреждён) — да.
    const oDiv = fAlert('err', `Драйвер ДТО 10 Атола не загружен — ККТ Атол не подключить. ${oInfo.driverError} `);
    // Поставили или обновили драйвер — он подхватится только перезапуском сервера.
    if (oInfo.canRestart) {
      const oButton = document.createElement('button');
      oButton.type = 'button';
      oButton.textContent = 'Драйвер поставлен — перезапустить сервер';
      oButton.addEventListener('click', () => pRestart(oButton));
      oDiv.append(oButton);
    }
  }
  if (oInfo.shtrihDriverArchError && !oInfo.stopped) fAlert('err', `Драйвер Посцентра не загружен. ${oInfo.shtrihDriverArchError}`);
  // Скрывается вложенный блок, а не раздел: hidden разделов — у вкладок.
  $('restart-panel').hidden = !oInfo.canRestart;
  $('restart-none').hidden = Boolean(oInfo.canRestart);
  $('service-state').textContent = oInfo.stopped ? 'Служба остановлена.' : 'Служба работает.';
  $('service-button').textContent = oInfo.stopped ? 'Запустить службу' : 'Остановить службу';
  $('restart-button').hidden = Boolean(oInfo.stopped);
}

// ——— перезапуск сервера ———

/**
 * Дождаться, пока сервер снова ответит (и, если задано, придёт в нужное
 * состояние: остановка ждёт очереди ККТ), и перечитать страницу.
 */
function fReloadWhenBack(fReady = () => true) {
  setTimeout(function fWait() {
    pApi('GET', 'serverInfo').then((oInfo) => (fReady(oInfo) ? location.reload() : setTimeout(fWait, 2000)),
      () => setTimeout(fWait, 2000));
  }, 4000);
}

async function pRestart(oButton) {
  if (!await pConfirm('Перезапустить сервер? Он дождётся, пока очереди ККТ опустеют; несколько секунд касса не сможет печатать.', 'Перезапустить')) return;
  fButtonBusy(oButton, true);
  try {
    await pApi('POST', 'agentRestart');
    oNotify.info('Сервер перезапускается — страница обновится сама');
    fServiceState('Сервер перезапускается…');
    fReloadWhenBack();
  } catch (oError) {
    fButtonBusy(oButton, false);
    oNotify.error(oError.message);
  }
}

/** Что сейчас со службой — строка над кнопками «Доступа»; остальные кнопки панели недоступны. */
function fServiceState(sText) {
  $('service-state').textContent = sText;
  for (const sId of ['restart-button', 'service-button']) $(sId).disabled = true;
}

/** Остановить или запустить службу (кнопка на «Доступе» и в предупреждении). */
async function pServiceAction(sAction, oButton) {
  if (sAction === 'stop' && !await pConfirm('Остановить службу агента? Она дождётся, пока очереди ККТ опустеют, '
    + 'и отпустит ККТ, порты и драйверы. Касса не сможет печатать, пока службу не запустят снова на этой странице '
    + '(или пока не перезагрузят ПК).', 'Остановить')) return;
  fButtonBusy(oButton, true);
  try {
    await pApi('POST', 'agentService', { action: sAction });
    oNotify.info(sAction === 'stop' ? 'Служба останавливается — страница обновится сама' : 'Служба запускается — страница обновится сама');
    fServiceState(sAction === 'stop' ? 'Служба останавливается: ждёт, пока очереди ККТ опустеют…' : 'Служба запускается…');
    fReloadWhenBack((oInfo) => Boolean(oInfo.stopped) === (sAction === 'stop'));
  } catch (oError) {
    fButtonBusy(oButton, false);
    oNotify.error(oError.message);
  }
}

// ——— учётные записи сервера ———

function fRenderUsers(aUsers) {
  $('users-state').textContent = aUsers.length
    ? 'Вход по логину и паролю включён.'
    : 'Учётных записей нет — вход выключен, сервер открыт всем в локальной сети.';
  $('users-list').replaceChildren(...aUsers.map((sName) => {
    const oLi = document.createElement('li');
    const oName = document.createElement('b');
    oName.textContent = sName;
    const oDel = document.createElement('button');
    oDel.type = 'button';
    oDel.className = 'danger-text';
    oDel.textContent = 'Удалить';
    oDel.addEventListener('click', () => pDeleteUser(sName, aUsers.length === 1));
    oLi.append(oName, ' ', oDel);
    return oLi;
  }));
}

async function pLoadUsers() {
  fRenderUsers((await pApi('GET', 'agentUsers')).users);
}

async function pSaveUser(oEvent) {
  oEvent.preventDefault();
  const oForm = $('users-form');
  if (!oForm.reportValidity()) return;
  const sName = oForm.elements.name.value.trim();
  const bFirst = !$('users-list').children.length;
  try {
    const { users: aUsers } = await pApi('POST', 'agentUsers', { name: sName, password: oForm.elements.password.value });
    oForm.reset();
    fRenderUsers(aUsers);
    if (bFirst) {
      // Вход только что включился: браузер спросит логин при следующем запросе.
      oNotify.success(`Учётная запись ${sName} создана, вход включён. В кассе адрес — http://${sName}:пароль@…`);
      setTimeout(() => location.reload(), 2500);
    } else {
      oNotify.success(`Учётная запись ${sName} сохранена`);
    }
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

async function pDeleteUser(sName, bLast) {
  const sText = bLast
    ? `Удалить ${sName}? Это последняя учётная запись — вход выключится, сервер будет открыт всем в локальной сети.`
    : `Удалить учётную запись ${sName}? Касса с этим логином перестанет печатать.`;
  if (!await pConfirm(sText)) return;
  try {
    fRenderUsers((await pApi('DELETE', `agentUsers?name=${encodeURIComponent(sName)}`)).users);
    oNotify.success(`Учётная запись ${sName} удалена`);
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

// ——— список ККТ ———

async function pRefreshDevices() {
  aDevices = await pApi('GET', 'devices');
  fEsmFillDevices();
  // Сколько заданий ждёт — только у подключённых: у остальных очередь стоит.
  await Promise.all(aDevices.filter((o) => o.isActive).map(async (oDevice) => {
    try {
      oDevice.oQueue = await pApi('GET', `getRequestsQueueStatus?deviceID=${encodeURIComponent(oDevice.id)}`);
    } catch { /* не критично — просто не покажем */ }
  }));
  for (const oDevice of aDevices) if (!oDevice.isActive) mModes.delete(oDevice.id);
  fRenderDevices();
  // Режим USB Штриха-М — один раз, потом после переключения: запрос идёт к ККТ
  // и без связи ждёт долго — список не ждёт его (без связи вкладка ККТ
  // оставалась пустой, Win7, 23.11.2026), режим дорисуем, когда придёт.
  for (const oDevice of aDevices) {
    if (!oDevice.isActive || !bShtrih(oDevice.connectionSettings.model) || mModes.has(oDevice.id)) continue;
    mModes.set(oDevice.id, { bPending: true });
    pApi('GET', `agentShtrihMode?deviceID=${encodeURIComponent(oDevice.id)}`).then(
      (oMode) => mModes.set(oDevice.id, oMode),
      (oError) => mModes.set(oDevice.id, { sError: oError.message }),
    ).then(() => fRenderDevices());
  }
}

const O_BLOCK_REASONS = {
  connectionError: 'пропала связь с ККТ во время фискального документа — пока неизвестно, пробит ли он',
  fnError: 'сбой ФН во время фискального документа — пока неизвестно, пробит ли он',
  paperError: 'нет бумаги или открыта крышка — документ допечатается, когда бумагу вставят',
};

function fRenderDevices() {
  const oList = $('devices');
  const oTemplate = $('device-item');
  $('devices-empty').hidden = aDevices.length > 0;
  oList.replaceChildren(...aDevices.map((oDevice) => {
    const oItem = oTemplate.content.firstElementChild.cloneNode(true);
    const q = (s) => oItem.querySelector(s);
    const bBusy = sBusy.has(oDevice.id);

    q('.name').textContent = oDevice.name;
    q('.id').textContent = `#${oDevice.id}`;
    q('.default-badge').hidden = !oDevice.isDefault;
    q('.summary').textContent = sConnectionSummary(oDevice.connectionSettings);
    q('.dot').classList.add(oDevice.isActive ? 'on' : oDevice.lastError ? 'fail' : 'off');

    const bConnecting = (sConnecting.has(oDevice.id) || oDevice.isConnecting) && !oDevice.isActive;
    const bChecking = sChecking.has(oDevice.id) && oDevice.isActive;
    // Не подключена, но её хотят подключённой — сервер ищет ККТ в фоне.
    // Остановить — «Отключить» (старый агент поля isWanted не знает).
    const bWaiting = !oDevice.isActive && !bConnecting && Boolean(oDevice.isWanted);
    q('.connect-progress').hidden = !bConnecting && !bChecking;
    let sState = oDevice.isActive ? 'Подключена' : bConnecting ? 'Подключаю…'
      : bWaiting ? 'Не подключена — жду ККТ: пробую подключиться каждые 5 секунд' : 'Отключена — сервер её не ищет';
    if (oDevice.isActive && oDevice.oQueue) {
      sState += oDevice.oQueue.number ? `, заданий в очереди: ${oDevice.oQueue.number}` : ', очередь пуста';
    }
    if (bChecking) sState += '. Проверяю связь…';
    q('.state').textContent = sState;
    const sError = oDevice.isLock
      ? `Очередь остановлена: ${O_BLOCK_REASONS[oDevice.oQueue?.blockReason] || 'сбой ККТ'}.`
        + (oDevice.isActive ? ' Сервер проверяет ККТ каждые 3 секунды и продолжит сам.' : ' Подключите ККТ — сервер выяснит исход и продолжит.')
      : !oDevice.isActive && !bConnecting && oDevice.lastError;
    if (sError) {
      q('.error').hidden = false;
      q('.error').textContent = sError;
    }

    q('.kassa').textContent = sKassaUrl(oDevice.id);

    // Штрих-М: связь ККТ с ОФД и ОИСМ (режим USB) и кнопка переключения.
    oItem.dataset.id = oDevice.id;
    if (bShtrih(oDevice.connectionSettings.model) && oDevice.isActive) {
      const oMode = mModes.get(oDevice.id);
      q('.mode-row').hidden = false;
      const bNet = oMode && oMode.ppp === 3 && oMode.socks;
      if (!oMode || oMode.bPending) {
        q('.mode').textContent = 'читаю…';
      } else if (oMode.sError) {
        q('.mode').textContent = `не прочитана: ${oMode.sError}`;
      } else if (oMode.usb === 'rndis') {
        // Канал меняется в окне «Настроить» — здесь только что сейчас.
        // В ОФД и ОИСМ ККТ ходит через стек kkt-core и с SOCKS, и без него (стенд, 21.11.2026).
        // Через драйвер Посцентра агент говорит с ККТ драйвером, а не своим
        // стеком, — так и пишем (замечание теста 25.11.2026).
        const oConn = oDevice.connectionSettings;
        q('.mode').textContent = oConn.port === 'driver'
          ? `через драйвер Посцентра (${String(oConn.driverUri || 'адрес не задан').replace(/\?.*$/, '')}), ККТ — в сети USB (RNDIS); ОФД и ОИСМ — через этот компьютер`
          : 'сеть USB (RNDIS), ОФД и ОИСМ — через этот компьютер';
      } else {
        q('.mode').textContent = bNet
          ? 'с ОФД и ОИСМ — через этот компьютер (USB PPP)'
          : oMode.ppp === 3 ? 'через компьютер (USB PPP), но не включена до конца — смените канал в «Настроить»' : 'только USB (VCOM), без выхода в сеть';
        q('.mode-hint').textContent = bNet ? ''
          : 'Документы не уходят в ОФД, коды маркировки не проверяются онлайн: своей сети у ККТ по USB нет. Канал — в «Настроить».';
      }
    }

    const oCheck = mChecks.get(oDevice.id);
    if (oCheck) {
      q('.check').hidden = false;
      q('.check').replaceChildren(oCheck);
    }

    const oToggle = q('[data-act="toggle"]');
    // Подключена, подключается или ищется — остановить можно всегда.
    const bOn = oDevice.isActive || Boolean(oDevice.isWanted);
    oToggle.textContent = bOn ? 'Отключить' : 'Подключить';
    oToggle.title = bOn ? 'Закрыть связь с ККТ; сервер перестанет её искать, пока не нажмут «Подключить»'
      : 'Подключить ККТ; если её нет на месте, сервер будет искать её в фоне, пока её не отключат';
    if (!bOn) oToggle.classList.add('primary');
    q('[data-act="check"]').hidden = !oDevice.isActive;
    q('[data-act="default"]').hidden = oDevice.isDefault;
    for (const oButton of oItem.querySelectorAll('button')) {
      oButton.disabled = bBusy;
      oButton.addEventListener('click', () => pDeviceAction(oButton.dataset.act, oDevice, oButton));
    }
    return oItem;
  }));
}

async function pDeviceAction(sAct, oDevice, oButton) {
  if (sAct === 'copy') return pCopy(oButton.closest('.device').querySelector('.kassa'));
  if (sAct === 'edit') return fOpenDeviceDialog(oDevice);
  if (sAct === 'delete') return pDeleteDevice(oDevice);

  const sId = encodeURIComponent(oDevice.id);
  sBusy.add(oDevice.id);
  // Подключена или ищется в фоне — «Отключить», иначе «Подключить».
  const bOn = oDevice.isActive || Boolean(oDevice.isWanted);
  if (sAct === 'toggle' && !bOn) sConnecting.add(oDevice.id);
  if (sAct === 'check') { sChecking.add(oDevice.id); mChecks.delete(oDevice.id); }
  fRenderDevices();
  try {
    if (sAct === 'toggle') {
      await pApi('POST', `${bOn ? 'deactivateDevice' : 'activateDevice'}?deviceID=${sId}`);
      if (bOn) mChecks.delete(oDevice.id);
      oNotify.success(`${oDevice.name}: ${bOn ? 'отключена, сервер её не ищет' : 'подключена'}`);
    } else if (sAct === 'default') {
      await pApi('POST', 'setDefaultDevice', { id: oDevice.id });
      oNotify.success(`«${oDevice.name}» — ККТ по умолчанию: на ней печатают кассы с адресом без deviceID`);
    } else if (sAct === 'check') {
      const oResult = await pApi('POST', `operations/queryDeviceInfo?deviceID=${sId}`);
      mChecks.set(oDevice.id, oCheckView(oResult));
    }
  } catch (oError) {
    if (sAct === 'check') mChecks.set(oDevice.id, oCheckView(null, oError.message));
    else oNotify.error(oError.message);
  } finally {
    sBusy.delete(oDevice.id);
    sConnecting.delete(oDevice.id);
    sChecking.delete(oDevice.id);
    await pRefreshDevices().catch((oError) => oNotify.error(oError.message));
  }
}

const O_INFO_LABELS = {
  modelName: 'Модель',
  serial: 'Заводской номер',
  firmwareVersion: 'Прошивка',
  configurationVersion: 'Конфигурация',
  ffdVersion: 'ФФД ККТ',
  fnFfdVersion: 'ФФД ФН',
};

function oCheckView(oResult, sError) {
  if (sError) {
    const oP = document.createElement('p');
    oP.className = 'error';
    oP.textContent = `Нет связи: ${sError}`;
    return oP;
  }
  const oInfo = oResult?.deviceInfo || oResult || {};
  const oList = document.createElement('dl');
  const fRow = (sLabel, vValue) => {
    const oDt = document.createElement('dt');
    const oDd = document.createElement('dd');
    oDt.textContent = sLabel;
    oDd.textContent = String(vValue);
    oList.append(oDt, oDd);
  };
  fRow('Связь', `есть, ${new Date().toLocaleTimeString()}`);
  for (const [sKey, sLabel] of Object.entries(O_INFO_LABELS)) {
    if (oInfo[sKey] !== undefined && oInfo[sKey] !== '') fRow(sLabel, oInfo[sKey]);
  }
  return oList;
}

// ——— удаление ———

function pConfirm(sText, sOk = 'Удалить') {
  const oDialog = $('confirm-dialog');
  $('confirm-text').textContent = sText;
  $('confirm-ok').textContent = sOk;
  oDialog.returnValue = '';
  oDialog.showModal();
  return new Promise((fResolve) => {
    oDialog.addEventListener('close', () => fResolve(oDialog.returnValue === 'ok'), { once: true });
  });
}

async function pDeleteDevice(oDevice) {
  const sExtra = oDevice.isDefault && aDevices.length > 1
    ? ' Это ККТ по умолчанию — после удаления выберите другую, иначе кассы с адресом без deviceID печатать не смогут.'
    : '';
  if (!await pConfirm(`Удалить ККТ «${oDevice.name}» (#${oDevice.id}) из списка сервера?${sExtra}`)) return;
  try {
    await pApi('DELETE', `devices/${encodeURIComponent(oDevice.id)}`);
    mChecks.delete(oDevice.id);
    oNotify.success(`ККТ «${oDevice.name}» удалена`);
  } catch (oError) {
    oNotify.error(oError.message);
  }
  await pRefreshDevices().catch((oError) => oNotify.error(oError.message));
}

// ——— добавление и настройка ККТ ———
//
// Сначала — какая ККТ (Атол, Вики, Штрих-М), потом канал связи радиокнопками:
// у Атола — каналы драйвера ДТО, у Вики — COM-порт, у Штриха-М — VCOM, PPP и
// сеть USB (RNDIS). При открытии окна сервер ищет ККТ по всем каналам
// (agentFind): найденная ККТ выбирается сама, у каждого канала — нашлась ли на
// нём ККТ. Хотят Штрих на другом канале, а он сейчас на этом — кнопка
// «Перевести ККТ на этот канал» (agentSwitch): ККТ меняет режим USB и
// перезагружается.

let oEditing = null; // ККТ, которую правят; null — добавление
let aFound = []; // найденные ККТ (agentFind)
let bFinding = false;
let bSwitchingChannel = false;
let bChannelTouched = false; // канал выбрали руками — поиск его не меняет
let sDeactivatedId = ''; // ККТ, отключённая на время перевода канала, — подключить после сохранения

function fFillSelect(oSelect, aItems, vCurrent) {
  const aAll = [...aItems];
  const sCurrent = vCurrent === undefined || vCurrent === null ? '' : String(vCurrent);
  // Значение, которого нет в списке (ККТ перенесли с другого ПК) — не теряем.
  if (sCurrent && !aAll.some((o) => o.key === sCurrent)) aAll.push({ key: sCurrent, description: sCurrent });
  oSelect.replaceChildren(...aAll.map((o) => new Option(o.description, o.key)));
  if (sCurrent) oSelect.value = sCurrent;
}

/** Каналы связи выбранной ККТ: [{ key, title, hint? }]. */
function aChannelsOf(sVendor) {
  if (sVendor === 'shtrih') return Object.entries(O_SHTRIH_CHANNELS).map(([key, o]) => ({ key, ...o }));
  if (sVendor === 'viki') return [{ key: 'vcom', title: 'USB-COM (VCOM) или COM-порт' }];
  return oMapping.port.filter((o) => o.key !== 'tcpip').map((o) => ({ key: o.key, title: o.description }));
}

const sPortOf = (sVendor, sChannel) => (sVendor === 'atol' ? sChannel : ['rndis', 'driver'].includes(sChannel) ? sChannel : 'com');
const sVendorOf = (vModel) => (vModel === 'shtrih' || vModel === 'viki' ? vModel : 'atol');
const sSelectedChannel = () => $('device-form').querySelector('input[name="channel"]:checked')?.value ?? '';

/** ККТ, найденная на канале: Штрих — по каналу, Вики — COM-порт, Атол — по USB. */
function oFoundOn(sVendor, sChannel) {
  const sModel = sVendor === 'atol' ? 'atol' : sVendor;
  return aFound.find((o) => o.model === sModel && (sVendor !== 'shtrih' || o.channel === sChannel)
    && (sVendor !== 'atol' || sChannel === 'usb'));
}

/** Строка «что на канале» под радиокнопкой. */
function oChannelState(sVendor, sChannel) {
  const oP = document.createElement('p');
  oP.className = 'channel-state muted';
  if (bFinding) { oP.textContent = 'ищу…'; return oP; }
  const oHere = oFoundOn(sVendor, sChannel);
  if (oHere) {
    const bOther = oHere.heldBy && oHere.heldBy !== oEditing?.id;
    oP.className = `channel-state ${oHere.error ? 'error' : 'found'}`;
    oP.textContent = oHere.error
      ? (oHere.error.startsWith('порт занят') ? `ККТ есть, но ${oHere.error}` : `ККТ есть, но не ответила: ${oHere.error}`)
      : `Найдена: ${oHere.name || (oHere.model === 'atol' ? 'Атол по USB' : oHere.description.replace(/^\S+ — /, '').replace(/ — .*$/, ''))}`
        + (oHere.com && oHere.model !== 'atol' && sChannel !== 'rndis' ? ` (${oHere.com})` : '')
        + (bOther ? ` — уже добавлена как ККТ #${oHere.heldBy}` : '');
    return oP;
  }
  oP.textContent = 'ККТ на этом канале не найдена';
  return oP;
}

/** Штрих, найденный на другом канале, — откуда его переводить. */
function oShtrihElsewhere(sChannel) {
  if (!A_SWITCH_CHANNELS.includes(sChannel)) return null;
  return aFound.find((o) => o.model === 'shtrih' && o.channel !== sChannel && A_SWITCH_CHANNELS.includes(o.channel) && !o.error
    && (!o.heldBy || o.heldBy === oEditing?.id));
}

function fRenderChannels(bVendorChanged = false) {
  const oForm = $('device-form');
  const sVendor = oForm.elements.vendor.value;
  const aChannels = aChannelsOf(sVendor);
  let sChannel = sSelectedChannel();
  if (bVendorChanged || !aChannels.some((o) => o.key === sChannel)) sChannel = '';
  if (!sChannel) sChannel = (aChannels.find((o) => oFoundOn(sVendor, o.key) && !oFoundOn(sVendor, o.key).error) ?? aChannels[0])?.key ?? '';

  $('channel-list').replaceChildren(...aChannels.map((oChannel) => {
    const oBox = document.createElement('div');
    oBox.className = 'channel';
    const oLabel = document.createElement('label');
    const oRadio = Object.assign(document.createElement('input'), { type: 'radio', name: 'channel', value: oChannel.key, checked: oChannel.key === sChannel });
    oRadio.disabled = bSwitchingChannel;
    oRadio.addEventListener('change', () => { bChannelTouched = true; fRenderChannels(); });
    oLabel.append(oRadio, document.createTextNode(oChannel.title));
    oBox.append(oLabel);
    if (oChannel.hint) {
      const oHint = Object.assign(document.createElement('p'), { className: 'channel-state muted', textContent: oChannel.hint });
      oBox.append(oHint);
    }
    // Атол: что нашлось — только у USB (драйвер ищет сам); у прочих каналов не пишем.
    if (sVendor === 'shtrih' && oChannel.key === 'driver') {
      oBox.append(...aDriverChannelRows());
      // По сети USB ККТ и через драйвер выходит в сеть сама — SOCKS или общий доступ.
      if (oChannel.key === sChannel && !bFinding) {
        const oNet = oDriverNetKkt();
        if (oNet) oBox.append(...aNetRows(oNet));
      }
    }
    else if (sVendor !== 'atol' || oChannel.key === 'usb') oBox.append(oChannelState(sVendor, oChannel.key));
    // Штрих в сети USB через сеть ОС: своей сети у ККТ нет — как она выходит в ОФД.
    if (sVendor === 'shtrih' && oChannel.key === sChannel && sChannel !== 'driver' && !bFinding) {
      const oHere = oFoundOn(sVendor, sChannel);
      if (oHere?.osNet && oHere.mode) oBox.append(...aNetRows(oHere));
      if (sChannel === 'ppp' && oHere?.mode?.socks === false) oBox.append(...aPppNoSocksRows(oHere));
    }
    // Выбран канал, на нём ККТ нет, а Штрих есть на другом — предложить перевод.
    if (sVendor === 'shtrih' && oChannel.key === sChannel && !bFinding && !oFoundOn(sVendor, sChannel)) {
      const oFrom = oShtrihElsewhere(sChannel);
      if (oFrom) {
        const oButton = Object.assign(document.createElement('button'), {
          type: 'button', className: 'primary',
          textContent: `Перевести ККТ с канала «${O_SHTRIH_CHANNELS[oFrom.channel].title}» на этот`,
        });
        oButton.disabled = bSwitchingChannel;
        oButton.addEventListener('click', () => pSwitchChannel(oFrom, sChannel));
        oBox.append(oButton);
      }
    }
    return oBox;
  }));
  fShowPortFields();
}

/** Адреса ККТ для драйвера по найденному агентом: [{ key, description }]. */
function aDriverUris() {
  const aOut = [];
  for (const o of aFound) {
    if (o.model !== 'shtrih' || (o.heldBy && o.heldBy !== oEditing?.id)) continue;
    if ((o.channel === 'rndis' && o.osNet) || (o.channel === 'driver' && !o.com)) {
      aOut.push({ key: S_DRIVER_URI_NET, description: `${o.name || 'Штрих-М'} — сеть USB` });
    } else if (o.com && ['vcom', 'driver'].includes(o.channel)) {
      aOut.push({ key: sDriverUriCom(o.com), description: `${o.name || 'Штрих-М'} — ${o.com}` });
    }
  }
  return aOut;
}

/** Штрих в сети USB через сеть ОС для канала драйвера (адрес tcp или пуст): для SOCKS — как канал rndis. */
function oDriverNetKkt() {
  const sUri = $('device-form').elements.driverUri.value.trim();
  if (sUri && !/^tcp:\/\/192\.168\.137\.111\b/i.test(sUri)) return null;
  const oHere = aFound.find((o) => o.model === 'shtrih' && o.osNet && o.mode && !o.error
    && (o.channel === 'driver' || o.channel === 'rndis') && (!o.heldBy || o.heldBy === oEditing?.id));
  return oHere ? { ...oHere, channel: 'rndis' } : null;
}

/** Канал «через драйвер»: загружен ли драйвер и что нашлось для него. */
function aDriverChannelRows() {
  const aRows = [];
  const fRow = (sClass, sText) => aRows.push(Object.assign(document.createElement('p'), { className: `channel-state ${sClass}`, textContent: sText }));
  if (oServerInfo.shtrihDriverError) fRow('error', `Драйвер Посцентра не загружен: поставьте его и укажите путь на вкладке «Общие». ${oServerInfo.shtrihDriverError}`);
  else if (oServerInfo.shtrihDriverPath) fRow('muted', `Драйвер: ${oServerInfo.shtrihDriverPath}`);
  if (bFinding) { fRow('muted', 'ищу…'); return aRows; }
  const oHere = aFound.find((o) => o.model === 'shtrih' && o.channel === 'driver');
  if (oHere?.heldBy) {
    fRow(oHere.heldBy === oEditing?.id ? 'found' : 'muted', `Подключена: ${oHere.name || 'Штрих-М'}${oHere.heldBy !== oEditing?.id ? ` — уже добавлена как ККТ #${oHere.heldBy}` : ''}`);
  } else if (!aDriverUris().length) {
    fRow('muted', 'Свободного Штриха-М для драйвера не найдено: ККТ должна быть в сети USB через сеть этого компьютера (не напрямую по USB) или на COM-порту в режиме VCOM. Адрес можно вписать и руками.');
  }
  return aRows;
}

function fShowPortFields() {
  const oForm = $('device-form');
  const oEl = oForm.elements;
  const sVendor = oEl.vendor.value;
  const sChannel = sSelectedChannel();
  // Порт формы: у Атола — канал как есть; у Вики и Штриха — COM, кроме RNDIS и драйвера.
  let sPort = sPortOf(sVendor, sChannel);
  if (sPort === 'tcpip') sPort = 'tcp';
  for (const oItem of oForm.querySelectorAll('[data-vendor]')) oItem.hidden = oItem.dataset.vendor !== sVendor;
  for (const oLabel of oForm.querySelectorAll('[data-port]')) oLabel.hidden = oLabel.dataset.port !== sPort;
  // COM-порт с ККТ — из найденной на канале, если свой не вписан: поле пустое
  // или в нём порт ККТ другой модели. Вписанный руками порт, которого нет в
  // списке (виртуальный порт ComProxy), не трогаем — раньше его заменял порт
  // найденной Вики, и сохранить свой номер было нельзя (28.11.2026). Занятый
  // порт (error) не подставляем.
  if (sPort === 'com' && sVendor !== 'atol') {
    const oHere = oFoundOn(sVendor, sChannel);
    const sCom = oEl.com.value.trim();
    const bOtherModel = aPorts.some((o) => o.key === sCom && o.model && o.model !== sVendor);
    if (oHere?.com && !oHere.error && (!sCom || bOtherModel)) oEl.com.value = oHere.com;
  }
  // Через драйвер: адреса — из найденных агентом; пустое поле — первый из них.
  if (sPort === 'driver') {
    const aUris = aDriverUris();
    $('driver-uri-list').replaceChildren(...aUris.map((o) => new Option(o.description, o.key)));
    if (!oEl.driverUri.value.trim() && aUris.length) oEl.driverUri.value = aUris[0].key;
  }
  // Скорость у USB VCOM ни на что не влияет — у Вики и Штриха на найденном USB-порту не спрашиваем.
  if (sVendor !== 'atol' && aPorts.some((o) => o.key === oEl.com.value && o.model === sVendor)) oEl.baudRate.closest('label').hidden = true;
}

function fSetFindState(sText) {
  $('find-state').textContent = sText;
}

/** Поиск ККТ по всем каналам; найденная — выбирается, если канал не выбран руками. */
async function pFindKkt() {
  if (bFinding) return;
  bFinding = true;
  fButtonBusy($('find-again'), true);
  fSetFindState('Ищу ККТ на портах и в сети USB…');
  fRenderChannels();
  try {
    [aFound, aPorts] = await Promise.all([pApi('GET', 'agentFind'), pApi('GET', 'agentPorts').catch(() => []), pLoadSocks()]);
  } catch (oError) {
    aFound = [];
    fSetFindState(`Поиск не удался: ${oError.message}`);
  } finally {
    bFinding = false;
    fButtonBusy($('find-again'), false);
  }
  $('com-list').replaceChildren(...(aPorts.length ? aPorts : oMapping.com).map((o) => new Option(o.description, o.key)));
  if (!$('device-dialog').open) return;
  const aReady = aFound.filter((o) => !o.error);
  if (aFound.length || !$('find-state').textContent.startsWith('Поиск не удался')) {
    fSetFindState(aReady.length ? `Найдено ККТ: ${aReady.length}` : 'ККТ не найдены — проверьте кабель и питание, затем «Искать снова»');
  }
  // Новая ККТ: выбрать найденную — сначала Штрих по сети USB (сеть уже настроена,
  // менять в ККТ ничего не нужно), потом PPP, VCOM, Вики, Атол.
  if (!oEditing && !bChannelTouched) {
    const A_ORDER = [['shtrih', 'rndis'], ['shtrih', 'ppp'], ['shtrih', 'vcom'], ['viki', 'vcom'], ['atol', 'usb']];
    const aBest = A_ORDER.find(([sModel, sChannel]) => aReady.some((o) => o.model === sModel && o.channel === sChannel && !o.heldBy));
    if (aBest) {
      const oEl = $('device-form').elements;
      oEl.vendor.value = aBest[0];
      fRenderChannels(true);
      const oRadio = $('device-form').querySelector(`input[name="channel"][value="${aBest[1]}"]`);
      if (oRadio) oRadio.checked = true;
      const oHere = aReady.find((o) => o.model === aBest[0] && o.channel === aBest[1]);
      if (oHere?.com) oEl.com.value = oHere.com;
      if (!oEl.name.value.trim() && oHere?.name) oEl.name.value = oHere.name.replace(/, з\/н:.*$/, '');
    }
  }
  fRenderChannels();
}

/** Как ККТ в сети ОС выходит в ОФД и ОИСМ: строка и кнопка переключения SOCKS в ККТ. */
function aNetRows(oHere) {
  const oP = document.createElement('p');
  const bSocks = Boolean(oHere.mode.socks);
  let bOk = true;
  let sText;
  let oServerButton = null;
  if (bSocks) {
    sText = 'Выход ККТ в сеть — через SOCKS-сервер 192.168.137.1:1080. ';
    if (oSocks?.listening && oSocks.firewall && oSocks.firewall !== 'ok') {
      bOk = false;
      sText += `SOCKS-сервер агента работает, но ${oSocks.firewall}.`;
    } else if (oSocks?.listening) sText += 'SOCKS-сервер агента работает.';
    else if (oSocks?.enabled) sText += `SOCKS-сервер агента не работает: ${oSocks.error || 'запускается'}.`;
    else {
      bOk = false;
      sText += 'SOCKS-сервер агента выключен — включите его (или запустите kktproxy Посцентра), либо выключите SOCKS в ККТ и включите общий доступ к интернету.';
      oServerButton = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: 'Включить SOCKS-сервер агента' });
      oServerButton.addEventListener('click', () => pEnableSocksServer(oServerButton));
    }
  } else {
    sText = 'Выход ККТ в сеть — напрямую через шлюз 192.168.137.1: на этом компьютере нужен общий доступ к интернету'
      + ' (Windows: свойства подключения к интернету → «Доступ» → разрешить для сетевой карты ККТ; Linux: пересылка пакетов и NAT). Иначе — включите SOCKS в ККТ и SOCKS-сервер агента.';
  }
  oP.className = `channel-state ${bOk ? 'muted' : 'error'}`;
  oP.textContent = sText;
  const oButton = Object.assign(document.createElement('button'), {
    type: 'button', textContent: bSocks ? 'Выключить SOCKS в ККТ' : 'Включить SOCKS в ККТ',
  });
  oButton.disabled = bSwitchingChannel;
  oButton.addEventListener('click', () => pSetKktSocks(oHere, !bSocks));
  return oServerButton ? [oP, oServerButton, oButton] : [oP, oButton];
}

/** Включить SOCKS-сервер агента из окна ККТ (общая настройка socksServer) и обновить окно. */
async function pEnableSocksServer(oButton) {
  fButtonBusy(oButton, true);
  try {
    await pApi('PUT', 'settings', { socksServer: true });
    $('settings-form').elements.socksServer.checked = true;
    // Порт открывается и правило брандмауэра ставится не мгновенно.
    for (let i = 0; i < 10; i++) {
      await new Promise((f) => setTimeout(f, 500));
      await pLoadSocks();
      if (oSocks?.listening && (oSocks.firewall || !/Windows/i.test(navigator.userAgent))) break;
    }
    oNotify.success(oSocks?.listening ? 'SOCKS-сервер агента включён' : `SOCKS-сервер агента не запустился: ${oSocks?.error || 'нет ответа'}`);
    fRenderChannels();
  } catch (oError) {
    oNotify.error(`SOCKS-сервер не включён: ${oError.message}`);
    fButtonBusy(oButton, false);
  }
}

/** PPP без SOCKS: прошивка в PPP в сеть ходит только через SOCKS — без него ОФД и ОИСМ недоступны. */
function aPppNoSocksRows(oHere) {
  const oP = Object.assign(document.createElement('p'), {
    className: 'channel-state error',
    textContent: 'SOCKS в ККТ выключен: в PPP без него ККТ в сеть не выходит — документы не уйдут в ОФД, коды не проверятся онлайн.',
  });
  const oButton = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: 'Включить SOCKS в ККТ' });
  oButton.disabled = bSwitchingChannel;
  oButton.addEventListener('click', () => pSetKktSocks(oHere, true));
  return [oP, oButton];
}

async function pSetKktSocks(oHere, bSocks) {
  const sHeld = oHere.heldBy ? ` ККТ #${oHere.heldBy} на это время отключится — сохраните окно, и она подключится заново.` : '';
  if (!await pConfirm(`${bSocks ? 'Включить' : 'Выключить'} SOCKS в ККТ «${oHere.name || 'Штрих-М'}»? ККТ перезагрузится.${sHeld}`, bSocks ? 'Включить' : 'Выключить')) return;
  await pRunKktChange('agentShtrihSocks', { from: { channel: oHere.channel, com: oHere.com }, socks: bSocks },
    `SOCKS в ККТ ${bSocks ? 'включён' : 'выключен'}`, 'Меняю SOCKS в ККТ', 40);
}

/** Перевести Штрих на канал sTo (agentSwitch): до двух с половиной минут. */
async function pSwitchChannel(oFrom, sTo) {
  const sFrom = O_SHTRIH_CHANNELS[oFrom.channel].title;
  const sToTitle = O_SHTRIH_CHANNELS[sTo].title;
  const sHeld = oFrom.heldBy ? ` ККТ #${oFrom.heldBy} на время перевода отключится — сохраните окно, и она подключится заново.` : '';
  if (!await pConfirm(`Перевести ККТ «${oFrom.name || 'Штрих-М'}» с канала «${sFrom}» на «${sToTitle}»? ККТ сменит режим USB и, скорее всего, перезагрузится — до двух с половиной минут.${sHeld}`, 'Перевести')) return;
  await pRunKktChange('agentSwitch', { from: { channel: oFrom.channel, com: oFrom.com }, to: sTo },
    `ККТ теперь на канале «${sToTitle}»`, `Перевожу ККТ на «${sToTitle}»`, sTo === 'ppp' && oFrom.channel === 'vcom' ? 120 : 40);
}

/** Смена в ККТ с перезагрузкой (agentSwitch, agentShtrihSocks): полоса хода, потом поиск заново. */
async function pRunKktChange(sMethod, oBody, sDone, sDoing, nExpect) {
  bSwitchingChannel = true;
  $('device-save').disabled = true;
  $('find-again').disabled = true;
  const nAt = Date.now();
  const oProgress = $('switch-progress');
  oProgress.hidden = false;
  const nTimer = setInterval(() => {
    const nSec = (Date.now() - nAt) / 1000;
    oProgress.value = Math.min(0.95, nSec / nExpect);
    fSetFindState(`${sDoing}: ${Math.round(nSec)} с. ККТ может перезагрузиться.`);
  }, 500);
  fRenderChannels();
  try {
    const oNow = await pApi('POST', sMethod, oBody);
    if (oNow.rebootNeeded) {
      oNotify.warning('Записано, но ККТ не перезагрузилась сама — перезагрузите её кнопкой питания, потом «Искать снова».');
    } else {
      oNotify.success(sDone);
    }
    if (oEditing) mModes.delete(oEditing.id);
    if (oNow.deactivated) {
      sDeactivatedId = oNow.deactivated;
      await pRefreshDevices().catch(() => {});
    }
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    clearInterval(nTimer);
    oProgress.hidden = true;
    bSwitchingChannel = false;
    $('device-save').disabled = false;
  }
  await pFindKkt();
}

async function fOpenDeviceDialog(oDevice, sOnlyVendor = '') {
  oEditing = oDevice;
  // Из мастера ТС ПИоТ — его производитель: найденная ККТ другого выбор не перебивает.
  bChannelTouched = Boolean(oDevice || sOnlyVendor);
  sDeactivatedId = '';
  const oForm = $('device-form');
  let oBase = oDevice;
  if (!oBase) {
    oBase = await pApi('GET', 'utils/deviceParametersStruct');
    // Web Requests предлагает COM1 и 1200 бод; ККТ Атола по умолчанию — 115200.
    oBase.connectionSettings.baudRate = 115200;
    oBase.connectionSettings.com = '';
    if (sOnlyVendor === 'atol' && typeof oBase.connectionSettings.model !== 'number') oBase.connectionSettings.model = 500;
    // Из мастера — производитель мастера и канал, который видит ЕСМ: Штрих-М — драйвер Посцентра, Вики — порт КОМ-прокси.
    if (sOnlyVendor === 'shtrih') {
      Object.assign(oBase.connectionSettings, { model: 'shtrih', port: 'driver', driverUri: aWizardFound('shtrih')[0]?.conn.driverUri || S_DRIVER_URI_NET });
    } else if (sOnlyVendor === 'viki') {
      Object.assign(oBase.connectionSettings, { model: 'viki', port: 'com', com: oEsm?.comproxy?.kktPort || '', baudRate: 57600 });
    }
  }
  const oConn = oBase.connectionSettings;
  const sVendor = sVendorOf(oConn.model);

  $('device-dialog-title').textContent = oDevice ? `Настройка ККТ #${oDevice.id}` : 'Новая ККТ';
  oForm.reset();
  oForm.querySelectorAll('.touched').forEach((o) => o.classList.remove('touched'));
  oForm.elements.name.value = oBase.name || '';
  // Новой — следующий номер, как выберет сервер (registry.js sNextId); можно сменить.
  oForm.elements.id.value = oDevice ? oDevice.id
    : String(Math.max(0, ...aDevices.map((o) => o.id).filter((s) => /^\d+$/.test(s)).map(Number)) + 1);
  oForm.elements.id.disabled = Boolean(oDevice);
  oForm.elements.vendor.value = sVendor;
  fFillSelect(oForm.elements.model, oMapping.model, sVendor === 'atol' ? oConn.model : 500);
  fFillSelect(oForm.elements.usbDevice, oMapping.usbDevice, oConn.usbDevice || 'auto');
  fFillSelect(oForm.elements.baudRate, oMapping.baudRate, oConn.baudRate);
  fFillSelect(oForm.elements.ofdChannel, oMapping.ofdChannel, oConn.ofdChannel || 'auto');
  oForm.elements.com.value = oConn.com ?? '';
  oForm.elements.ipAddress.value = oConn.ipAddress || '';
  oForm.elements.ipPort.value = oConn.ipPort || '';
  oForm.elements.mac.value = oConn.mac || '';
  oForm.elements.driverUri.value = oConn.driverUri || '';
  oForm.elements.accessPassword.value = oConn.accessPassword || '';
  oForm.elements.userPassword.value = oConn.userPassword || '';
  oForm.querySelector('details').open = Boolean(oConn.accessPassword || oConn.userPassword);
  $('activate-row').hidden = Boolean(oDevice);
  oForm.elements.activate.checked = true;
  $('device-error').hidden = true;
  aFound = [];
  // Канал: Атол — порт; Штрих — rndis по порту, иначе PPP или VCOM по режиму ККТ.
  const sChannel = sVendor === 'atol' ? (oConn.port === 'tcpip' ? 'tcp' : oConn.port)
    : sVendor === 'shtrih' ? (['rndis', 'driver'].includes(oConn.port) ? oConn.port : mModes.get(oDevice?.id)?.ppp === 3 ? 'ppp' : 'vcom') : 'vcom';
  $('channel-list').replaceChildren();
  fRenderChannels(true);
  const oRadio = oForm.querySelector(`input[name="channel"][value="${sChannel}"]`);
  if (oRadio) oRadio.checked = true;
  fShowPortFields();
  $('device-dialog').showModal();
  oForm.elements.name.focus();
  pFindKkt();
}

function oConnectionFromForm() {
  const oEl = $('device-form').elements;
  const sVendor = oEl.vendor.value;
  const sChannel = sSelectedChannel();
  const sPort = sPortOf(sVendor, sChannel);
  const oConn = {
    ...(oEditing?.connectionSettings || {}),
    // Модели Атола — числа (как у Web Requests); Штрих-М и Вики — строкой.
    model: sVendor === 'atol' ? Number(oEl.model.value) || 500 : sVendor,
    port: sPort,
    ofdChannel: oEl.ofdChannel.value,
    accessPassword: oEl.accessPassword.value,
    userPassword: oEl.userPassword.value,
  };
  // VCOM или PPP — режим самой ККТ, не настройка порта: не храним (иначе смена
  // его переподключала бы ККТ). Сеть USB — свой порт rndis.
  delete oConn.channel;
  if (sPort === 'usb') oConn.usbDevice = oEl.usbDevice.value || 'auto';
  if (sPort === 'com') Object.assign(oConn, { com: oEl.com.value.trim(), baudRate: Number(oEl.baudRate.value) });
  if (sPort === 'tcp' || sPort === 'tcpip') {
    Object.assign(oConn, { ipAddress: oEl.ipAddress.value.trim(), ipPort: Number(oEl.ipPort.value) || 5555 });
  }
  if (sPort === 'bluetooth') oConn.mac = oEl.mac.value.trim();
  if (sPort === 'driver') oConn.driverUri = oEl.driverUri.value.trim();
  return oConn;
}

function sFormProblem() {
  const oForm = $('device-form');
  // Проверяем только видимые поля: скрытые (другой канал связи) не мешают.
  for (const oInput of oForm.querySelectorAll('input:not([type=radio]), select')) {
    if (oInput.closest('[hidden]') || oInput.disabled) continue;
    if (!oInput.checkValidity()) {
      oInput.classList.add('touched');
      oInput.focus();
      return `${oInput.closest('label')?.firstChild?.textContent.trim() || oInput.name}: ${oInput.validationMessage}`;
    }
  }
  if (bSwitchingChannel) return 'Дождитесь конца перевода ККТ на другой канал';
  const oConn = oConnectionFromForm();
  if (!sSelectedChannel()) return 'Выберите канал связи';
  if (oConn.port === 'com' && !oConn.com) return 'Укажите порт';
  if (oConn.port === 'tcp' && !oConn.ipAddress) return 'Укажите IP-адрес ККТ';
  if (oConn.port === 'bluetooth' && !oConn.mac) return 'Укажите MAC-адрес';
  if (oConn.port === 'driver' && !/^(tcp|serial):\/\/\S+$/i.test(oConn.driverUri)) return 'Укажите адрес ККТ для драйвера: tcp://… или serial://…';
  return '';
}

async function pSaveDevice(oEvent) {
  oEvent.preventDefault();
  const oEl = $('device-form').elements;
  const oError = $('device-error');
  const sProblem = sFormProblem();
  if (sProblem) {
    oError.textContent = sProblem;
    oError.hidden = false;
    return;
  }
  oError.hidden = true;
  fButtonBusy($('device-save'), true);
  try {
    const oBody = { name: oEl.name.value.trim(), connectionSettings: oConnectionFromForm() };
    if (oEditing) {
      await pApi('PUT', `devices/${encodeURIComponent(oEditing.id)}`, { id: oEditing.id, ...oBody });
      mChecks.delete(oEditing.id);
      mModes.delete(oEditing.id);
      // Отключали на время перевода канала — подключить с новыми настройками.
      if (sDeactivatedId === oEditing.id) {
        sDeactivatedId = '';
        await pApi('POST', `activateDevice?deviceID=${encodeURIComponent(oEditing.id)}`)
          .catch((oError) => oNotify.warning(`ККТ сохранена, но не подключилась: ${oError.message}`));
      }
      $('device-dialog').close();
      oNotify.success(`ККТ «${oBody.name}» сохранена`);
    } else {
      if (oEl.id.value.trim()) oBody.id = oEl.id.value.trim();
      const oAdded = await pApi('POST', 'devices', oBody);
      $('device-dialog').close();
      if (oEl.activate.checked) {
        // Добавляют ККТ, чтобы на ней печатать: подключаем сразу. Не вышло —
        // ККТ в списке остаётся, причина видна у неё. Пока подключается — в
        // списке уже есть, с полосой.
        sConnecting.add(oAdded.id);
        sBusy.add(oAdded.id);
        await pRefreshDevices().catch(() => {});
        try {
          await pApi('POST', `activateDevice?deviceID=${encodeURIComponent(oAdded.id)}`);
          oNotify.success(`ККТ «${oAdded.name}» добавлена и подключена`);
        } catch (oActivateError) {
          oNotify.warning(`ККТ добавлена, но не подключилась: ${oActivateError.message}`);
        } finally {
          sConnecting.delete(oAdded.id);
          sBusy.delete(oAdded.id);
        }
      } else {
        oNotify.success(`ККТ «${oAdded.name}» добавлена`);
      }
    }
  } catch (oSaveError) {
    oError.textContent = oSaveError.message;
    oError.hidden = false;
  } finally {
    fButtonBusy($('device-save'), false);
    await pRefreshDevices().catch((oRefreshError) => oNotify.error(oRefreshError.message));
  }
}

// ——— версия и обновление ———

const O_UPDATE_STATES = { checking: 'проверяю…', downloading: 'скачиваю…', installing: 'устанавливаю…', restarting: 'перезапускаюсь…' };

function fRenderUpdate(oStatus) {
  const aLine = [oStatus.version ? `Версия ${oStatus.version}, ${oStatus.platform}` : 'Запуск из репозитория'];
  if (O_UPDATE_STATES[oStatus.state]) aLine.push(`обновление: ${O_UPDATE_STATES[oStatus.state]}`);
  else if (oStatus.available) aLine.push(`доступна ${oStatus.available.version}`);
  else if (oStatus.lastCheck) aLine.push(`новее нет (проверено ${new Date(oStatus.lastCheck).toLocaleString()})`);
  $('update-version').textContent = aLine.join(' · ');
  const sError = oStatus.installed ? oStatus.lastError : oStatus.reason;
  $('update-error').hidden = !sError;
  $('update-error').textContent = sError || '';
  $('update-error').classList.toggle('muted', !oStatus.installed);
  $('update-controls').hidden = !oStatus.installed;
  if (oStatus.updateUrl) $('update-downloads').href = oStatus.updateUrl;
  $('update-auto').checked = oStatus.auto;
  $('update-install').hidden = !oStatus.available || oStatus.state !== 'idle';
  $('update-install').textContent = oStatus.available ? `Обновить до ${oStatus.available.version}` : '';
}

async function pLoadUpdate() {
  fRenderUpdate(await pApi('GET', 'agentUpdate'));
}

async function pUpdateAction(oBody, oButton) {
  fButtonBusy(oButton, true);
  // Агент перезапускается — кружок на кнопке до перезагрузки страницы.
  let bRestarting = false;
  try {
    const oStatus = await pApi('POST', 'agentUpdate', oBody);
    fRenderUpdate(oStatus);
    if (oStatus.state === 'restarting') {
      oNotify.info('Обновлено, агент перезапускается — страница обновится сама');
      // Агент вернётся уже новой версией: ждём и перечитываем страницу.
      bRestarting = true;
      fReloadWhenBack();
    } else if (oBody.action === 'check') {
      if (oStatus.available) oNotify.info(`Доступна версия ${oStatus.available.version}`);
      else oNotify.success('Установлена последняя версия');
    }
  } catch (oError) {
    oNotify.error(oError.message);
    await pLoadUpdate().catch(() => {});
  } finally {
    if (!bRestarting) fButtonBusy(oButton, false);
  }
}

// ——— HTTPS ———

function fRenderHttps(oStatus) {
  $('https-off').hidden = oStatus.enabled;
  $('https-on').hidden = !oStatus.enabled;
  if (!oStatus.enabled) return;
  const sUrl = `https://${location.hostname.includes(':') ? `[${location.hostname}]` : location.hostname}:${oStatus.port}/api/v2/`;
  $('https-url').textContent = sUrl;
  $('https-state').textContent = oStatus.listening ? `Включён, порт ${oStatus.port}` : 'Включён, но не слушает';
  const sProblem = oStatus.error ? `HTTPS не работает: ${oStatus.error}` : oStatus.problem;
  $('https-problem').hidden = !sProblem;
  $('https-problem').textContent = sProblem || '';
  const oCert = oStatus.certificate;
  const aRows = oCert ? [
    ['Отпечаток SHA-256', oCert.fingerprint],
    ['Действует до', new Date(oCert.validTo).toLocaleDateString()],
    ['Имена и адреса', oCert.names.join(', ')],
  ] : [];
  $('https-cert').replaceChildren(...aRows.flatMap(([sLabel, sValue]) => {
    const oDt = document.createElement('dt');
    const oDd = document.createElement('dd');
    oDt.textContent = sLabel;
    oDd.textContent = sValue;
    return [oDt, oDd];
  }));
}

async function pLoadHttps() {
  fRenderHttps(await pApi('GET', 'agentHttps'));
}

async function pHttpsAction(sAction, oButton) {
  fButtonBusy(oButton, true);
  try {
    fRenderHttps(await pApi('POST', 'agentHttps', { action: sAction }));
    oNotify.success(sAction === 'disable' ? 'HTTPS выключен' : 'Сертификат выпущен, HTTPS включён');
  } catch (oError) {
    oNotify.error(oError.message);
    await pLoadHttps().catch(() => {});
  } finally {
    fButtonBusy(oButton, false);
  }
}

// ——— модуль ТС ПИоТ ———

const O_PIOT_TRUST = {
  system: 'сертификату доверяет система',
  first: 'сертификат запомнен при первом подключении',
  pinned: 'сертификат тот же, что запомнен',
  changed: 'сертификат сменился',
};

let sPiotSeen = ''; // отпечаток, который можно подтвердить

function fRenderPiot(oStatus) {
  $('piot-default').textContent = oStatus.defaultUrl;
  $('piot-url').placeholder = oStatus.defaultUrl;
  if (document.activeElement !== $('piot-url')) $('piot-url').value = oStatus.url;
}

function fRenderPiotCheck(oResult) {
  const oInfo = oResult.info ?? {};
  const oCert = oResult.certificate;
  let sState;
  if (oResult.ok) sState = `Модуль ${oInfo.tspiotId ?? 'без номера'} отвечает (${oResult.target})`;
  else if (oResult.error) sState = oResult.error;
  else sState = `Модуль ответил кодом ${oResult.httpStatus}`;
  $('piot-state').textContent = sState;
  $('piot-state').className = oResult.ok ? 'state' : 'state error';
  const aRows = [];
  if (oResult.ok) {
    aRows.push(['Касса', oInfo.kktSerial ?? '—'], ['ИНН', oInfo.kktInn ?? '—'],
      ['Локальный модуль «Честного знака»', oInfo.lm?.status ?? 'нет сведений']);
  }
  if (oCert) {
    aRows.push(['Сертификат', O_PIOT_TRUST[oCert.trust] ?? oCert.trust], ['Отпечаток SHA-256', oCert.fingerprint]);
    if (oCert.trust === 'changed' && oResult.fingerprint) aRows.push(['Был', oResult.fingerprint]);
    if (oCert.validTo) aRows.push(['Действует до', new Date(oCert.validTo).toLocaleDateString()]);
    if (oCert.names?.length) aRows.push(['Имена', oCert.names.join(', ')]);
  }
  $('piot-info').replaceChildren(...aRows.flatMap(([sLabel, sValue]) => {
    const oDt = document.createElement('dt');
    const oDd = document.createElement('dd');
    oDt.textContent = sLabel;
    oDd.textContent = sValue;
    return [oDt, oDd];
  }));
  sPiotSeen = oCert?.trust === 'changed' ? oCert.fingerprint : '';
  $('piot-trust-row').hidden = !sPiotSeen;
  $('piot-result').hidden = false;
}

async function pLoadPiot() {
  fRenderPiot(await pApi('GET', 'agentPiot'));
}

async function pSavePiot(oEvent) {
  oEvent.preventDefault();
  try {
    fRenderPiot(await pApi('PUT', 'agentPiot', { url: $('piot-url').value.trim() }));
    $('piot-result').hidden = true;
    oNotify.success('Адрес модуля сохранён');
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

async function pCheckPiot(oButton) {
  fButtonBusy(oButton, true);
  try {
    fRenderPiotCheck(await pApi('POST', 'agentPiot', { action: 'check' }));
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

async function pTrustPiot(oButton) {
  if (!await pConfirm('Доверять новому сертификату модуля? Подтверждайте, только если модуль переустанавливали '
    + 'или ему продлили сертификат: иначе коды маркировки могут уйти на чужой компьютер.', 'Доверять')) return;
  fButtonBusy(oButton, true);
  try {
    await pApi('POST', 'agentPiot', { action: 'trust', fingerprint: sPiotSeen });
    oNotify.success('Новый сертификат модуля запомнен');
    await pCheckPiot($('piot-check'));
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

// ——— общие настройки ———

async function pLoadSettings() {
  const oSettings = await pApi('GET', 'settings');
  $('settings-form').elements.deleteRequestsAfter.value = oSettings.deleteRequestsAfter;
  $('settings-form').elements.blockQueueOnPrintErrors.checked = oSettings.blockQueueOnPrintErrors;
  $('settings-form').elements.cancelWaitingRequestsAfter.value = oSettings.cancelWaitingRequestsAfter;
  $('settings-form').elements.vendorData.checked = oSettings.vendorData !== false;
  $('settings-form').elements.socksServer.checked = oSettings.socksServer === true;
  $('settings-form').elements.shtrihDriverPath.value = oSettings.shtrihDriverPath || '';
  $('settings-form').elements.debugLog.checked = oSettings.debugLog === true;
  $('debug-log-state').textContent = oSettings.debugLog && oSettings.debugLogUntil
    ? `Включён до ${new Date(oSettings.debugLogUntil).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}.` : '';
  await pLoadSocks();
}

/** Под полем пути к драйверу Посцентра — что загружено сейчас. */
function fShowShtrihDriverState() {
  const oState = $('shtrih-driver-state');
  if (!oState) return;
  oState.className = oServerInfo.shtrihDriverError ? 'error' : '';
  oState.textContent = oServerInfo.shtrihDriverPath ? `Сейчас загружен: ${oServerInfo.shtrihDriverPath}.`
    : oServerInfo.shtrihDriverError ? `Сейчас не загружен: ${oServerInfo.shtrihDriverError}` : '';
}

let oSocks = null; // состояние SOCKS-сервера агента (agentSocks)
async function pLoadSocks() {
  oSocks = await pApi('GET', 'agentSocks').catch(() => null);
  $('socks-state').textContent = !oSocks || !oSocks.enabled ? ''
    : !oSocks.listening ? `Сейчас: не работает — ${oSocks.error || 'запускается'}.`
      : oSocks.firewall && oSocks.firewall !== 'ok' ? `Сейчас: работает, порт ${oSocks.port}, но ${oSocks.firewall}.`
        : `Сейчас: работает, порт ${oSocks.port}${oSocks.firewall === 'ok' ? ', брандмауэр Windows открыт для сети ККТ' : ''}.`;
}

async function pSaveSettings(oEvent) {
  oEvent.preventDefault();
  const oEl = $('settings-form').elements;
  const oInput = oEl.deleteRequestsAfter;
  for (const oField of [oInput, oEl.cancelWaitingRequestsAfter]) {
    if (!oField.checkValidity()) {
      oNotify.error(oField.validationMessage);
      return;
    }
  }
  try {
    await pApi('PUT', 'settings', {
      deleteRequestsAfter: Number(oInput.value),
      blockQueueOnPrintErrors: oEl.blockQueueOnPrintErrors.checked,
      cancelWaitingRequestsAfter: Number(oEl.cancelWaitingRequestsAfter.value),
      vendorData: oEl.vendorData.checked,
      socksServer: oEl.socksServer.checked,
      shtrihDriverPath: oEl.shtrihDriverPath.value.trim(),
      debugLog: oEl.debugLog.checked,
    });
    oNotify.success('Настройки сохранены');
    pLoadSettings().catch(() => {}); // срок отладочного журнала — от сервера
    setTimeout(() => pLoadSocks(), 500);
    // Не загруженный драйвер агент пробует загрузить сразу; загруженный сменится после перезапуска.
    await pLoadServerInfo().catch(() => {});
    const sWant = oEl.shtrihDriverPath.value.trim();
    if (sWant && oServerInfo.shtrihDriverPath && oServerInfo.shtrihDriverRequested !== sWant) {
      oNotify.warning('Драйвер Посцентра уже загружен из другого места — новый путь подхватится после перезапуска сервера.');
    }
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

// ——— вкладки ———

// ——— ЕСМ АО «ЕСП»: смена, регистрация ТС ПИоТ, ЛМ ЧЗ (сервер — esm.js) ———

const fEsmDeviceId = () => $('esm-device').value;
let sEsmPiotUrl = ''; // адрес модуля этой ККТ, если сервер кассы ходит не на него

let sEsmDevicesSeen = '';
function fEsmFillDevices() {
  // Список ККТ обновляется каждые 3 с — пересобираем, только если он сменился:
  // иначе раскрытый список закрывался бы сам.
  const sSeen = JSON.stringify(aDevices.map((o) => [o.id, o.name, o.isActive, o.isDefault]));
  if (sSeen === sEsmDevicesSeen) return;
  sEsmDevicesSeen = sSeen;
  const sWas = $('esm-device').value;
  const aOptions = aDevices.map((o) => new Option(`${o.name} (#${o.id})${o.isActive ? '' : ' — не подключена'}`, o.id));
  $('esm-device').replaceChildren(...aOptions);
  // По умолчанию — ККТ, с которой работает ЕСМ: выбранного в мастере
  // производителя (Штрих-М — через драйвер Посцентра), иначе любого, кого мастер умеет.
  const sVendor = sWizVendor();
  sWizVendorShown = sVendor;
  const bGood = (o) => bPiotKkt(sVendor, o);
  // Подключённые — первыми: ЕСМ видит только их.
  const aGood = aDevices.filter(bGood).sort((oA, oB) => Number(oB.isActive) - Number(oA.isActive));
  // ККТ этого производителя нет — ЕСМ спрашиваем без ККТ: состояние чужой
  // (ККТ по умолчанию) в шагах мастера сбивало бы с толку (06.12.2026: у Вики
  // шаги «Смена» и «Регистрация» показывали Ритейл).
  if (!aGood.length) {
    const oNone = new Option(`— ${oKktVendor(sVendor)?.kkt || 'ККТ'} не добавлена —`, '');
    $('esm-device').prepend(oNone);
  }
  const oDefault = aGood.find((o) => o.isDefault) ?? aGood[0];
  const oWas = aDevices.find((o) => o.id === sWas);
  $('esm-device').value = oWas && bGood(oWas) ? sWas : oDefault?.id ?? '';
  $('esm-device-row').hidden = aDevices.length < 2 && aGood.length === aDevices.length;
  if ($('esm-device').value !== sWas && oEsm) pLoadEsm();
  else fRenderWizard();
}

function sEsmShift(oState) {
  const sState = sEsmShiftState(oState);
  const sNo = oState.shift?.number ? ` № ${oState.shift.number}` : '';
  if (sState === 'expired') return `открыта больше 24 часов${sNo} — переоткройте`;
  if (sState === 'opened') return `открыта${sNo}`;
  return 'закрыта';
}

const sEsmMark = (oCheck) => (!oCheck ? '—' : oCheck.ok ? `в порядке${oCheck.text ? ` (${oCheck.text})` : ''}` : oCheck.text || 'ошибка');

let oEsm = null; // последнее состояние agentEsm — для мастера
let nEsmTimer = 0;

// ККТ ЕСМ подключена к серверу кассы, а ЕСМ её ещё не видит: первые
// N_ESM_SEE_WAIT_MS это ожидание, а не ошибка — ЕСМ находит ККТ до минуты.
const oEsmSeeWait = { sId: '', nSince: 0 };
function bEsmSeeWaiting() {
  const oDevice = aDevices.find((o) => o.id === fEsmDeviceId());
  if (!oDevice?.isActive || !oEsm?.available || oEsm.kkt) {
    oEsmSeeWait.sId = '';
    return false;
  }
  if (oEsmSeeWait.sId !== oDevice.id) Object.assign(oEsmSeeWait, { sId: oDevice.id, nSince: Date.now() });
  return Date.now() - oEsmSeeWait.nSince < N_ESM_SEE_WAIT_MS;
}

function fRenderEsm(oState) {
  oEsm = oState;
  if (oState && 'comproxy' in oState) sComproxyKktPort = oState.comproxy?.kktPort || '';
  const aRows = [];
  let sState;
  let bError = false;
  if (!oState.available) {
    sState = oState.error;
    bError = true;
  } else if (!oState.kkt) {
    const bSeeWait = Boolean(oState.deviceSerial) && bEsmSeeWaiting();
    sState = bSeeWait ? `ЕСМ ${oState.version} ищет подключённую ККТ — обычно до минуты, состояние обновится само.`
      : oState.deviceSerial
        ? `ЕСМ ${oState.version} не видит эту ККТ${oState.kkts.length ? ` (видит: ${oState.kkts.join(', ')})` : ''}: не нашёл её за полторы минуты после подключения. Проверьте, что драйвер ККТ установлен из дистрибутива ЕСМ и его служба запущена.`
        : `ЕСМ ${oState.version} установлен, ККТ не подключена — шаг «${oKktVendor(sWizVendor())?.kkt || 'ККТ'}».`;
    bError = !bSeeWait;
  } else {
    const oKkt = oState.kkt;
    const oInst = oState.instance;
    sState = !oInst || !oInst.registered ? `ЕСМ ${oState.version} видит ККТ — ТС ПИоТ ещё не зарегистрирован${oInst && oState.regProblem ? `: ${oState.regProblem.text}` : ''}`
      : `ТС ПИоТ зарегистрирован${oInst.state && !/^зарегистрирован$/i.test(oInst.state) ? ` — ${oInst.state}` : ''}`;
    aRows.push(['ККТ', `${oKkt.model}, ЗН ${oKkt.serial}, РНМ ${oKkt.rnm}`], ['ФН', oKkt.fn], ['ИНН', oKkt.inn],
      ['Драйвер', oKkt.driver], ['Смена', sEsmShift(oState)]);
    if (oInst) {
      aRows.push(['Лицензия ЕСМ', oInst.license ? `${oInst.license.active ? 'активна' : 'не активна'}${oInst.license.till ? ` до ${oInst.license.till.slice(0, 10).split('-').reverse().join('.')}` : ''}` : '—']);
      if (oState.status?.error) aRows.push(['Состояние', oState.status.error]);
      else if (oState.status) {
        aRows.push(['ЕСМ', sEsmMark(oState.status.esm)], ['Серверы АО «ЕСП»', sEsmMark(oState.status.esp)],
          ['ГИС МТ', oState.gismtProblem ? `не зарегистрирован: ${oState.gismtProblem.text}` : sEsmMark(oState.status.gismt)],
          ['ЛМ ЧЗ', oState.status.lm && !oState.status.lm.ok ? sEsmMark(oState.status.lm) : sLmStatusText(oState.lmState)]);
      }
      aRows.push(['Адрес модуля', oState.piotUrl + (oState.piotTarget === oState.piotUrl ? '' : ` (сейчас сервер кассы ходит на ${oState.piotTarget})`)]);
      if (oInst.tspiotId) aRows.push(['Идентификатор ТС ПИоТ', oInst.tspiotId]);
    }
  }
  $('esm-state').textContent = sState;
  $('esm-state').className = bError ? 'state error' : 'state';
  $('esm-info').replaceChildren(...aRows.flatMap(([sLabel, sValue]) => {
    const oDt = document.createElement('dt');
    const oDd = document.createElement('dd');
    oDt.textContent = sLabel;
    oDd.textContent = sValue;
    return [oDt, oDd];
  }));
  const bKkt = Boolean(oState.available && oState.kkt);
  const sShift = bKkt ? sEsmShiftState(oState) : '';
  // Закрыта — «Открыть»; истекла — «Переоткрыть» (закрыть и открыть одним
  // нажатием) и отдельно «Закрыть»: под разными кассирами закрывают и
  // открывают по очереди. Открыта — смену не трогаем.
  $('esm-shift-form').hidden = !bKkt || sShift === 'opened';
  $('esm-open').hidden = sShift !== 'closed';
  $('esm-reopen').hidden = sShift !== 'expired';
  $('esm-close').hidden = sShift !== 'expired';
  $('esm-shift-hint').textContent = sShift === 'expired'
    ? 'Смена открыта больше 24 часов: ККТ не выполнит ни регистрацию, ни продажу. Переоткройте смену — или закройте и откройте её отдельно, если это делают разные кассиры.'
    : 'Регистрация ТС ПИоТ выполняется при открытой смене. Номер и состояние смены кассе «ККТ Сайт» не важны: смену можно открыть сейчас, кассир затем просто продолжит работу.';
  $('esm-shift-hint').hidden = !bKkt || sShift === 'opened';
  $('esm-register-row').hidden = !bKkt || sShift !== 'opened' || Boolean(oState.instance?.registered);
  $('esm-lm-form').hidden = !oState.instance;
  // Проверка кодов идёт не на этот ЕСМ — предложить направить её сюда.
  sEsmPiotUrl = oState.instance && oState.piotUrl !== oState.piotTarget ? oState.piotUrl : '';
  $('esm-piot-row').hidden = !sEsmPiotUrl;
  $('esm-lm-hint').hidden = !oState.instance;
  if (oState.lm && document.activeElement !== $('esm-lm-login')) $('esm-lm-login').value = oState.lm.login || 'admin';
  fRenderWizard();
  // ЕСМ регистрируется в ГИС МТ, ЛМ ЧЗ настраивается и грузит базы — это
  // минуты и дольше: пока вкладка открыта, перечитываем сами.
  clearTimeout(nEsmTimer);
  // И пока ЕСМ не видит подключённую ККТ: после запуска драйвера ЕСМ находит её
  // не сразу — его связь с портом драйвера (4042) повторяется с паузой (Windows,
  // Ритейл через драйвер Посцентра: до минуты, 06.12.2026).
  const bWaiting = (oState.instance?.registered && (oState.status?.esm?.ok === false
    || ['initialization', 'not_configured'].includes(oState.lmState?.status)))
    || (oState.available && !oState.kkt && Boolean(oState.deviceSerial));
  const fTick = () => {
    if (!document.hidden && location.hash === '#piot') pLoadEsm();
    else nEsmTimer = setTimeout(fTick, 15000);
  };
  if (bWaiting) nEsmTimer = setTimeout(fTick, bEsmSeeWaiting() ? 5000 : 15000);
}

async function pLoadEsm(oButton) {
  if (oButton) fButtonBusy(oButton, true);
  try {
    // Без ККТ — состояние самого ЕСМ: установлен ли (мастер, шаг «Установка»).
    fRenderEsm(await pApi('GET', `agentEsm${fEsmDeviceId() ? `?deviceID=${encodeURIComponent(fEsmDeviceId())}` : ''}`));
  } catch (oError) {
    fRenderEsm({ available: false, error: oError.message });
  } finally {
    if (oButton) fButtonBusy(oButton, false);
  }
}

async function pEsmAction(oButton, oBody, sDone) {
  fButtonBusy(oButton, true);
  try {
    fRenderEsm(await pApi('POST', `agentEsm?deviceID=${encodeURIComponent(fEsmDeviceId())}`, oBody));
    oNotify.success(sDone);
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

// ——— установка ТС ПИоТ (ЕСМ) из архива ЕСП ———

let oPinst = null; // последнее состояние agentPiotInstall
let nPinstTimer = 0;
let bPinstWasRunning = false;
// Архив выбрали или загрузили руками — раскрыть следующий шаг, если из архива есть что ставить
// (ЕСМ стоит — шаг «Установка» пройден и свёрнут; обновление иначе не найти).
let bPinstPicked = false;
const O_PINST_MARK = { install: '+', skip: '✓', done: '✓', failed: '✗' };
const sPinstTime = (s) => (s ? new Date(s).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '');

function fRenderPinst(o) {
  oPinst = o;
  const bBusy = bPinstBusy(o);
  const oSelect = $('pinst-pack');
  oSelect.replaceChildren(...(o.packs.length ? o.packs : [{ path: '', name: 'архив не найден' }]).map((oPack) => {
    const oOption = document.createElement('option');
    oOption.value = oPack.path;
    oOption.textContent = oPack.path
      ? `${oPack.name}${oPack.vendorName ? ` — ${oPack.vendorName}` : ''}${oPack.error ? ' (не подходит)' : ''}`
      : oPack.name;
    oOption.selected = oPack.path === o.pack?.path;
    return oOption;
  }));
  oSelect.disabled = bBusy || !o.packs.length;
  $('pinst-upload').disabled = bBusy;

  // Шаги: идёт или прошла установка этого архива — с её отметками.
  const oJob = o.job;
  const bLeft = o.plan.some((oStep) => oStep.action === 'install');
  const bJobPlan = Boolean(oJob) && (bBusy || (Boolean(o.pack) && oJob.pack === o.pack.path
    && (oJob.state === 'failed' || (oJob.state === 'done' && !bLeft))));
  const aPlan = bJobPlan ? oJob.plan : o.plan;
  let sState = '';
  let bError = false;
  if (o.error) {
    sState = o.error;
    bError = true;
  } else if (bBusy) {
    sState = o.platform === 'windows'
      ? 'Идёт установка ТС ПИоТ: ККТ отключены, касса не печатает. Установщики работают без окон; по окончании сервер кассы перезапустится сам.'
      : 'Идёт установка ТС ПИоТ — следите за ходом здесь или в терминале.';
  } else if (bJobPlan && oJob.state === 'failed') {
    sState = `Установка ${sPinstTime(oJob.finishedAt)} не завершена: ${oJob.error}`;
    bError = true;
  } else if (bJobPlan && oJob.state === 'done') {
    sState = `ТС ПИоТ установлен ${sPinstTime(oJob.finishedAt)}${oJob.warnings?.length ? `. Замечания: ${oJob.warnings.join('; ')}` : ''}.`;
  } else if (!o.pack) {
    sState = 'Архив ЕСМ (esmpack_….zip) не найден в «Загрузках». Скачайте его в кабинете АО «ЕСП» и нажмите «Обновить» — или загрузите кнопкой «Загрузить архив…».';
    bError = true;
  } else if (o.pack.error) {
    sState = o.pack.error;
    bError = true;
  } else if (!bLeft) {
    sState = `Всё из архива ${o.pack.name} уже установлено.`;
  } else {
    sState = `Архив ${o.pack.name}, ЕСМ ${o.pack.version}. Будет установлено:`;
  }
  // Прошлая установка этого архива — итогом перед планом (ЛМ ЧЗ не встал, а
  // остальное — да: план снова предложит ЛМ ЧЗ, а почему — видно здесь).
  if (!bBusy && !bJobPlan && oJob && o.pack && oJob.pack === o.pack.path && ['done', 'failed'].includes(oJob.state)) {
    const sResult = oJob.state === 'failed' ? `не завершена: ${oJob.error}`
      : `завершена${oJob.warnings?.length ? ` с замечаниями: ${oJob.warnings.join('; ')}` : ''}`;
    sState = `Установка ${sPinstTime(oJob.finishedAt)} ${sResult}. ${sState}`;
  }
  $('pinst-state').textContent = sState;
  $('pinst-state').className = bError ? 'state error' : 'state';
  $('pinst-plan').replaceChildren(...(aPlan || []).map((oStep) => {
    const sStatus = bJobPlan && oStep.status ? oStep.status : oStep.action;
    const oLi = document.createElement('li');
    oLi.className = sStatus;
    const oMark = document.createElement('span');
    oMark.className = 'mark';
    if (sStatus === 'running') oMark.append(Object.assign(document.createElement('span'), { className: 'spin' }));
    else oMark.textContent = O_PINST_MARK[sStatus] || '';
    const oNote = document.createElement('span');
    oNote.className = 'note';
    oNote.textContent = [oStep.note, oStep.error].filter(Boolean).map((s) => ` — ${s}`).join('');
    oLi.append(oMark, `${oStep.title}${oStep.version ? ` ${oStep.version}` : ''}`, oNote);
    return oLi;
  }));
  const bCanInstall = !bBusy && !o.error && Boolean(o.pack) && !o.pack.error && bLeft;
  // Перед установкой — согласие с условиями (ставим чужие программы): без галки
  // кнопки нет и команда не показана (в ней --accept-license).
  const bConsent = $('pinst-consent').checked;
  $('pinst-consent-row').hidden = !bCanInstall;
  // Вики: КОМ-прокси (и com0com на Windows) — с сайта Кристалла, на его условиях.
  if (o.pack?.vendor === 'viki') {
    const oLink = Object.assign(document.createElement('a'), {
      href: 'https://crystals.ru/service/downloads/fiskalnyy-registrator-i-printer-chekov/kkt-pirit-2f/', target: '_blank', rel: 'noopener',
      textContent: 'КОМ-прокси «Кристалл Сервис Интеграция»',
    });
    $('pinst-driver-terms').replaceChildren(oLink, o.platform === 'windows' ? ' (с драйвером виртуальных портов com0com),' : ',');
  } else {
    $('pinst-driver-terms').textContent = o.pack?.vendor === 'poscenter' ? 'условия драйвера Посцентра (fr_drv_ng),'
      : 'лицензия драйвера ККТ АТОЛ (принимается в его установщике),';
  }
  $('pinst-run-row').hidden = !(bCanInstall && o.platform === 'windows');
  // ЕСМ уже стоит, а в архиве новее — «Обновить» (шаг мастера — «Обновление»).
  const bUpdate = Boolean(oEsm?.available) && o.plan.some((oStep) => oStep.action === 'install' && oStep.update);
  $('pinst-run').textContent = bUpdate ? 'Обновить' : 'Установить';
  $('pinst-run').disabled = !bConsent;
  $('pinst-command-row').hidden = !(bCanInstall && bConsent && o.platform === 'linux' && o.command);
  $('pinst-command').textContent = o.command || '';
  // ЛМ ЧЗ не встал из-за системы — выбор: другой компьютер или библиотеки.
  const oLm = !bBusy && o.platform === 'linux' ? o.lmMissing : null;
  $('pinst-lm-choice').hidden = !oLm;
  if (oLm) {
    $('pinst-lm-text').textContent = `ЛМ ЧЗ на этой системе не ставится: нет библиотек ${oLm.libs.join(', ')}. Оператор выпускает его только для Ubuntu 22.04 и Debian 11.`;
    $('pinst-lm-libs').textContent = oLm.libs.join(', ');
    $('pinst-lm-from').textContent = oLm.from;
    // Debian 11 снят с поддержки — сказать об этом; Ubuntu 22.04 ещё обновляется.
    $('pinst-lm-note').textContent = oLm.from === 'Debian 11'
      ? 'Исправлений для них больше не выпускают — Debian 11 снят с поддержки; на компьютере с Debian 11 были бы те же библиотеки.'
      : '';
    $('pinst-lm-command').textContent = o.commandCompat || '';
    $('pinst-lm-compat').disabled = !bConsent;
  }
  if (bPinstPicked && !bBusy) {
    bPinstPicked = false;
    if (bLeft && o.pack && !o.pack.error) sWizOpen.add('install');
  }
  $('pinst-log-box').hidden = !o.log;
  $('pinst-log').textContent = o.log || '';
  if (bBusy || oJob?.state === 'failed') $('pinst-log-box').open = true;
  if (bBusy) $('pinst-log').scrollTop = $('pinst-log').scrollHeight;
  fRenderWizard();
}

/** Перечитать состояние установки; пока она идёт — каждые 3 с, по окончании — страница заново. */
async function pLoadPinst(oButton) {
  clearTimeout(nPinstTimer);
  if (oButton) fButtonBusy(oButton, true);
  try {
    const sPack = oPinst && !bPinstBusy(oPinst) ? $('pinst-pack').value : '';
    const sVendor = oKktVendor(sWizVendor())?.pack || '';
    const o = await pApi('GET', `agentPiotInstall?vendor=${sVendor}${sPack ? `&pack=${encodeURIComponent(sPack)}` : ''}`);
    // Установка закончилась (Windows — агент вернулся из режима установки,
    // Linux — команда перезапустила службу): страницу целиком — драйвер новый.
    if (bPinstWasRunning && !bPinstBusy(o)) {
      location.reload();
      return;
    }
    bPinstWasRunning = bPinstBusy(o);
    fRenderPinst(o);
  } catch (oError) {
    // Пока сервер перезапускается — ждём, показывая это.
    if (bPinstWasRunning) {
      $('pinst-state').replaceChildren(Object.assign(document.createElement('span'), { className: 'spin' }), ' Сервер кассы перезапускается…');
      $('pinst-state').className = 'state';
    } else {
      $('pinst-state').textContent = oError.message;
      $('pinst-state').className = 'state error';
    }
  } finally {
    if (oButton) fButtonBusy(oButton, false);
  }
  if (bPinstWasRunning) nPinstTimer = setTimeout(() => pLoadPinst(), 3000);
}

async function pPinstRun(oButton) {
  if (!oPinst?.pack) return;
  fButtonBusy(oButton, true);
  try {
    await pApi('POST', 'agentPiotInstall', { action: 'install', pack: oPinst.pack.path, acceptLicense: $('pinst-consent').checked });
    oNotify.info('Установка ТС ПИоТ начинается — сервер кассы перезапускается, несколько минут касса не печатает');
    bPinstWasRunning = true;
    fRenderPinst({ ...oPinst, installing: true });
    nPinstTimer = setTimeout(() => pLoadPinst(), 4000);
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

/** Linux: окно терминала с командой установки; дальше — ход по журналу, как у команды. */
async function pPinstTerminal(oButton, bLmCompat = false) {
  if (!oPinst?.pack) return;
  fButtonBusy(oButton, true);
  try {
    const o = await pApi('POST', 'agentPiotInstall', { action: 'terminal', pack: oPinst.pack.path, acceptLicense: $('pinst-consent').checked, lmCompat: bLmCompat });
    oNotify.info(`Открыто окно терминала (${o.terminal}) — введите в нём пароль администратора`);
    // Команда пишет задание и журнал в каталог данных — следим, как за установкой.
    bPinstWasRunning = false;
    let nLeft = 100; // до 5 минут ждём, пока введут пароль и установка начнётся
    const fWatch = async () => {
      await pLoadPinst();
      if (bPinstBusy(oPinst)) bPinstWasRunning = true;
      else if (--nLeft > 0 && !bPinstWasRunning) nPinstTimer = setTimeout(fWatch, 3000);
    };
    nPinstTimer = setTimeout(fWatch, 3000);
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

/** Лицензионное соглашение ЕСМ — из выбранного архива (Linux); нет текста — оферта АО «ЕСП». */
async function pShowLicense() {
  const oPack = oPinst?.pack;
  try {
    const o = await pApi('GET', `agentPiotInstall?license=1&pack=${encodeURIComponent(oPack?.path || '')}`);
    if (!o.text) {
      oNotify.info('Текст соглашения ЕСМ — внутри его установщика; открываю оферту АО «ЕСП», на которую оно ссылается');
      window.open(o.offer, '_blank', 'noopener');
      return;
    }
    $('license-pack').textContent = oPack.name;
    $('license-text').textContent = o.text;
    $('license-dialog').showModal();
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

/** Загрузить архив со страницы (XHR — ради хода загрузки: архив до 600 МБ). */
function pPinstUpload(oFile) {
  return new Promise((fResolve, fReject) => {
    const oXhr = new XMLHttpRequest();
    oXhr.open('PUT', `${S_API}agentPiotPack?name=${encodeURIComponent(oFile.name)}`);
    oXhr.setRequestHeader('Content-Type', 'application/zip');
    oXhr.upload.onprogress = (oEvent) => {
      if (oEvent.lengthComputable) $('pinst-state').textContent = `Загрузка ${oFile.name}: ${Math.floor((oEvent.loaded / oEvent.total) * 100)}%`;
    };
    oXhr.onload = () => {
      let vData = null;
      try { vData = JSON.parse(oXhr.responseText); } catch { /* не JSON */ }
      if (oXhr.status >= 200 && oXhr.status < 300) fResolve(vData);
      else fReject(new Error(vData?.error?.description || `Ошибка ${oXhr.status}`));
    };
    oXhr.onerror = () => fReject(new Error('Сервер кассы не отвечает'));
    oXhr.send(oFile);
  });
}

async function pPinstFile(oInput) {
  const oFile = oInput.files[0];
  oInput.value = '';
  if (!oFile) return;
  const oButton = $('pinst-upload');
  fButtonBusy(oButton, true);
  $('pinst-state').className = 'state';
  try {
    const { path } = await pPinstUpload(oFile);
    oPinst = null;
    const o = await pApi('GET', `agentPiotInstall?pack=${encodeURIComponent(path)}`);
    bPinstPicked = true;
    fRenderPinst(o);
    oNotify.success(`Архив ${oFile.name} загружен`);
  } catch (oError) {
    $('pinst-state').textContent = oError.message;
    $('pinst-state').className = 'state error';
    oNotify.error(oError.message);
  } finally {
    fButtonBusy(oButton, false);
  }
}

// ——— мастер ТС ПИоТ ЕСМ (расчёт шагов — wizard.js) ———

const sWizOpen = new Set(); // пройденные шаги, раскрытые щелчком
const sWizClosed = new Set(); // текущий или с ошибкой, свёрнутый щелчком
let sWizCurrent = '';
const oWizFind = { busy: false, done: false, found: [], error: '' }; // поиск ККТ производителя
// Модель (производитель) ККТ мастера: выбранная руками — в браузере; нет — по ЕСМ, ККТ, архиву (sDefaultVendor).
const S_WIZ_VENDOR_KEY = 'kktsite-agent.wizVendor';
let sWizVendorPicked = '';
try { sWizVendorPicked = localStorage.getItem(S_WIZ_VENDOR_KEY) || ''; } catch { /* без хранилища — по умолчанию */ }

function sWizVendor() {
  if (oKktVendor(sWizVendorPicked)?.piot) return sWizVendorPicked;
  // ККТ — подключённая: выбранная для ЕСМ, иначе любая, с которой мастер умеет работать.
  const oSelected = aDevices.find((o) => o.id === fEsmDeviceId() && o.isActive);
  const oActive = oSelected || aDevices.find((o) => o.isActive && A_KKT_VENDORS.some((oV) => oV.piot && bPiotKkt(oV.id, o)));
  return sDefaultVendor({ oEsm, oDevice: oActive, oPack: oPinst?.pack });
}

/** Список «Модель ККТ»: кого мастер умеет — выбираемы, остальные — «скоро». */
function fRenderWizardVendors() {
  const oSelect = $('wiz-vendor');
  const sNow = sWizVendor();
  if (!oSelect.options.length) {
    oSelect.replaceChildren(...A_KKT_VENDORS.map((o) => {
      const oOption = new Option(o.piot ? o.name : `${o.name} — скоро`, o.id);
      oOption.disabled = !o.piot;
      return oOption;
    }));
  }
  oSelect.value = sNow;
  oSelect.disabled = bPinstBusy(oPinst);
  $('wiz-pack-vendor').textContent = oKktVendor(sNow).espName;
}

function fPickWizardVendor(sId) {
  sWizVendorPicked = sId;
  try { localStorage.setItem(S_WIZ_VENDOR_KEY, sId); } catch { /* не запомнится */ }
  fWizardVendorChanged(sId);
}

let sWizVendorShown = ''; // производитель, под которого выбраны ККТ для ЕСМ и архив

/** Сменился производитель (руками или по умолчанию — ЕСМ увидел ККТ): ККТ для ЕСМ и архив — под него. */
function fWizardVendorChanged(sId) {
  sWizVendorShown = sId;
  Object.assign(oWizFind, { busy: false, done: false, found: [], error: '' });
  // ККТ для ЕСМ — заново под производителя (сменилась — перечитает ЕСМ).
  sEsmDevicesSeen = '';
  fEsmFillDevices();
  // Выбран архив другого производителя, а подходящий есть в списке — взять его.
  const oMatch = oPinst?.packs?.find((o) => !o.error && sVendorOfPack(o.vendor) === sId);
  if (oMatch && oPinst.pack?.path !== oMatch.path && !bPinstBusy(oPinst)) {
    $('pinst-pack').value = oMatch.path;
    pLoadPinst();
  }
}
const O_WIZ_MARK = { done: '✓', failed: '✗' };
const oSpin = () => Object.assign(document.createElement('span'), { className: 'spin' });

// Смена производителя перевыбирает ККТ для ЕСМ, а та — производителя: второй
// раз подряд не перевыбираем, рисуем как есть (иначе — по кругу без отрисовки).
let bWizVendorSync = false;

function fRenderWizard() {
  const sVendor = sWizVendor();
  // Производитель по умолчанию сменился (ЕСМ увидел ККТ) — ККТ для ЕСМ и архив под него.
  if (sWizVendorShown && sVendor !== sWizVendorShown && !bWizVendorSync) {
    bWizVendorSync = true;
    try {
      fWizardVendorChanged(sVendor);
    } finally {
      bWizVendorSync = false;
    }
    return;
  }
  sWizVendorShown = sVendor;
  fRenderWizardVendors();
  const bDriver = sVendor === 'shtrih' ? !sWizardShtrihDriverProblem() : sVendor === 'viki' ? Boolean(oEsm?.comproxy?.installed) : true;
  const aSteps = aWizardSteps({ oPinst, oEsm, aDevices, sDeviceId: fEsmDeviceId(), oFind: oWizFind, sVendor, bDriver, bEsmSeeWait: bEsmSeeWaiting() });
  // Перешли к другому шагу — свёрнутое руками снова раскрывается само.
  const sCurrent = aSteps.find((o) => o.state !== 'done')?.id || '';
  if (sCurrent !== sWizCurrent) {
    sWizCurrent = sCurrent;
    sWizClosed.clear();
  }
  aSteps.forEach((oStep, nIndex) => {
    const oLi = $('wiz').querySelector(`li[data-step="${oStep.id}"]`);
    oLi.className = oStep.state;
    const oMark = oLi.querySelector('.wiz-mark');
    if (oStep.state === 'busy') oMark.replaceChildren(oSpin());
    else oMark.textContent = O_WIZ_MARK[oStep.state] || String(nIndex + 1);
    oLi.querySelector('.wiz-title').textContent = oStep.title;
    oLi.querySelector('.wiz-sum').textContent = oStep.summary ? `— ${oStep.summary}` : '';
    const bActive = ['current', 'busy', 'failed'].includes(oStep.state);
    const bOpen = oStep.state !== 'todo' && (bActive ? !sWizClosed.has(oStep.id) : sWizOpen.has(oStep.id));
    oLi.querySelector('.wiz-body').hidden = !bOpen;
    const oHead = oLi.querySelector('.wiz-head');
    oHead.disabled = oStep.state === 'todo';
    oHead.setAttribute('aria-expanded', String(bOpen));
  });
  // Дошли до ККТ, а для ЕСМ не выбрана ККТ этого производителя — сразу ищем.
  if (sWizCurrent === 'kkt' && sVendor !== 'viki' && !bPiotKkt(sVendor, aDevices.find((o) => o.id === fEsmDeviceId())) && !oWizFind.busy && !oWizFind.done) pWizardFindKkt();
  fRenderWizardKkt();
}

function fWizardToggle(oHead) {
  const oLi = oHead.closest('li');
  const sId = oLi.dataset.step;
  const sSet = ['current', 'busy', 'failed'].includes(oLi.className) ? sWizClosed : sWizOpen;
  if (sSet.has(sId)) sSet.delete(sId);
  else sSet.add(sId);
  fRenderWizard();
}

/**
 * Найденные ККТ производителя для мастера: [{ description, found, conn }].
 * Атол — по USB; Штрих-М — адрес для драйвера Посцентра (сеть USB через сеть
 * этого компьютера — tcp; VCOM — serial): ЕСМ видит Штрих только через драйвер.
 */
function aWizardFound(sVendor) {
  // Вики: физический порт держит КОМ-прокси — искать нечего, агент подключается к его порту.
  if (sVendor === 'viki') {
    const oProxy = oEsm?.comproxy;
    if (!oProxy?.kktPort) return [];
    return [{ description: `Вики через КОМ-прокси (ККТ — ${oProxy.physicalPort || 'порт из ComProxy.ini'})`, found: { name: 'Вики Принт' }, conn: { port: 'com', com: oProxy.kktPort, baudRate: 57600 } }];
  }
  if (sVendor === 'shtrih') {
    const mOut = new Map();
    for (const o of oWizFind.found) {
      if (o.heldBy) continue;
      let sUri = '';
      if ((o.channel === 'rndis' && o.osNet) || (o.channel === 'driver' && !o.com)) sUri = S_DRIVER_URI_NET;
      else if (o.com && ['vcom', 'driver'].includes(o.channel)) sUri = sDriverUriCom(o.com);
      const sWhere = sUri === S_DRIVER_URI_NET ? 'сеть USB' : o.com;
      if (sUri && !mOut.has(sUri)) mOut.set(sUri, { description: `${o.name || 'Штрих-М'} — ${sWhere}`, found: o, conn: { port: 'driver', driverUri: sUri } });
    }
    return [...mOut.values()];
  }
  return oWizFind.found.filter((o) => !o.heldBy).map((o) => ({ description: o.description || o.com, found: o, conn: { port: 'usb', usbDevice: o.usbDevice || 'auto', com: '' } }));
}

/** Штрих-М уже добавлен, но не через драйвер: его — перевести на драйвер (а не добавлять второй). */
function oWizardShtrihElsewhere() {
  const oSelected = aDevices.find((o) => o.id === fEsmDeviceId());
  const aShtrih = aDevices.filter((o) => sDeviceVendor(o) === 'shtrih' && o.connectionSettings.port !== 'driver');
  return (oSelected && aShtrih.includes(oSelected)) ? oSelected : aShtrih[0] || null;
}

/** Вики уже добавлена, но не на порту КОМ-прокси (напрямую): её — перевести (а не добавлять вторую). */
function oWizardVikiElsewhere() {
  const sPort = oEsm?.comproxy?.kktPort;
  if (!sPort) return null;
  const oSelected = aDevices.find((o) => o.id === fEsmDeviceId());
  const aViki = aDevices.filter((o) => sDeviceVendor(o) === 'viki' && !bPiotKkt('viki', o));
  return (oSelected && aViki.includes(oSelected)) ? oSelected : aViki[0] || null;
}

/** КОМ-прокси не поставлен — текст ('' — стоит). */
function sWizardComproxyProblem() {
  if (oEsm?.comproxy?.installed) return '';
  return 'КОМ-прокси Кристалла не установлен: его ставит шаг «Установка» (из архива ЕСП для Вики Принт) — ЕСМ видит Вики только через него.';
}

/** Драйвер Посцентра не загружен — текст ('' — загружен). */
function sWizardShtrihDriverProblem() {
  if (oServerInfo.shtrihDriverPath && !oServerInfo.shtrihDriverError) return '';
  return `Драйвер Посцентра не загружен${oServerInfo.shtrihDriverError ? `: ${oServerInfo.shtrihDriverError}` : ''}. Его ставит шаг «Установка» (из архива ЕСП для Штрих-М); поставлен вручную — укажите путь на вкладке «Общие».`;
}

/** Шаг «ККТ»: найденные ККТ — одной кнопкой «Подключить». */
function fRenderWizardKkt() {
  const sVendor = sWizVendor();
  const oVendor = oKktVendor(sVendor);
  const aNew = aWizardFound(sVendor);
  const oDevice = aDevices.find((o) => o.id === fEsmDeviceId());
  const oState = $('wiz-kkt-state');
  let bError = false;
  let sAdd = 'Подключить';
  const bHave = Boolean(oDevice && bPiotKkt(sVendor, oDevice));
  const oMove = bHave ? null : sVendor === 'shtrih' ? oWizardShtrihElsewhere() : sVendor === 'viki' ? oWizardVikiElsewhere() : null;
  const sDriver = sVendor === 'shtrih' ? sWizardShtrihDriverProblem() : sVendor === 'viki' ? sWizardComproxyProblem() : '';
  const sPort = sPiotPortProblem(oEsm, sVendor);
  const bProxyDown = sVendor === 'viki' && oEsm?.comproxy && !oEsm.comproxy.active;
  const bSeeWait = bHave && !oEsm?.kkt && !sPort && !bProxyDown && !sDriver && bEsmSeeWaiting();
  if (bSeeWait) {
    oState.replaceChildren(oSpin(), ` ККТ «${oDevice.name}» подключена. Жду, пока ЕСМ её увидит — обычно до минуты.`);
  } else if (bHave) {
    if (oEsm?.kkt) oState.textContent = `ККТ «${oDevice.name}» подключена, ЕСМ её видит: ${oEsm.kkt.model}, ЗН ${oEsm.kkt.serial}.`;
    else {
      oState.textContent = sPort ? `${sPort[0].toUpperCase()}${sPort.slice(1)}.`
        : oDevice.isActive && sVendor === 'viki' && oEsm?.comproxy && !oEsm.comproxy.active ? 'Служба КОМ-прокси не запущена — запустите её (Linux: sudo systemctl start kktsite-comproxy-ports kktsite-comproxy; Windows: служба ComProxy).'
        : oDevice.isActive && sVendor === 'viki' ? `Сервер кассы работает с «${oDevice.name}» через КОМ-прокси, но ЕСМ её не видит. ЕСМ работает с Вики на прошивке ${S_VIKI_MIN_FIRMWARE} и новее (инструкция АО «ЕСП»): прошивку ККТ видно на вкладке «ККТ». Другие причины — в журнале КОМ-прокси (logs/dkktAgent.log в его каталоге).`
        : oDevice.isActive ? (sDriver || $('esm-state').textContent)
        : `ККТ «${oDevice.name}» добавлена, но не подключена${oDevice.lastError ? `: ${oDevice.lastError}` : ''}. Нажмите «Подключить»; не выходит — проверьте кабель и питание, или что ККТ не занята другой программой.`;
      bError = true;
    }
  } else if (sDriver) {
    oState.textContent = sDriver;
    bError = true;
  } else if (oMove && sVendor === 'viki') {
    oState.textContent = `ККТ «${oMove.name}» подключена к серверу кассы напрямую — ЕСМ видит Вики только через КОМ-прокси: он держит ККТ (${oEsm.comproxy.physicalPort || 'порт из ComProxy.ini'}), сервер кассы работает с ней через его порт ${oEsm.comproxy.kktPort}. Переведите её на КОМ-прокси.`;
    sAdd = 'Перевести на КОМ-прокси';
  } else if (oMove) {
    oState.textContent = `ККТ «${oMove.name}» добавлена с другим каналом связи — ЕСМ видит Штрих-М только через драйвер Посцентра. Переведите её на драйвер (адрес найдётся сам).`;
    sAdd = 'Перевести на драйвер Посцентра';
  } else if (oWizFind.busy) {
    oState.replaceChildren(oSpin(), ` Ищу ${oVendor.kkt}…`);
  } else if (oWizFind.error) {
    oState.textContent = oWizFind.error;
    bError = true;
  } else if (oWizFind.done && !aNew.length) {
    oState.textContent = sVendor === 'shtrih'
      ? 'Свободный Штрих-М не найден: ККТ должна быть в сети USB через сеть этого компьютера (RNDIS) или на COM-порту в режиме VCOM. Проверьте кабель и питание, затем «Искать снова»; иначе — «Другое подключение…».'
      : 'ККТ АТОЛ не найдена по USB — проверьте, что она включена и подключена кабелем, затем нажмите «Искать снова». ККТ на COM-порту или в сети — «Другое подключение…».';
    bError = true;
  } else if (aNew.length === 1 && sVendor === 'viki') {
    oState.textContent = `${aNew[0].description}: добавьте её в сервер кассы на порту КОМ-прокси ${oEsm.comproxy.kktPort}.`;
  } else if (aNew.length === 1) {
    oState.textContent = `Найдена ${oVendor.kkt}: ${aNew[0].description}${sVendor === 'shtrih' ? ' — подключится через драйвер Посцентра' : ''}.`;
  } else if (aNew.length > 1) {
    oState.textContent = `Найдено несколько: выберите ${oVendor.kkt}, которая будет работать с ЕСМ:`;
  } else {
    oState.textContent = '';
  }
  oState.className = bError ? 'state error' : 'state';
  const sWas = $('wiz-kkt-list').querySelector('input:checked')?.value;
  $('wiz-kkt-list').replaceChildren(...(!bHave && !oMove && !sDriver && aNew.length > 1 ? aNew.map((oItem, nIndex) => {
    const oLabel = document.createElement('label');
    const oRadio = Object.assign(document.createElement('input'), { type: 'radio', name: 'wiz-kkt', value: String(nIndex) });
    oRadio.checked = sWas === String(nIndex);
    oLabel.append(oRadio, ` ${oItem.description}`);
    return oLabel;
  }) : []));
  $('wiz-kkt-add').textContent = sAdd;
  $('wiz-kkt-add').hidden = bHave ? oDevice.isActive : (Boolean(sDriver) || (!oMove && !aNew.length));
  $('wiz-kkt-find').hidden = bHave || Boolean(oMove) || Boolean(sDriver) || sVendor === 'viki';
  $('wiz-kkt-find').disabled = oWizFind.busy;
  // Пока ЕСМ ищет ККТ — без «Другое подключение…»: его место после ошибки.
  $('wiz-kkt-other').hidden = bSeeWait;
}

async function pWizardFindKkt() {
  if (oWizFind.busy) return;
  const sModel = sWizVendor();
  oWizFind.busy = true;
  oWizFind.error = '';
  fRenderWizard();
  try {
    oWizFind.found = (await pApi('GET', 'agentFind')).filter((o) => o.model === sModel && !o.error);
  } catch (oError) {
    oWizFind.found = [];
    oWizFind.error = `Поиск не удался: ${oError.message}`;
  } finally {
    oWizFind.busy = false;
    oWizFind.done = true;
    fRenderWizard();
  }
}

/** Подключить ККТ (уже добавленную), отметить готовое и перечитать ЕСМ. */
async function pWizardActivate(oButton, oDevice, sDone) {
  fButtonBusy(oButton, true);
  try {
    await pApi('POST', `activateDevice?deviceID=${encodeURIComponent(oDevice.id)}`);
    oNotify.success(sDone);
  } catch (oError) {
    oNotify.error(`ККТ не подключилась: ${oError.message}`);
  } finally {
    fButtonBusy(oButton, false);
    await pRefreshDevices().catch(() => {});
    await pLoadEsm();
  }
}

/** Добавить найденную ККТ производителя и подключить: как «Новая ККТ» (Атол — USB, Штрих-М — через драйвер Посцентра). */
async function pWizardAddKkt(oButton) {
  const sVendor = sWizVendor();
  const oDevice = aDevices.find((o) => o.id === fEsmDeviceId());
  // Уже добавлена, но не подключена — только подключить.
  if (oDevice && bPiotKkt(sVendor, oDevice)) {
    await pWizardActivate(oButton, oDevice, `ККТ «${oDevice.name}» подключена`);
    return;
  }
  // Вики напрямую — перевести на порт КОМ-прокси: отключить (отпустить порт ККТ — его ждёт КОМ-прокси), сменить порт, подключить.
  const oViki = sVendor === 'viki' ? oWizardVikiElsewhere() : null;
  if (oViki) {
    const oProxy = oEsm.comproxy;
    if (!await pConfirm(`Перевести ККТ «${oViki.name}» на КОМ-прокси? Сервер кассы отпустит порт ККТ${oProxy.physicalPort ? ` (${oProxy.physicalPort})` : ''} — его займёт КОМ-прокси, а сам будет работать с ККТ через порт ${oProxy.kktPort}. ККТ на минуту отключится.`, 'Перевести')) return;
    fButtonBusy(oButton, true);
    try {
      if (oViki.isActive) await pApi('POST', `deactivateDevice?deviceID=${encodeURIComponent(oViki.id)}`);
      await pApi('PUT', `devices/${encodeURIComponent(oViki.id)}`, {
        id: oViki.id, name: oViki.name, connectionSettings: { ...oViki.connectionSettings, port: 'com', com: oProxy.kktPort },
      });
      if (fEsmDeviceId() !== oViki.id) await pApi('POST', `setDefaultDevice?deviceID=${encodeURIComponent(oViki.id)}`).catch(() => {});
      // КОМ-прокси пробует открыть порт ККТ раз в 2 с.
      await new Promise((f) => setTimeout(f, 3000));
    } catch (oError) {
      oNotify.error(oError.message);
      fButtonBusy(oButton, false);
      await pRefreshDevices().catch(() => {});
      return;
    }
    await pWizardActivate(oButton, oViki, `ККТ «${oViki.name}» подключена через КОМ-прокси`);
    return;
  }
  // Штрих-М с другим каналом — перевести на драйвер: отключить, сменить порт, подключить.
  const oMove = sVendor === 'shtrih' ? oWizardShtrihElsewhere() : null;
  if (oMove) {
    const sUri = aWizardFound('shtrih')[0]?.conn.driverUri
      || (oMove.connectionSettings.port === 'rndis' ? S_DRIVER_URI_NET : oMove.connectionSettings.com ? sDriverUriCom(oMove.connectionSettings.com) : S_DRIVER_URI_NET);
    if (!await pConfirm(`Перевести ККТ «${oMove.name}» на драйвер Посцентра (${sUri})? ККТ на минуту отключится.`, 'Перевести')) return;
    fButtonBusy(oButton, true);
    try {
      if (oMove.isActive) await pApi('POST', `deactivateDevice?deviceID=${encodeURIComponent(oMove.id)}`);
      await pApi('PUT', `devices/${encodeURIComponent(oMove.id)}`, {
        id: oMove.id, name: oMove.name, connectionSettings: { ...oMove.connectionSettings, port: 'driver', driverUri: sUri },
      });
      if (fEsmDeviceId() !== oMove.id) await pApi('POST', `setDefaultDevice?deviceID=${encodeURIComponent(oMove.id)}`).catch(() => {});
    } catch (oError) {
      oNotify.error(oError.message);
      fButtonBusy(oButton, false);
      await pRefreshDevices().catch(() => {});
      return;
    }
    await pWizardActivate(oButton, oMove, `ККТ «${oMove.name}» подключена через драйвер Посцентра`);
    return;
  }
  const aNew = aWizardFound(sVendor);
  const nPick = aNew.length > 1 ? Number($('wiz-kkt-list').querySelector('input:checked')?.value ?? -1) : 0;
  const oItem = aNew[nPick];
  if (!oItem) {
    oNotify.warning('Выберите ККТ');
    return;
  }
  fButtonBusy(oButton, true);
  let oAdded = null;
  try {
    const oBase = await pApi('GET', 'utils/deviceParametersStruct');
    const oConn = { ...oBase.connectionSettings, ofdChannel: oBase.connectionSettings.ofdChannel || 'auto' };
    delete oConn.channel;
    if (sVendor === 'atol') {
      // Атол — всегда по USB (не COM): одна ККТ — «авто», несколько — своё
      // USB-устройство (Linux; на Windows драйвер выбирает сам).
      Object.assign(oConn, { model: 500, port: 'usb', usbDevice: (aNew.length > 1 && oItem.found.usbDevice) || 'auto', com: '' });
    } else {
      Object.assign(oConn, { model: sVendor, ...oItem.conn });
    }
    const sName = sVendor === 'atol' ? 'АТОЛ' : (oItem.found.name || O_VENDOR_NAMES[sVendor]).replace(/, з\/н:.*$/, '');
    oAdded = await pApi('POST', 'devices', { name: sName, connectionSettings: oConn });
    sConnecting.add(oAdded.id);
    sBusy.add(oAdded.id);
    await pRefreshDevices().catch(() => {});
    await pApi('POST', `activateDevice?deviceID=${encodeURIComponent(oAdded.id)}`);
    oNotify.success(`ККТ «${oAdded.name}» добавлена и подключена`);
  } catch (oError) {
    oNotify[oAdded ? 'warning' : 'error'](oAdded ? `ККТ добавлена, но не подключилась: ${oError.message}` : oError.message);
  } finally {
    if (oAdded) {
      sConnecting.delete(oAdded.id);
      sBusy.delete(oAdded.id);
    }
    fButtonBusy(oButton, false);
    oWizFind.done = false;
    oWizFind.found = [];
    await pRefreshDevices().catch(() => {});
    await pLoadEsm();
  }
}

const A_TABS = ['access', 'kkt', 'connect', 'piot', 'update', 'settings'];

/** Показать вкладку; она же — в адресе (#connect), чтобы перезагрузка и ссылка открывали её. */
function fShowTab(sTab, bFocus = false) {
  const sShown = A_TABS.includes(sTab) ? sTab : A_TABS[0];
  for (const oButton of document.querySelectorAll('[role="tab"]')) {
    const bOn = oButton.dataset.tab === sShown;
    oButton.setAttribute('aria-selected', String(bOn));
    oButton.tabIndex = bOn ? 0 : -1;
    if (bOn && bFocus) oButton.focus();
  }
  for (const oPane of document.querySelectorAll('[data-pane]')) oPane.hidden = oPane.dataset.pane !== sShown;
  if (location.hash.slice(1) !== sShown) history.replaceState(null, '', `#${sShown}`);
}

function fInitTabs() {
  const oList = document.querySelector('[role="tablist"]');
  oList.addEventListener('click', (oEvent) => {
    const oTab = oEvent.target.closest('[role="tab"]');
    if (oTab) fShowTab(oTab.dataset.tab);
  });
  // Стрелки — как в обычных вкладках ОС.
  oList.addEventListener('keydown', (oEvent) => {
    const nStep = { ArrowRight: 1, ArrowLeft: -1 }[oEvent.key];
    if (!nStep) return;
    const nNow = A_TABS.indexOf(location.hash.slice(1));
    fShowTab(A_TABS[(Math.max(nNow, 0) + nStep + A_TABS.length) % A_TABS.length], true);
    oEvent.preventDefault();
  });
  window.addEventListener('hashchange', () => fShowTab(location.hash.slice(1)));
  fShowTab(location.hash.slice(1));
}

// ——— запуск ———

// Адрес «Атол Сервер» для кассы: ?deviceID выбирает ККТ, без него — ККТ по
// умолчанию (касса передаёт параметр и с заданием, и с опросом результата).
const sKassaUrl = (sId) => `${location.origin}/api/v2/${sId ? `?deviceID=${encodeURIComponent(sId)}` : ''}`;

/**
 * Скопировать текст элемента. Буфер обмена (navigator.clipboard) браузер даёт
 * только по https и с localhost; иначе — старый путь через скрытое поле и
 * execCommand('copy'); не вышло и так — выделить и попросить Ctrl+C. В
 * сообщении — что именно скопировано: видно, попал ли ?deviceID.
 */
async function pCopy(oCode) {
  const sText = oCode.textContent;
  try {
    await navigator.clipboard.writeText(sText);
    oNotify.success(`Скопировано: ${sText}`);
    return;
  } catch { /* нет доступа к буферу — дальше */ }
  const oArea = document.createElement('textarea');
  oArea.value = sText;
  oArea.setAttribute('readonly', '');
  oArea.style.position = 'fixed';
  oArea.style.opacity = '0';
  document.body.append(oArea);
  oArea.select();
  let bCopied = false;
  try { bCopied = document.execCommand('copy'); } catch { /* запрещено */ }
  oArea.remove();
  if (bCopied) {
    oNotify.success(`Скопировано: ${sText}`);
  } else {
    getSelection().selectAllChildren(oCode);
    oNotify.info('Адрес выделен — скопируйте его сочетанием Ctrl+C');
  }
}

function fRenderPolicy(oPolicy) {
  $('policy-state').textContent = oPolicy.license
    ? `Ключ лицензии: ${oPolicy.license}`
    : 'Ключа лицензии нет — новые ККТ работают в демо-режиме';
  $('policy-url').textContent = oPolicy.policyUrl || 'не задан';
  $('policy-clear').hidden = !oPolicy.license;
}

async function pLoadPolicy() {
  try {
    fRenderPolicy(await pApi('GET', 'agentPolicy'));
  } catch (oError) {
    $('policy-state').textContent = oError.message;
  }
}

async function pSavePolicy(sLicense) {
  try {
    fRenderPolicy(await pApi('PUT', 'agentPolicy', { license: sLicense }));
    $('policy-license').value = '';
    oNotify.success(sLicense ? 'Ключ лицензии сохранён' : 'Ключ лицензии убран — демо-режим');
  } catch (oError) {
    oNotify.error(oError.message);
  }
}

// Обмен с сервером политик сейчас — за все ККТ агента через kkt-core.
const O_POLICY_STATUS = { ok: 'разрешение действует', expiring: 'разрешение заканчивается', blocked: 'работа запрещена', none: 'разрешения нет' };

async function pSyncPolicy() {
  const oButton = $('policy-sync');
  const oList = $('policy-sync-result');
  oButton.disabled = true;
  oButton.textContent = 'Синхронизация…';
  try {
    const { devices: aDevices } = await pApi('POST', 'agentPolicySync');
    oList.replaceChildren(...(aDevices.length ? aDevices : [null]).map((o) => {
      const oItem = document.createElement('li');
      if (!o) {
        oItem.textContent = 'Нет подключённых ККТ, работающих через разрешение сервера политик';
        return oItem;
      }
      const sName = o.name || `ККТ ${o.id}`;
      if (o.error) {
        oItem.textContent = `${sName}: ${o.error}`;
        oItem.className = 'error';
        return oItem;
      }
      const sWhen = o.leaseAt ? `, получено ${new Date(o.leaseAt).toLocaleString('ru')}` : '';
      oItem.textContent = `${sName}: ${O_POLICY_STATUS[o.status] || o.status}${o.fresh ? sWhen : ' — сервер не ответил, действует прежнее' + sWhen}${o.text ? `. ${o.text}` : ''}`;
      if (o.status !== 'ok' || !o.fresh) oItem.className = o.status === 'ok' ? 'warn' : 'error';
      return oItem;
    }));
    oList.hidden = false;
    const bAllFresh = aDevices.length && aDevices.every((o) => o.fresh);
    if (bAllFresh) oNotify.success('Разрешение обновлено');
    else if (aDevices.length) oNotify.error('Разрешение обновлено не у всех ККТ — подробности под кнопкой');
  } catch (oError) {
    oNotify.error(oError.message);
  } finally {
    oButton.disabled = false;
    oButton.textContent = 'Синхронизировать';
  }
}

function fInitPolicy() {
  $('policy-sync').addEventListener('click', pSyncPolicy);
  $('policy-form').addEventListener('submit', (oEvent) => {
    oEvent.preventDefault();
    const sLicense = $('policy-license').value.trim();
    if (!sLicense) return oNotify.error('Вставьте ключ лицензии из личного кабинета');
    pSavePolicy(sLicense);
  });
  $('policy-clear').addEventListener('click', () => pSavePolicy(''));
  pLoadPolicy();
}

function fInitKassaUrl() {
  $('kassa-url').textContent = sKassaUrl('');
  $('kassa-host').textContent = location.hostname;
  $('piot-kassa-url').textContent = `${location.origin}/piot`;
  $('piot-copy').addEventListener('click', () => pCopy($('piot-kassa-url')));
  $('copy-url').addEventListener('click', () => pCopy($('kassa-url')));
}

async function pStart() {
  fInitTabs();
  fInitKassaUrl();
  fInitPolicy();
  $('add-device').addEventListener('click', () => fOpenDeviceDialog(null).catch((oError) => oNotify.error(oError.message)));
  $('device-form').addEventListener('submit', pSaveDevice);
  $('device-form').elements.vendor.addEventListener('change', () => { bChannelTouched = true; fRenderChannels(true); });
  $('device-form').elements.com.addEventListener('change', fShowPortFields);
  $('find-again').addEventListener('click', () => pFindKkt());
  $('device-cancel').addEventListener('click', () => $('device-dialog').close());
  $('settings-form').addEventListener('submit', pSaveSettings);
  $('update-check').addEventListener('click', (oEvent) => pUpdateAction({ action: 'check' }, oEvent.currentTarget));
  $('update-install').addEventListener('click', (oEvent) => pUpdateAction({ action: 'install' }, oEvent.currentTarget));
  $('update-auto').addEventListener('change', (oEvent) => pUpdateAction({ action: 'auto', auto: oEvent.currentTarget.checked }));
  $('https-issue').addEventListener('click', (oEvent) => pHttpsAction('issue', oEvent.currentTarget));
  $('https-renew').addEventListener('click', async (oEvent) => {
    const oButton = oEvent.currentTarget;
    if (await pConfirm('Перевыпустить сертификат? Новому сертификату на кассовых ПК придётся доверять заново.', 'Перевыпустить')) {
      pHttpsAction('issue', oButton);
    }
  });
  $('https-disable').addEventListener('click', (oEvent) => pHttpsAction('disable', oEvent.currentTarget));
  $('https-copy').addEventListener('click', () => pCopy($('https-url')));
  $('users-form').addEventListener('submit', pSaveUser);
  $('piot-form').addEventListener('submit', pSavePiot);
  $('piot-check').addEventListener('click', (oEvent) => pCheckPiot(oEvent.currentTarget));
  $('piot-trust').addEventListener('click', (oEvent) => pTrustPiot(oEvent.currentTarget));
  $('esm-device').addEventListener('change', () => pLoadEsm());
  $('esm-refresh').addEventListener('click', (oEvent) => pLoadEsm(oEvent.currentTarget));
  $('esm-shift-form').addEventListener('submit', (oEvent) => oEvent.preventDefault());
  for (const [sId, sAction, sDone] of [['esm-open', 'openShift', 'Смена открыта'], ['esm-close', 'closeShift', 'Смена закрыта'],
    ['esm-reopen', 'reopenShift', 'Смена переоткрыта']]) {
    $(sId).addEventListener('click', (oEvent) => pEsmAction(oEvent.currentTarget, { action: sAction, operator: $('esm-operator').value.trim() }, sDone));
  }
  $('esm-register').addEventListener('click', (oEvent) => pEsmAction(oEvent.currentTarget, { action: 'register' }, 'ТС ПИоТ зарегистрирован'));
  $('esm-use-piot').addEventListener('click', async (oEvent) => {
    const oButton = oEvent.currentTarget;
    fButtonBusy(oButton, true);
    try {
      // Адрес по умолчанию храним пустым: так он следует за умолчанием агента.
      const oPiot = await pApi('GET', 'agentPiot');
      fRenderPiot(await pApi('PUT', 'agentPiot', { url: sEsmPiotUrl === oPiot.defaultUrl ? '' : sEsmPiotUrl }));
      oNotify.success(`Коды проверяются через ${sEsmPiotUrl}`);
      await pLoadEsm();
    } catch (oError) {
      oNotify.error(oError.message);
    } finally {
      fButtonBusy(oButton, false);
    }
  });
  $('esm-lm-form').addEventListener('submit', (oEvent) => {
    oEvent.preventDefault();
    pEsmAction(oEvent.submitter ?? oEvent.currentTarget.querySelector('button'),
      { action: 'lm', login: $('esm-lm-login').value.trim(), password: $('esm-lm-password').value }, 'Учётная запись ЛМ ЧЗ сохранена');
  });
  $('pinst-refresh').addEventListener('click', (oEvent) => pLoadPinst(oEvent.currentTarget));
  $('pinst-pack').addEventListener('change', () => { bPinstPicked = true; pLoadPinst(); });
  $('pinst-run').addEventListener('click', (oEvent) => pPinstRun(oEvent.currentTarget));
  $('pinst-upload').addEventListener('click', () => $('pinst-file').click());
  $('pinst-file').addEventListener('change', (oEvent) => pPinstFile(oEvent.currentTarget));
  $('pinst-copy').addEventListener('click', () => pCopy($('pinst-command')));
  $('pinst-terminal').addEventListener('click', (oEvent) => pPinstTerminal(oEvent.currentTarget));
  $('pinst-lm-compat').addEventListener('click', (oEvent) => pPinstTerminal(oEvent.currentTarget, true));
  $('pinst-lm-copy').addEventListener('click', () => pCopy($('pinst-lm-command')));
  $('wiz').addEventListener('click', (oEvent) => {
    const oHead = oEvent.target.closest('.wiz-head');
    if (oHead && !oHead.disabled) fWizardToggle(oHead);
  });
  $('wiz-kkt-find').addEventListener('click', () => pWizardFindKkt());
  $('wiz-kkt-add').addEventListener('click', (oEvent) => pWizardAddKkt(oEvent.currentTarget));
  $('wiz-vendor').addEventListener('change', (oEvent) => fPickWizardVendor(oEvent.currentTarget.value));
  $('pinst-consent').addEventListener('change', () => oPinst && fRenderPinst(oPinst));
  $('pinst-license-show').addEventListener('click', (oEvent) => { oEvent.preventDefault(); pShowLicense(); });
  $('device-form').elements.vendor.replaceChildren(...A_KKT_VENDORS.map((o) => new Option(o.name, o.id)));
  $('wiz-kkt-other').addEventListener('click', () => fOpenDeviceDialog(null, sWizVendor()).catch((oError) => oNotify.error(oError.message)));
  $('notify').addEventListener('mouseenter', fNotifyPause);
  $('notify').addEventListener('mouseleave', () => { if (aNotifyQueue.length) fNotifyResume(); });
  $('restart-button').addEventListener('click', (oEvent) => pRestart(oEvent.currentTarget));
  $('service-button').addEventListener('click', (oEvent) => pServiceAction(oServerInfo?.stopped ? 'start' : 'stop', oEvent.currentTarget));

  try {
    oMapping = await pApi('GET', 'utils/mapping');
    await pLoadServerInfo();
    // Режим установки ТС ПИоТ: агент без драйверов и ККТ — только ход установки.
    if (oServerInfo.piotInstalling) {
      fShowTab('piot');
      bPinstWasRunning = true;
      await pLoadPinst();
      return;
    }
    // Остановленная служба отвечает только о себе, учётках и HTTPS.
    if (oServerInfo.stopped) {
      fShowTab('access');
      await Promise.all([pLoadHttps(), pLoadUsers()]);
      return;
    }
    await Promise.all([pRefreshDevices(), pLoadSettings(), pLoadHttps(), pLoadUpdate(), pLoadUsers(), pLoadPiot()]);
    pLoadEsm();
    pLoadPinst();
  } catch (oError) {
    oNotify.error(oError.message);
  }

  // Состояние ККТ меняется и без этой страницы (касса, перезапуск ККТ) —
  // перечитываем. Пока открыт диалог — нет: список под ним не нужен.
  setInterval(() => {
    if (document.hidden || $('device-dialog').open || $('confirm-dialog').open) return;
    pRefreshDevices().catch(() => {});
  }, N_REFRESH_MS);
}

pStart();
