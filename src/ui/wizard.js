// Мастер «ТС ПИоТ ЕСМ АО «ЕСП»» на вкладке «Маркировка»: какие шаги пройдены,
// какой текущий. Только расчёт — без DOM, чтобы проверять тестами
// (test/wizard.test.js); рисует settings.js.
//
// Шаги: архив → установка → ККТ АТОЛ → смена → регистрация ТС ПИоТ → ЛМ ЧЗ →
// проверка кодов через ЕСМ. Состояние каждого — по тому, что есть на деле
// (ЕСМ отвечает, ККТ добавлена, смена открыта…), а не по нажатым кнопкам:
// после перезапуска сервера кассы мастер продолжает с нужного шага сам.

export const A_WIZARD_STEPS = [
  ['pack', 'Архив ЕСМ'],
  ['install', 'Установка'],
  ['kkt', 'ККТ АТОЛ'],
  ['shift', 'Смена'],
  ['register', 'Регистрация ТС ПИоТ'],
  ['lm', 'Локальный модуль «Честного знака»'],
  ['piot', 'Проверка кодов через ЕСМ'],
];

export const bPinstBusy = (o) => Boolean(o?.installing || ['pending', 'running'].includes(o?.job?.state));

/** ККТ АТОЛ: модель — число (как у Web Requests); Штрих и Вики — строкой. */
export const bAtolDevice = (oDevice) => typeof oDevice?.connectionSettings?.model === 'number';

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
 * ККТ АТОЛ { busy, done, found: [] }.
 */
export function aWizardSteps({ oPinst = null, oEsm = null, aDevices = [], sDeviceId = '', oFind = {} } = {}) {
  const bBusy = bPinstBusy(oPinst);
  const bEsmUp = Boolean(oEsm?.available);
  const oPack = oPinst?.pack && !oPinst.pack.error ? oPinst.pack : null;
  const oJob = oPinst?.job;
  const oDevice = aDevices.find((o) => o.id === sDeviceId) || null;
  const oInst = oEsm?.instance || null;
  const o = {};

  // 1. Архив: нужен, только пока ЕСМ не стоит.
  if (bEsmUp) o.pack = ['done', oPack ? oPack.name : 'не нужен — ЕСМ уже установлен'];
  else if (oPack) o.pack = ['done', oPack.name];
  else o.pack = [oPinst?.pack?.error || oPinst?.error ? 'failed' : 'todo', ''];

  // 2. Установка: пройдена, когда ЕСМ отвечает. Обновление из архива
  // поновее — по желанию, шаг его не требует.
  const bLeft = Boolean(oPack) && (oPinst.plan || []).some((oStep) => oStep.action === 'install');
  if (bBusy) o.install = ['busy', 'идёт установка'];
  else if (bEsmUp) o.install = ['done', `ЕСМ ${oEsm.version || ''}`.trim() + (bLeft ? ' — в архиве есть что доустановить' : '')];
  else if (oJob?.state === 'failed') o.install = ['failed', oJob.error || 'установка не завершена'];
  else o.install = ['todo', ''];

  // 3. ККТ АТОЛ: добавлена на сервер кассы, и ЕСМ её видит.
  if (oDevice && bAtolDevice(oDevice) && oEsm?.kkt) o.kkt = ['done', `${oDevice.name}, ЗН ${oEsm.kkt.serial}`];
  else if (oFind.busy) o.kkt = ['busy', 'ищу ККТ АТОЛ'];
  else if (oDevice && bAtolDevice(oDevice) && bEsmUp) {
    o.kkt = ['failed', oDevice.isActive ? 'ЕСМ не видит эту ККТ' : 'ККТ не подключена к серверу кассы'];
  } else o.kkt = ['todo', ''];

  // 4. Смена: открыта; закрыта, но ТС ПИоТ уже зарегистрирован, — откроет кассир.
  const sShift = oEsm?.kkt ? sEsmShiftState(oEsm) : '';
  const sNo = oEsm?.shift?.number ? ` № ${oEsm.shift.number}` : '';
  if (sShift === 'opened') o.shift = ['done', `открыта${sNo}`];
  else if (sShift === 'closed' && oInst?.registered) o.shift = ['done', 'закрыта — откроет кассир'];
  else if (sShift === 'expired') o.shift = ['failed', `открыта больше 24 часов${sNo}`];
  else o.shift = ['todo', ''];

  // 5. Регистрация.
  o.register = oInst?.registered ? ['done', oInst.tspiotId ? `идентификатор ${oInst.tspiotId}` : 'зарегистрирован'] : ['todo', ''];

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
  return A_WIZARD_STEPS.map(([sId, sTitle]) => {
    let [sState, sSummary] = o[sId];
    if (sState !== 'done' && !bCurrent) {
      bCurrent = true;
      if (sState === 'todo') sState = 'current';
    }
    return { id: sId, title: sTitle, state: sState, summary: sSummary };
  });
}
