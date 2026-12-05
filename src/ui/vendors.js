// Производители ККТ — одна таблица для страницы и сервера: из неё строятся
// список «ККТ» в окне добавления ККТ и «Модель ККТ» в мастере ТС ПИоТ
// (settings.js), по ней же сервер понимает, для кого архив ЕСП (piot-pack.js).
// Без DOM — проверяется тестами (test/wizard.test.js).
//
// id — как vendor в окне ККТ; pack — производитель в архиве ЕСП
// (piot-pack.js); piot — мастер ТС ПИоТ умеет ставить и настраивать ЕСМ для
// этой ККТ; esmDriver — как ЕСМ называет драйвер (dkktList: manufacturer);
// espName — производитель в кабинете ЕСП («Скачать ПО»): как name; у Вики
// там два варианта — нужен с ComProxy. driverTitle — что ставит шаг
// «Установка» кроме ЕСМ (у Вики — КОМ-прокси с модулем ЕСП DkktAgent).

export const A_KKT_VENDORS = [
  {
    id: 'atol', name: 'Атол', pack: 'atol', piot: true, kkt: 'ККТ Атол', esmDriver: /атол/i,
    driverTitle: 'Драйвер ККТ АТОЛ', espName: 'Атол',
  },
  {
    id: 'shtrih', name: 'POScenter (Штрих-М)', pack: 'poscenter', piot: true, kkt: 'ККТ Штрих-М', esmDriver: /посцентр|poscenter/i,
    driverTitle: 'Драйвер ККТ Посцентр (fr_drv_ng)', espName: 'POScenter (Штрих-М)',
  },
  {
    id: 'viki', name: 'Вики Принт', pack: 'viki', piot: true, kkt: 'ККТ Вики', esmDriver: /вики|дримкас|кристалл|pirit|пирит/i,
    driverTitle: 'КОМ-прокси Кристалла', espName: 'Вики Принт (ComProxy)',
  },
];

/** Порт без «COM»: на Windows агент хранит и «11», и «COM11». */
const sPortKey = (v) => String(v ?? '').replace(/^COM(\d+)$/i, '$1');

export const oKktVendor = (sId) => A_KKT_VENDORS.find((o) => o.id === sId) || null;

/** Производитель ККТ из списка агента: модель Атола — число, Штрих и Вики — строкой. */
export function sDeviceVendor(oDevice) {
  const vModel = oDevice?.connectionSettings?.model;
  if (typeof vModel === 'number') return 'atol';
  return A_KKT_VENDORS.some((o) => o.id === vModel) ? vModel : '';
}

/**
 * ККТ годится для ЕСМ этого производителя: Атол — любая; Штрих-М — только
 * через драйвер Посцентра (port 'driver'): его модуль ТС ПИоТ (:4042) и есть
 * связь ЕСМ с ККТ (README, «ТС ПИоТ и ККТ»); Вики — только через КОМ-прокси
 * Кристалла: на его порту для агента sComproxyPort (agentEsm → comproxy.kktPort).
 */
export function bPiotDevice(sVendor, oDevice, sComproxyPort = '') {
  if (sDeviceVendor(oDevice) !== sVendor) return false;
  if (sVendor === 'shtrih') return oDevice.connectionSettings.port === 'driver';
  if (sVendor === 'viki') return Boolean(sComproxyPort) && oDevice.connectionSettings.port === 'com' && sPortKey(oDevice.connectionSettings.com) === sPortKey(sComproxyPort);
  return true;
}

/** Производитель по архиву ЕСП (atol | poscenter | viki). */
export const sVendorOfPack = (sPack) => A_KKT_VENDORS.find((o) => o.pack === sPack)?.id || '';

/** Производитель по драйверу ККТ, через который её видит ЕСМ («Посцентр 1.9.1-111», «АТОЛ 10.10.9.20»). */
export const sVendorOfEsmDriver = (sDriver) => A_KKT_VENDORS.find((o) => o.esmDriver.test(String(sDriver || '')))?.id || '';
