// ККТ и её очередь заданий — по образцу «АТОЛ. Web Requests».
//
// Поведение снято с настоящего Web Requests 1.0.4.0 (29.09.2026), а не только
// из спецификации: касса (тип подключения «Атол Сервер», pAtolWebSender в
// apps/app/src/modules/kkt.js) уже работает с ним, и агент должен отвечать так
// же, чтобы она работала с ним без правок:
//   — задание: { uuid, request: [задачи] }; задачи выполняются по порядку;
//   — у каждой задачи статус: wait → inProgress → ready | error; после первой
//     ошибки остальные задачи задания — interrupted, код 502; у error и
//     interrupted result: null, как у ready без результата (снято 29.10.2026);
//   — повторный uuid — 409; неизвестный — 404; отменить можно только
//     ждущее задание, иначе 409;
//   — выполненные задания хранятся deleteRequestsAfter минут (43200 = 30
//     суток; настройка /settings, единицы — по спецификации 1.0.4.0).
//
// Все обращения к драйверу одной ККТ идут по одному: дескриптор драйвера не
// рассчитан на параллельные вызовы. Очередь и синхронные запросы (/operations)
// выстраиваются в одну цепочку (pChain).

import { bDebugOn } from './debug.js';
import { oCreateHandle } from './driver.js';
import { bCoreModel, oCreateCoreHandle } from './core.js';

/** Общие настройки очередей; меняет settings.js по PUT /settings. */
export const oQueueOptions = { nKeepMinutes: 43200, bBlockOnPrintErrors: true, nRecoverMs: 3000, nReconnectMs: 5000, nWaitLimitSec: 120, nOpenLimitMs: 180e3 };

// ——— Блокировка очереди (как у Web Requests, спецификация 1.0.4.0) ———
//
// Фискальная задача оборвалась на связи или обмене с ФН — неизвестно, закрылся
// ли документ в ФН. Повторить нельзя (выйдет второй чек), считать ошибкой тоже
// (касса пробьёт чек заново). Задача получает статус blocked, очередь встаёт
// (isBlocked, blockReason, blockedUUID), и агент раз в nRecoverMs пробует
// узнать исход: номер последнего ФД (getFnStatus) до задачи запоминается, после
// восстановления связи номер вырос — документ закрылся (ready, с допечаткой
// continuePrint), не вырос — не закрылся (error, остальные — interrupted).
// Потом очередь идёт дальше.
//
// Бумага (blockQueueOnPrintErrors): документ закрылся, но не допечатался
// (warnings.notPrinted) или задача упала на бумаге / крышке / принтере —
// очередь стоит, пока бумагу не вставят; затем continuePrint и дальше. Без
// настройки — как раньше: ошибка остаётся в результате задачи.

// Задачи, которые формируют фискальный документ.
const S_FISCAL_TASKS = new Set([
  'sell', 'sellReturn', 'buy', 'buyReturn',
  'sellCorrection', 'sellReturnCorrection', 'buyCorrection', 'buyReturnCorrection',
  'openShift', 'closeShift', 'reportOfdExchangeStatus',
  'registration', 'changeRegistrationParameters', 'closeArchive', 'fnChange',
]);
// Коды ошибок драйвера (приложение «Список кодов ошибок» документации ДТО 10).
const S_CONNECTION_ERRORS = new Set([1, 2, 3, 4, 241]); // нет связи, порт, соединение потеряно
const S_FN_ERRORS = new Set([115, 116, 159, 166, 177]); // обмен с ФН, ФН не найден, закрытие чека прервано
const S_PAPER_ERRORS = new Set([44, 45, 46, 114]); // нет бумаги, крышка, принтер, перегрев
const N_CONNECTION_DISABLED = 1;
const N_CONNECTION_LOST = 241;

function sBlockReason(nCode) {
  if (S_CONNECTION_ERRORS.has(nCode)) return 'connectionError';
  if (S_FN_ERRORS.has(nCode)) return 'fnError';
  if (S_PAPER_ERRORS.has(nCode)) return 'paperError';
  return '';
}

// Настройки ККТ по умолчанию — как отдаёт /utils/deviceParametersStruct у
// Web Requests 1.0.4.0. otherSettings агент хранит и отдаёт, но пока не
// применяет (скрипты ДТО, инверсия денежного ящика, доп. строки документа).
export const O_DEFAULT_CONNECTION = {
  model: 500, accessPassword: '', userPassword: '', port: 'usb', com: '1', baudRate: 1200,
  ipAddress: '', ipPort: 0, mac: '', ofdChannel: 'auto', usbDevice: 'auto',
  // Своё поле агента: адрес ККТ для драйвера Посцентра (port 'driver'), как в
  // «Тесте драйвера» — tcp://192.168.137.111:7778?timeout=15000&protocol=v1.
  driverUri: '',
};
export const O_DEFAULT_OTHER = {
  useGlobalScriptsSettings: true, scriptsPath: '',
  useGlobalInvertCashDrawerStatusFlag: true, invertCashDrawerStatus: false,
  useGlobalAdditionalHeaderLines: true, additionalHeaderLines: '',
  useGlobalAdditionalFooterLines: true, additionalFooterLines: '',
};

const O_ERR_OK = { code: 0, description: 'Ошибок нет' };
const O_ERR_INTERRUPTED = { code: 502, description: 'Выполнение прервано из-за предыдущих ошибок' };
const O_ERR_CANCELED = { code: 503, description: 'Задание отменено' };
const O_ERR_EXPIRED = { code: 503, description: 'Задание отменено: слишком долго ждало очереди' };

/** Ошибка с HTTP-кодом ответа — её отдаёт сервер как { error: { code: 505, description } }. */
export class AgentError extends Error {
  constructor(nHttp, sMessage) {
    super(sMessage);
    this.nHttp = nHttp;
  }
}

// Канал связи в формате Web Requests → константа драйвера (LIBFPTR_PORT_*).
// У Web Requests сеть — tcp; tcpip принимается по старой памяти агента.
const O_PORTS = { com: 0, usb: 1, tcp: 2, tcpip: 2, bluetooth: 3 };
// Канал обмена с ОФД → LIBFPTR_OFD_CHANNEL_*. Web Requests знает только none и
// auto; usb и proto — значения драйвера, на случай ручной правки.
const O_OFD_CHANNELS = { none: 0, usb: 1, proto: 2, auto: 2 };

/**
 * Настройки подключения в формате Web Requests (как их хранит и отдаёт
 * /devices) → настройки драйвера. Формат Web Requests оставлен ради того,
 * чтобы настройки можно было переносить между ним и агентом как есть.
 */
export function oDriverSettings(oConn = {}) {
  const sPort = oConn.port || 'usb';
  // ККТ через kkt-core: COM-порт (USB VCOM, PPP или RS-232), Штрих-М — ещё
  // сеть USB (RNDIS). Драйвер Атола их не открывает — настройки не для него.
  if (bCoreModel(oConn.model)) {
    if (sPort === 'com' || (['rndis', 'driver'].includes(sPort) && String(oConn.model) === 'shtrih')) return null;
    throw new AgentError(400, String(oConn.model) === 'shtrih' ? 'Штрих-М подключается по COM-порту, сети USB (RNDIS) или через драйвер Посцентра' : 'Эта модель подключается только по COM-порту');
  }
  if (!(sPort in O_PORTS)) throw new AgentError(400, `Неизвестный тип подключения: ${sPort}`);
  const oSettings = {
    Model: oConn.model ?? 500,
    Port: O_PORTS[sPort],
    AccessPassword: oConn.accessPassword || '',
    UserPassword: oConn.userPassword || '',
  };
  if (oConn.ofdChannel && oConn.ofdChannel in O_OFD_CHANNELS) oSettings.OfdChannel = O_OFD_CHANNELS[oConn.ofdChannel];
  if (sPort === 'com') Object.assign(oSettings, { ComFile: String(oConn.com ?? ''), BaudRate: oConn.baudRate || 115200 });
  if (sPort === 'usb') oSettings.UsbDevicePath = oConn.usbDevice || 'auto';
  if (O_PORTS[sPort] === O_PORTS.tcp) Object.assign(oSettings, { IPAddress: oConn.ipAddress || '', IPPort: oConn.ipPort || 5555 });
  if (sPort === 'bluetooth') oSettings.MACAddress = oConn.mac || '';
  return oSettings;
}

/** Ошибка драйвера → { code, description } как в результатах Web Requests. */
function oTaskError(oError) {
  return {
    code: typeof oError.code === 'number' ? oError.code : 500,
    description: oError.description || oError.message || String(oError),
  };
}

export class Device {
  constructor(oDesc) {
    this.id = String(oDesc.id);
    this.name = oDesc.name || `ККТ ${this.id}`;
    this.connectionSettings = { ...O_DEFAULT_CONNECTION, ...oDesc.connectionSettings };
    this.otherSettings = { ...O_DEFAULT_OTHER, ...oDesc.otherSettings };
    this.isDefault = Boolean(oDesc.isDefault);
    // Хотят ли ККТ подключённой: переживает перезапуск агента. Подключена ли
    // она на самом деле — oHandle.
    this.bWantActive = Boolean(oDesc.isActive);
    this.oHandle = null;
    this.sLastError = null;

    this.mRequests = new Map();
    this.aWaiting = [];
    this.nNumber = 0;
    this.bPumping = false;
    this.pChain = Promise.resolve();
    // Блокировка очереди: { sReason, sUuid, nTask, nFdBefore, oError } или null.
    this.oBlock = null;
    this.nRecoverTimer = 0;
    this.bReopen = false; // дескриптор закрыт после обрыва, новый ещё не открылся
    this.nReconnectTimer = 0;
    this.nRelinkTimer = 0;
    this.bSwitching = false; // меняется связь Штриха: задания ждут, а не отказ
    this.fLog = null; // журнал агента: о подключении после повторов (registry.js)
  }

  /** Описание для /devices и для файла devices.json. */
  oDescribe() {
    return {
      id: this.id,
      name: this.name,
      connectionSettings: this.connectionSettings,
      otherSettings: this.otherSettings,
      // Смена связи Штриха (pShtrihMode) открывает ККТ заново — она подключена.
      isActive: Boolean(this.oHandle) || this.bSwitching,
      isDefault: this.isDefault,
      // У Web Requests: isLock — очередь заблокирована сбоем, hasLicense —
      // в ККТ есть лицензия на Web Requests. Агенту лицензия не нужна.
      isLock: this.oBlockInfo().isBlocked,
      hasLicense: true,
      // Ошибка последнего подключения: у Web Requests такого поля нет, а
      // кассиру без него не понять, почему ККТ «не активна».
      lastError: this.sLastError,
      // Идёт подключение (драйвер открывает ККТ) — страница агента рисует полосу.
      isConnecting: Boolean(this.bOpening) && !this.oHandle,
      // ККТ хотят подключённой: не подключена — сервер ищет её в фоне, пока
      // её не отключат (страница: «Жду ККТ…» и «Отключить»).
      isWanted: this.bWantActive,
    };
  }

  /** Выполнить fTask после всех предыдущих обращений к этой ККТ. */
  pSerial(fTask) {
    const pRun = this.pChain.then(fTask, fTask);
    this.pChain = pRun.catch(() => {});
    return pRun;
  }

  /**
   * Открыть ККТ: Атол — драйвером ДТО 10 (driver.js), Штрих-М — kkt-core
   * (core.js). Не открылась — дескриптор закрыт, ошибка наружу.
   */
  async pOpenHandle() {
    const bCore = bCoreModel(this.connectionSettings.model);
    const oHandle = bCore ? oCreateCoreHandle() : oCreateHandle();
    try {
      // kkt-core сообщает об обрыве связи сам — тогда переподключаем, не
      // дожидаясь задания (драйвер Атола восстанавливает связь сам).
      if (bCore) oHandle.fOnLost = () => this.fScheduleRelink();
      // Подключение — не дольше nOpenLimitMs: зависшее открытие (виртуальный
      // порт без второй стороны, 28.11.2026) держало цепочку ККТ, и с ней —
      // отключение ККТ и остановку агента. Открылась позже — закрываем.
      const pOpen = Promise.resolve(oHandle.fOpen(bCore ? this.connectionSettings : oDriverSettings(this.connectionSettings)));
      let nTimer;
      await Promise.race([pOpen, new Promise((_, fReject) => {
        nTimer = setTimeout(() => {
          pOpen.then(() => { try { oHandle.fClose(); } catch { /* уже закрыт */ } }, () => {});
          fReject(Object.assign(new Error(`ККТ не подключилась за ${Math.round(oQueueOptions.nOpenLimitMs / 1000)} с — проверьте, что она включена и порт указан верно`), { code: 2 }));
        }, oQueueOptions.nOpenLimitMs);
        nTimer.unref?.();
      })]).finally(() => clearTimeout(nTimer));
    } catch (oError) {
      try { oHandle.fClose(); } catch { /* не открылась — закрывать нечего */ }
      throw oError;
    }
    return oHandle;
  }

  /**
   * Подключить ККТ: открыть драйвер с её настройками и запустить очередь.
   * Просьба подключить — это и просьба искать ККТ: не открылась сейчас
   * (выключена, порт другой) — сервер пробует снова каждые nReconnectMs, пока
   * не выйдет или ККТ не отключат (pDeactivate). Отключённую не ищет вовсе —
   * ни по таймеру, ни по заданию кассы.
   */
  pActivate() {
    this.bWantActive = true;
    return this.pSerial(async () => {
      if (this.oHandle || !this.bWantActive) return;
      let oHandle;
      this.bOpening = true;
      try {
        oHandle = await this.pOpenHandle();
      } catch (oError) {
        this.bOpening = false;
        this.sLastError = oTaskError(oError).description;
        this.fScheduleReconnect();
        throw new AgentError(409, `ККТ [${this.id}] не подключилась: ${this.sLastError}. Сервер будет пробовать снова, пока её не отключат`);
      }
      this.bOpening = false;
      // Пока открывалась, ККТ отключили — не держим.
      if (!this.bWantActive) {
        try { oHandle.fClose(); } catch { /* уже закрыт */ }
        return;
      }
      this.oHandle = oHandle;
      this.sLastError = null;
    }).then(() => {
      if (this.oBlock) this.fScheduleRecover();
      this.fPump();
    });
  }

  // ККТ хотят подключённой, а она не подключилась — была выключена, когда
  // агент запускался. Пробуем снова, пока не выйдет или её не отключат руками:
  // иначе касса до перезапуска агента получала бы «ККТ не подключена», хотя
  // ККТ давно включили. Выключение ККТ на ходу драйвер переживает сам
  // (USB проверено на АТОЛ 30Ф: задание ждёт и выполняется после включения).
  fScheduleReconnect() {
    if (this.nReconnectTimer || this.oHandle || !this.bWantActive) return;
    this.nReconnectTimer = setTimeout(() => {
      this.nReconnectTimer = 0;
      this.pReconnect();
    }, oQueueOptions.nReconnectMs);
    this.nReconnectTimer.unref?.();
  }

  // Связь с ККТ через kkt-core оборвалась (ККТ перезагрузилась, PPP закрыт):
  // открыть заново запросом состояния — pProbe переоткрывает по коду 241. Не
  // вышло — снова через nReconnectMs, пока ККТ подключена.
  fScheduleRelink(nDelayMs = 1000) {
    if (this.nRelinkTimer || !this.oHandle) return;
    this.nRelinkTimer = setTimeout(() => {
      this.nRelinkTimer = 0;
      if (!this.oHandle) return;
      this.pSerial(() => this.pProbe({ type: 'getDeviceStatus' })).then(
        () => this.fLog?.(`ККТ [${this.id}] ${this.name}: связь восстановлена`),
        () => this.fScheduleRelink(oQueueOptions.nReconnectMs),
      );
    }, nDelayMs);
    this.nRelinkTimer.unref?.();
  }

  /** Попытка подключить ККТ, которую хотят подключённой. Не бросает. */
  pReconnect() {
    if (this.oHandle || !this.bWantActive) return Promise.resolve();
    return this.pActivate().then(
      () => this.fLog?.(`ККТ [${this.id}] ${this.name}: подключена`),
      () => { /* причина — в sLastError; следующая попытка уже назначена */ },
    );
  }

  /** Отключить ККТ: дождаться текущей задачи и закрыть драйвер. Очередь ждёт. */
  pDeactivate() {
    this.bWantActive = false;
    clearTimeout(this.nReconnectTimer);
    this.nReconnectTimer = 0;
    clearTimeout(this.nRelinkTimer);
    this.nRelinkTimer = 0;
    return this.pSerial(() => {
      if (!this.oHandle) return;
      if (!this.bReopen) this.oHandle.fClose(); // при bReopen он уже закрыт
      this.oHandle = null;
      this.bReopen = false;
      // Блокировка остаётся: исход задачи всё ещё неизвестен. Снимать её
      // продолжат после подключения (pActivate).
      clearTimeout(this.nRecoverTimer);
      this.nRecoverTimer = 0;
    });
  }

  /** Поставить задание в очередь. */
  oAddRequest(sUuid, aTasks) {
    if (!sUuid || typeof sUuid !== 'string') throw new AgentError(400, "Поле 'uuid' не задано");
    if (!Array.isArray(aTasks) || !aTasks.length) throw new AgentError(400, "Поле 'request' не задано или пустое");
    if (this.mRequests.has(sUuid)) {
      throw new AgentError(409, `Не удалось добавить задание с UUID [${sUuid}], задание с таким UUID уже есть`);
    }
    // Не подключённой ККТ задание не принимаем: касса ждала бы результата,
    // который не придёт, пока кто-то не подключит ККТ руками.
    if (!this.oHandle && !this.bSwitching) {
      throw new AgentError(409, `ККТ [${this.id}] не подключена${this.sLastError ? ': ' + this.sLastError : ''}`);
    }
    this.nNumber += 1;
    this.mRequests.set(sUuid, {
      sUuid,
      aTasks,
      aResults: aTasks.map(() => ({ error: O_ERR_OK, status: 'wait' })),
      sState: 'wait',
      nNext: 0, // с какой задачи продолжать: после блокировки задание продолжается, а не начинается заново
      nDoneAt: 0,
      nAddedAt: Date.now(),
    });
    this.aWaiting.push(sUuid);
    this.fPump();
    return { number: this.nNumber, uuid: sUuid, ...this.oBlockInfo() };
  }

  oGetRequest(sUuid) {
    this.fForgetOld();
    const oRequest = this.mRequests.get(sUuid);
    if (!oRequest) throw new AgentError(404, `Задание с UUID [${sUuid}] для устройства [${this.id}] не найдено`);
    return { results: oRequest.aResults };
  }

  fCancelRequest(sUuid) {
    const oRequest = this.mRequests.get(sUuid);
    if (!oRequest) throw new AgentError(404, `Задание с UUID [${sUuid}] для устройства [${this.id}] не найдено`);
    if (oRequest.sState !== 'wait') {
      throw new AgentError(409, `Задание с UUID [${sUuid}] для устройства [${this.id}] нельзя отменить (выполнено, выполняется или уже отменено)`);
    }
    this.aWaiting = this.aWaiting.filter((s) => s !== sUuid);
    oRequest.sState = 'canceled';
    oRequest.nDoneAt = Date.now();
    oRequest.aResults = oRequest.aTasks.map(() => ({ error: O_ERR_CANCELED, status: 'canceled' }));
  }

  oQueueStatus() {
    this.fForgetOld();
    let nReady = 0;
    let nCanceled = 0;
    for (const oRequest of this.mRequests.values()) {
      if (oRequest.sState === 'done') nReady += 1;
      if (oRequest.sState === 'canceled') nCanceled += 1;
    }
    // number — незавершённые задания: ждущие и то, на котором встала очередь.
    const nNumber = this.aWaiting.length + (this.oBlock ? 1 : 0);
    return { number: nNumber, ready: nReady, canceled: nCanceled, ...this.oBlockInfo() };
  }

  oBlockInfo() {
    if (!this.oBlock) return { isBlocked: false, blockedUUID: '', blockReason: '' };
    return { isBlocked: true, blockedUUID: this.oBlock.oRequest.sUuid, blockReason: this.oBlock.sReason };
  }

  /** Синхронный запрос в обход очереди (/operations), но после текущей задачи. */
  pOperation(oTask) {
    if (!this.oHandle) throw new AgentError(409, `ККТ [${this.id}] не подключена`);
    return this.pSerial(() => this.pProbe(oTask)).catch((oError) => {
      throw new AgentError(400, oTaskError(oError).description);
    });
  }

  /**
   * Штрих-М (Посцентр): режим USB — обычный (VCOM, протокол Штриха) или для
   * маркировки (PPP «клиент через USB» + SOCKS5: ККТ сама ходит в ОФД, ОИСМ и
   * ОКП через агента). Поле PPP ККТ применяет сразу — порт тут же говорит
   * другим протоколом, поэтому после записи ККТ открывается заново; SOCKS —
   * после перезагрузки: её агент делает сам, уже по новой связи (FE F3).
   * Ответ — режим после переключения ({ usb, ppp, socks }).
   */
  pShtrihMode(bSet, bMarking) {
    if (String(this.connectionSettings.model) !== 'shtrih') throw new AgentError(400, 'Режим USB — только у Штриха-М');
    if (!this.oHandle) throw new AgentError(409, `ККТ [${this.id}] не подключена`);
    if (!bSet) return this.pSerial(async () => (await this.pProbe({ type: 'getShtrihUsbMode' }))?.shtrihUsbMode ?? {});
    this.bSwitching = true;
    return this.pSerial(() => this.pSwitchShtrih(bMarking)).finally(() => {
      this.bSwitching = false;
      this.fPump(); // задания, что пришли за время смены
    });
  }

  /** Сама смена связи Штриха — в цепочке обращений к ККТ (pShtrihMode). */
  async pSwitchShtrih(bMarking) {
    const pGet = async () => (await this.pProbe({ type: 'getShtrihUsbMode' }))?.shtrihUsbMode ?? {};
    const oMode = await pGet();
    if (oMode.usb === 'rndis') throw new AgentError(409, 'ККТ в режиме сетевой карты USB (RNDIS) — канал меняется в «Настроить»');
    if (bMarking ? oMode.ppp === 3 && oMode.socks : oMode.ppp === 0) return oMode;
    const fSay = (s) => this.fLog?.(`ККТ [${this.id}] ${this.name}: ${s}`);

    if (!bMarking) {
      await this.oHandle.pProcess({ type: 'setShtrihUsbMode', shtrihUsbMode: { socks: false, ppp: 0 } });
      fSay('связь — только USB (VCOM), без сети');
      // Порт говорит новым протоколом не сразу (стенд: обычный — через пару секунд).
      await this.pReopenHandle(4000, 30e3);
      return pGet();
    }

    // Включить PPP. Задача PPP прошивки стартует только при загрузке: у ККТ,
    // загруженной с PPP, поле действует сразу, у загруженной без него — порт
    // молчит до перезагрузки, а перезагрузить командой уже нельзя (порт не
    // говорит ни так, ни так; стенд, 20.11.2026). Поэтому — сторожевой таймер
    // интерфейса на 1 минуту: ККТ, не дождавшись обмена, перезагрузится сама
    // и поднимется с PPP. Потом таймер — как был.
    const bWasPpp = oMode.ppp === 3;
    const nWatchdog = oMode.watchdog ?? 0;
    await this.oHandle.pProcess({ type: 'setShtrihUsbMode', shtrihUsbMode: bWasPpp ? { socks: true } : { watchdog: 1, socks: true, ppp: 3 } });
    fSay('связь — через этот компьютер (USB PPP, SOCKS)');
    let bRebooted = false;
    if (!bWasPpp) {
      try {
        await this.pReopenHandle(4000, 15e3);
      } catch {
        fSay('ждёт перезагрузки по сторожевому таймеру (до двух минут)');
        await this.pReopenHandle(0, 150e3);
        bRebooted = true;
      }
      if (nWatchdog !== 1) await this.oHandle.pProcess({ type: 'setShtrihUsbMode', shtrihUsbMode: { watchdog: nWatchdog } });
    }
    // SOCKS ККТ читает при загрузке: не было его до неё — перезагрузить (по PPP можно).
    if (!oMode.socks && !bRebooted) {
      await this.oHandle.pProcess({ type: 'rebootDevice' }).catch(() => {});
      fSay('перезагрузка — включить SOCKS');
      await this.pReopenHandle(10e3, 60e3);
    }
    return pGet();
  }

  /** Закрыть ККТ и открыть снова: подождать nWaitMs, пробовать до nTotalMs. */
  async pReopenHandle(nWaitMs, nTotalMs) {
    try { this.oHandle?.fClose(); } catch { /* уже закрыт */ }
    this.oHandle = null;
    const nUntil = Date.now() + nTotalMs;
    await new Promise((f) => setTimeout(f, nWaitMs));
    for (;;) {
      try {
        this.oHandle = await this.pOpenHandle();
        this.bReopen = false;
        return;
      } catch (oError) {
        if (Date.now() > nUntil) {
          this.sLastError = oTaskError(oError).description;
          this.fScheduleReconnect();
          throw new AgentError(409, `ККТ [${this.id}] не ответила после смены режима: ${this.sLastError}`);
        }
        await new Promise((f) => setTimeout(f, 2000));
      }
    }
  }

  /** Выполнять задания, пока есть ждущие, ККТ подключена и очередь не стоит. */
  fPump() {
    if (this.bPumping || !this.oHandle || this.oBlock || !this.aWaiting.length) return;
    this.bPumping = true;
    const sUuid = this.aWaiting.shift();
    this.pSerial(() => this.pRun(this.mRequests.get(sUuid))).finally(() => {
      this.bPumping = false;
      this.fPump();
    });
  }

  async pRun(oRequest) {
    // ККТ успели отключить (или очередь встала), пока задание стояло в
    // цепочке: вернуть его в начало очереди — выполнится позже.
    if (!this.oHandle || this.oBlock) {
      this.aWaiting.unshift(oRequest.sUuid);
      return;
    }
    if (this.bExpired(oRequest)) return this.fExpire(oRequest);
    oRequest.sState = 'inProgress';
    const fDebug = (sText) => { if (bDebugOn()) this.fLog?.(`ККТ [${this.id}] [отладка]: ${sText}`); };
    fDebug(`задание ${oRequest.sUuid} — начато, ждало ${Date.now() - oRequest.nAddedAt} мс`);
    for (let n = oRequest.nNext; n < oRequest.aTasks.length; n += 1) {
      const oTask = oRequest.aTasks[n];
      const bFiscal = S_FISCAL_TASKS.has(oTask?.type);
      let nFdBefore = null;
      oRequest.aResults[n] = { error: O_ERR_OK, status: 'inProgress' };
      try {
        // Номер последнего ФД до задачи: по нему после сбоя видно, закрылся ли документ.
        if (bFiscal) nFdBefore = await this.pFdNumber();
        const nAt = Date.now();
        const vResult = await this.oHandle.pProcess(oTask);
        fDebug(`${oTask?.type} — ${Date.now() - nAt} мс`);
        oRequest.aResults[n] = { error: O_ERR_OK, status: 'ready', result: vResult ?? null };
        if (oQueueOptions.bBlockOnPrintErrors && vResult?.warnings?.notPrinted) {
          return this.fBlock({ sReason: 'paperError', oRequest, nTask: n, nFdBefore: null, oError: null });
        }
      } catch (oError) {
        const oTaskErr = oTaskError(oError);
        // Ошибка задания — в журнал всегда (предупреждение уходит и на сервер, remote-log.js).
        this.fLog?.(`ККТ [${this.id}] ${this.name}: ${oTask?.type} — ошибка ${oTaskErr.code} ${oTaskErr.description}`, 'warn');
        const sReason = sBlockReason(oTaskErr.code);
        // Исход неизвестен, только если фискальная задача успела начаться
        // (номер ФД до неё прочитан) и оборвалась на связи, ФН или бумаге.
        const bUnknown = bFiscal && nFdBefore !== null && sReason
          && (sReason !== 'paperError' || oQueueOptions.bBlockOnPrintErrors);
        if (bUnknown) {
          oRequest.aResults[n] = { error: oTaskErr, status: 'blocked' };
          return this.fBlock({ sReason, oRequest, nTask: n, nFdBefore, oError: oTaskErr });
        }
        oRequest.aResults[n] = { error: oTaskErr, status: 'error', result: null };
        return this.fFinish(oRequest, n + 1);
      }
    }
    this.fFinish(oRequest, oRequest.aTasks.length);
  }

  // Срок ожидания (cancelWaitingRequestsAfter — настройка агента, у Web
  // Requests её нет). Задание, которое касса бросила — кассир прервал
  // ожидание, закрыл вкладку, касса упала, — иначе выполнилось бы, когда ККТ
  // освободится или её включат, хоть через дни: чек без кассира, который
  // к тому времени пробил его заново. Касса за это время ждать перестаёт
  // точно: вопрос «Прервать?» kkt-core задаёт через ~40 с. Только не начатое:
  // задание, продолженное после блокировки (nNext > 0), доводится до конца.
  bExpired(oRequest) {
    const nLimitMs = oQueueOptions.nWaitLimitSec * 1000;
    return nLimitMs > 0 && oRequest.nNext === 0 && Date.now() - oRequest.nAddedAt > nLimitMs;
  }

  fExpire(oRequest) {
    oRequest.sState = 'canceled';
    oRequest.nDoneAt = Date.now();
    oRequest.aResults = oRequest.aTasks.map(() => ({ error: O_ERR_EXPIRED, status: 'canceled' }));
  }

  /** Задание завершено: задачи с nFrom — interrupted (после ошибки). */
  fFinish(oRequest, nFrom) {
    for (let n = nFrom; n < oRequest.aTasks.length; n += 1) {
      oRequest.aResults[n] = { error: O_ERR_INTERRUPTED, status: 'interrupted', result: null };
    }
    oRequest.sState = 'done';
    oRequest.nDoneAt = Date.now();
  }

  async pFdNumber() {
    const oResult = await this.pProbe({ type: 'getFnStatus' });
    return Number(oResult?.fnStatus?.fiscalDocumentNumber ?? 0);
  }

  fBlock(oBlock) {
    this.oBlock = oBlock;
    oBlock.oRequest.sState = 'blocked';
    this.fScheduleRecover();
  }

  fScheduleRecover() {
    if (this.nRecoverTimer || !this.oBlock || !this.oHandle) return;
    this.nRecoverTimer = setTimeout(() => {
      this.nRecoverTimer = 0;
      this.pSerial(() => this.pRecover()).catch(() => { /* ещё не восстановилось — попробуем снова */ }).finally(() => {
        if (this.oBlock) this.fScheduleRecover();
        else this.fPump();
      });
    }, oQueueOptions.nRecoverMs);
    this.nRecoverTimer.unref?.();
  }

  /**
   * Одна попытка снять блокировку. Бросает, если ККТ ещё недоступна; тогда
   * следующая попытка — через nRecoverMs.
   */
  async pRecover() {
    const oBlock = this.oBlock;
    if (!oBlock || !this.oHandle) return;
    const { oRequest, nTask } = oBlock;
    const oStatus = (await this.pProbe({ type: 'getDeviceStatus' }))?.deviceStatus || {};

    if (oBlock.nFdBefore !== null) {
      const nFdNow = await this.pFdNumber();
      if (nFdNow <= oBlock.nFdBefore) {
        // Документ не закрылся: задача — ошибкой, с которой оборвалась.
        oRequest.aResults[nTask] = { error: oBlock.oError, status: 'error', result: null };
        this.oBlock = null;
        this.fFinish(oRequest, nTask + 1);
        return;
      }
      // Закрылся. Полного результата драйвер уже не вернёт — только номер ФД.
      oRequest.aResults[nTask] = {
        error: O_ERR_OK,
        status: 'ready',
        result: { fiscalParams: { fiscalDocumentNumber: nFdNow }, warnings: { notPrinted: true } },
      };
      oBlock.nFdBefore = null;
    }

    const bPaperOk = oStatus.paperPresent !== false && !oStatus.coverOpened;
    if (bPaperOk) {
      try {
        await this.oHandle.pProcess({ type: 'continuePrint' });
        const oWarnings = oRequest.aResults[nTask].result?.warnings;
        if (oWarnings) oWarnings.notPrinted = false;
      } catch (oError) {
        if (oQueueOptions.bBlockOnPrintErrors) {
          oBlock.sReason = 'paperError';
          throw oError;
        }
      }
    } else if (oQueueOptions.bBlockOnPrintErrors) {
      oBlock.sReason = 'paperError';
      throw new Error(oStatus.coverOpened ? 'Открыта крышка' : 'Нет бумаги');
    }

    // Очередь идёт дальше: задание — с задачи после той, на которой встало.
    this.oBlock = null;
    oRequest.nNext = nTask + 1;
    if (oRequest.nNext >= oRequest.aTasks.length) {
      this.fFinish(oRequest, oRequest.aTasks.length);
    } else {
      oRequest.sState = 'wait';
      this.aWaiting.unshift(oRequest.sUuid);
    }
  }

  /**
   * Задача драйверу с восстановлением соединения: если драйвер уже не
   * пытается сам (соединение не установлено / потеряно) — открыть заново.
   */
  async pProbe(oTask) {
    if (!this.bReopen) {
      try {
        return await this.oHandle.pProcess(oTask);
      } catch (oError) {
        if (oError.code !== N_CONNECTION_DISABLED && oError.code !== N_CONNECTION_LOST) throw oError;
        // Старый дескриптор закрыт; пока новый не откроется, трогать его нельзя.
        this.bReopen = true;
        try { this.oHandle.fClose(); } catch { /* уже закрыт */ }
      }
    }
    const oHandle = await this.pOpenHandle();
    this.oHandle = oHandle;
    this.bReopen = false;
    return oHandle.pProcess(oTask);
  }

  /** Забыть выполненные и отменённые задания старше deleteRequestsAfter. */
  fForgetOld() {
    const nBefore = Date.now() - oQueueOptions.nKeepMinutes * 60000;
    for (const [sUuid, oRequest] of this.mRequests) {
      if (oRequest.nDoneAt && oRequest.nDoneAt < nBefore) this.mRequests.delete(sUuid);
    }
  }
}
