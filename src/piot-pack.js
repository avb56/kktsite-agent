// Архив дистрибутива ТС ПИоТ «ЕСМ» из личного кабинета АО «ЕСП»:
// esmpack_<ос>_<версия>.zip. Агент его не скачивает и не хранит у себя на
// сайте — лицензия ЕСМ (п. 6) запрещает копирование без согласия АО «ЕСП»:
// пользователь скачивает архив в кабинете ЕСП, агент находит его в «Загрузках»
// (или берёт загруженный со страницы) и ставит из него.
//
// Состав архивов (кабинет ЕСП, 01.12.2026, «Фискальный регистратор», «Своё
// решение»):
//   Windows, АТОЛ   esm_<в>-windows-signed-setup.exe,
//                   esm-lm-controller_<в>-windows-setup.exe,
//                   МВсККТ/KKT10-<в>-windows{64,32}-setup-signed.exe
//                   (в 1.6.3 — каталог DKKT/)
//   Windows, Вики   …, МВсККТ/esm-csi-dkkt-installer-<в>-signed.exe
//                   (NSIS: DkktAgent.jar → Program Files\ESP\dkkt\pirit)
//   Ubuntu,  Вики   esm_<в>_ubuntu22.run (внутри tar.gz: esm, esm-csi-dkkt,
//                   Qt5 — amd64), esm-lm-controller_<в>_<arch>.deb
//                   (esmpack_ubuntu_<в>.zip)
//   Linux,   АТОЛ   esm_<в>_<arch>.deb, esm-lm-controller_<в>_<arch>.deb,
//                   МВсККТ/<в>-deb.zip (пакеты драйвера), *.rpm, *_atol_*.run
//   Linux,   POScenter  …, МВсККТ/fr_drv_ng_linux_<в>.zip, *_poscenter_*.run
//   Windows, POScenter  …, МВсККТ/fr_drv_ng_windows_<в>.zip,
//                   МВсККТ/Poscenter_DrvKKT_<в>_x{32,64}_piot-signed.exe
// Драйвер Посцентра — кроссплатформенный fr_drv_ng: внутри архивы под
// архитектуры (fr_drv_ng_<ос>_<арх>_<в>.zip → dist/<ос>_<в>/<арх>/…; имена
// меняются — ищем по содержимому, oFindFrDrv и pInstallPoscenter) —
// библиотека и модуль ТС ПИоТ (libmp_ts_piot.so / mp_ts_piot.dll), который
// работает в процессе, загрузившем драйвер, то есть в агенте. Классический
// «Драйвер ККТ» (Poscenter_DrvKKT, COM — для 1С и т. п.) агенту не нужен.
// Вики — через КОМ-прокси Кристалла (comproxy.js): DkktAgent.jar из архива
// ЕСП — его модуль ТС ПИоТ, сам КОМ-прокси агент скачивает у Кристалла.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, win32 } from 'node:path';
import { oInstallLayout } from './layout.js';
import { sDataDir } from './store.js';
import { aZipEntries } from './unzip.js';

/** Производители, для которых агент ставит ТС ПИоТ сам (piot-install.js). */
const A_AUTO_VENDORS = ['atol', 'poscenter', 'viki'];

/** Архитектура во вложенных архивах fr_drv_ng Посцентра ('' — такой нет). */
export const sFrDrvArch = (sOs, sArch = process.arch) => (sOs === 'windows'
  ? { x64: 'x86_64', ia32: 'i386' }[sArch]
  : { x64: 'x86_64', ia32: 'i486', arm64: 'aarch64_le' }[sArch]) || '';

// Архитектура в имени файла или пути — любым из принятых написаний: имена
// архивов Посцентр меняет от версии к версии (1.9.1-111: fr_drv_ng_linux_x86_64_…,
// 1.9.1-134: fr_drv_ng_kktserver_linux_x86_64_…), поэтому ищем не по маске имени.
// «x86» перед «_64» — не 32 бита.
const O_ARCH_RE = {
  x64: /(?<![a-z0-9])(?:x86[_-]?64|amd64|x64|win64)(?![a-z0-9])/i,
  ia32: /(?<![a-z0-9])(?:i[3-6]86|x86(?![_-]?64)|ia32|win32)(?![a-z0-9])/i,
  arm64: /(?<![a-z0-9])(?:aarch64(?:[_-]le)?|arm64)(?![a-z0-9])/i,
};
/** Архитектуры, названные в строке: ['x64'], ['ia32'], … */
export const aArchKeys = (s) => Object.keys(O_ARCH_RE).filter((sKey) => O_ARCH_RE[sKey].test(String(s)));
/** Ключ архитектуры процесса: 'x64' | 'ia32' | 'arm64' | ''. */
export const sArchKey = (sArch = process.arch) => (sArch in O_ARCH_RE ? sArch : aArchKeys(sArch)[0] || '');

/** Архив драйвера Посцентра в пакете ЕСП: любой .zip про fr_drv / kktserver / poscenter, не для чужой ОС; лучше — с нашей ОС в имени. */
export function oFindFrDrv(aFiles, sOs) {
  const rOther = sOs === 'windows' ? /linux|ubuntu|debian/i : /windows|(?<![a-z])win(?:32|64)?(?![a-z])/i;
  const rOurs = sOs === 'windows' ? /windows|(?<![a-z])win(?:32|64)?(?![a-z])/i : /linux/i;
  const aZips = aFiles.filter((s) => /\.zip$/i.test(s) && /fr[_-]?drv|kkt[_-]?server|poscenter/i.test(posix.basename(s)) && !rOther.test(posix.basename(s)));
  const sName = aZips.find((s) => rOurs.test(posix.basename(s))) || aZips[0];
  if (!sName) return null;
  return { name: sName, version: (/(\d+\.\d+\.\d+(?:[-.]\d+)?)/.exec(posix.basename(sName)) || [])[1] || '' };
}

/**
 * Куда агент ставит драйвер Посцентра: Linux — /opt/fr_drv_ng; Windows —
 * рядом с агентом (Program Files, права как у агента), запуск из
 * репозитория — каталог данных.
 */
export function sPoscenterDir({ sPlatform = process.platform } = {}) {
  if (sPlatform !== 'win32') return '/opt/fr_drv_ng';
  return join(oInstallLayout()?.sRoot ?? sDataDir(), 'fr_drv_ng');
}

/** Каталог драйвера Посцентра, если его поставил мастер ('' — нет): путь по умолчанию для агента. */
export function sPoscenterInstalled({ sPlatform = process.platform, fExists = existsSync } = {}) {
  const sDir = sPoscenterDir({ sPlatform });
  return fExists(join(sDir, sPlatform === 'win32' ? 'classic_fr_drv_ng.dll' : 'libclassic_fr_drv_ng.so')) ? sDir : '';
}

export const S_PACK_RE = /^esmpack_.*\.zip$/i;

/** Сравнить версии любой длины (1.6.4.3, 2.7.1-45): <0, 0, >0. */
export function nCompareDotted(sA, sB) {
  const aA = String(sA).split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  const aB = String(sB).split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  for (let n = 0; n < Math.max(aA.length, aB.length); n += 1) {
    const nDiff = (aA[n] || 0) - (aB[n] || 0);
    if (nDiff) return nDiff;
  }
  return 0;
}

/** Архитектура пакетов deb по process.arch. */
export const sDebArch = (sArch = process.arch) => ({ x64: 'amd64', ia32: 'i386', arm64: 'arm64', arm: 'armhf' })[sArch] || sArch;

const S_VENDOR_NAME = { atol: 'АТОЛ', viki: 'Вики (КОМ-прокси)', poscenter: 'POScenter' };

/** .run ЕСМ для Вики (без производителя в имени — у АТОЛ и Посцентра _atol_/_poscenter_). */
const R_VIKI_RUN = /(?:^|\/)esm_([\d.]+)_ubuntu\d+\.run$/i;

/**
 * Что в архиве и годится ли он для этого компьютера. aNames — имена записей
 * архива, sFileName — имя файла архива. Возвращает
 * { os, vendor, vendorName, version, esm, controller, driver, error }, где
 * esm / controller / driver — { name, version } нужных этому ПК записей;
 * error — почему ставить нельзя ('' — можно).
 */
export function oDescribePack(aNames, sFileName = '', { sPlatform = process.platform, sArch = process.arch } = {}) {
  const aFiles = aNames.filter((s) => !s.endsWith('/'));
  const sBase = (s) => s.split('/').pop();
  const bWinFiles = aFiles.some((s) => /-windows.*\.exe$/i.test(s));
  const bLinFiles = aFiles.some((s) => /\.deb$/i.test(s));
  const sOs = bWinFiles ? 'windows' : bLinFiles ? 'linux' : (/esmpack_windows/i.test(sFileName) ? 'windows' : /esmpack_(linux|ubuntu)/i.test(sFileName) ? 'linux' : '');
  const oResult = {
    os: sOs,
    vendor: '',
    vendorName: '',
    version: (/esmpack_[a-z0-9]+_([\d.]+?)(?:\s*\(\d+\))?\.zip$/i.exec(basename(sFileName)) || [])[1] || '',
    esm: null,
    controller: null,
    driver: null,
    error: '',
  };
  if (aFiles.some((s) => /(^|\/)KKT10-[\d.]+-windows(32|64)-setup.*\.exe$/i.test(s) || /(^|\/)[\d.]+-deb\.zip$/i.test(s))) oResult.vendor = 'atol';
  else if (aFiles.some((s) => /esm-csi-dkkt-installer/i.test(s) || R_VIKI_RUN.test(s))) oResult.vendor = 'viki';
  else if (aFiles.some((s) => /fr_drv_ng|poscenter/i.test(s))) oResult.vendor = 'poscenter';
  oResult.vendorName = S_VENDOR_NAME[oResult.vendor] || '';

  const fFind = (rRe) => {
    const sName = aFiles.find((s) => rRe.test(s));
    return sName ? { name: sName, version: (rRe.exec(sName) || [])[1] || '' } : null;
  };
  if (sOs === 'windows') {
    oResult.esm = fFind(/^(?:.*\/)?esm_([\d.]+)-windows[^/]*setup[^/]*\.exe$/i);
    oResult.controller = fFind(/^(?:.*\/)?esm-lm-controller_([\d.]+)-windows[^/]*setup[^/]*\.exe$/i);
    // Драйвер — той же разрядности, что сервер кассы: 64-битный процесс не
    // загрузит 32-битную библиотеку драйвера, и наоборот.
    const sBits = sArch === 'ia32' ? '32' : '64';
    if (oResult.vendor === 'atol') {
      oResult.driver = fFind(new RegExp(`(?:^|/)KKT10-([\\d.]+)-windows${sBits}-setup[^/]*\\.exe$`, 'i'));
      if (oResult.driver) oResult.driver.bits = sBits;
    }
    // Вики: модуль ЕСМ для КОМ-прокси — DkktAgent.jar (Java, разрядность не важна).
    if (oResult.vendor === 'viki') oResult.driver = fFind(/(?:^|\/)esm-csi-dkkt-installer-([\d.]+)[^/]*\.exe$/i);
  } else if (sOs === 'linux') {
    const sDeb = sDebArch(sArch);
    oResult.esm = fFind(new RegExp(`^(?:.*/)?esm_([\\d.]+)_${sDeb}\\.deb$`, 'i'));
    oResult.controller = fFind(new RegExp(`^(?:.*/)?esm-lm-controller_([\\d.]+)_${sDeb}\\.deb$`, 'i'));
    if (oResult.vendor === 'atol') {
      oResult.driver = fFind(/^(?:.*\/)?([\d.]+)-deb\.zip$/i);
      if (oResult.driver) oResult.driver.arch = sDeb;
    }
    // Вики: ЕСМ и модуль esm-csi-dkkt — пакеты внутри .run, только amd64.
    if (oResult.vendor === 'viki') {
      const oRun = sDeb === 'amd64' ? fFind(R_VIKI_RUN) : null;
      oResult.esm = oRun && { ...oRun, fromRun: true };
      oResult.driver = oRun && { name: oRun.name, version: '', fromRun: true };
    }
  }
  // Посцентр: fr_drv_ng своей ОС; внутри — архив под архитектуру агента.
  if (oResult.vendor === 'poscenter' && sOs) {
    oResult.driver = oFindFrDrv(aFiles, sOs);
    const sInner = sFrDrvArch(sOs, sArch);
    if (oResult.driver && sInner) oResult.driver.arch = sInner;
    else oResult.driver = null;
  }

  const sHere = sPlatform === 'win32' ? 'windows' : sPlatform === 'linux' ? 'linux' : sPlatform;
  if (!sOs) oResult.error = 'Это не архив ЕСМ из кабинета ЕСП: в нём нет установщиков ЕСМ';
  else if (sHere === 'darwin') oResult.error = 'ТС ПИоТ ЕСМ для macOS нет — установите сервер кассы и ЕСМ на компьютер с Windows или Linux';
  else if (sOs !== sHere) oResult.error = `Архив для ${sOs === 'windows' ? 'Windows' : 'Linux'}, а сервер кассы работает на ${sHere === 'windows' ? 'Windows' : 'Linux'}: скачайте в кабинете ЕСП архив для своей системы`;
  else if (oResult.vendor && !A_AUTO_VENDORS.includes(oResult.vendor)) oResult.error = `Архив для ККТ ${oResult.vendorName}: автоматическая установка пока только для АТОЛ, POScenter и Вики — установите ЕСМ по инструкции АО «ЕСП»`;
  else if (!oResult.vendor) oResult.error = 'В архиве нет драйвера ККТ: скачайте в кабинете ЕСП архив для своего производителя ККТ';
  else if (!oResult.esm) oResult.error = `В архиве нет ЕСМ для этого компьютера (${sOs === 'linux' ? sDebArch(sArch) : `Windows, ${sArch}`})`;
  else if (!oResult.driver) oResult.error = `В архиве нет драйвера ${oResult.vendorName} для этого компьютера (${sOs === 'linux' ? sDebArch(sArch) : `${sArch === 'ia32' ? 32 : 64} бита`})`;
  if (!oResult.version && oResult.esm) oResult.version = oResult.esm.version;
  return oResult;
}

/** Разобрать архив на диске: oDescribePack + путь, размер, дата. Не zip — error. */
export function oReadPack(sPath, oOpts) {
  const oStat = statSync(sPath);
  let aNames;
  try {
    aNames = aZipEntries(sPath).map((o) => o.sName);
  } catch (oError) {
    return { path: sPath, name: basename(sPath), size: oStat.size, mtime: oStat.mtimeMs, error: oError.message };
  }
  return { path: sPath, name: basename(sPath), size: oStat.size, mtime: oStat.mtimeMs, ...oDescribePack(aNames, sPath, oOpts) };
}

/**
 * Где искать скачанный архив: «Загрузки» пользователя. Служба агента на
 * Windows работает от SYSTEM — у неё своих «Загрузок» нет, смотрим у всех
 * пользователей ПК (C:\Users\*\Downloads). sUploadDir — куда кладёт архив
 * страница агента (загрузка файла).
 */
export function aPackDirs({ sPlatform = process.platform, oEnv = process.env, sHome = homedir(), sUploadDir = '', fList = (s) => readdirSync(s) } = {}) {
  const aDirs = sUploadDir ? [sUploadDir] : [];
  if (sPlatform === 'win32') {
    const sUsers = win32.join(`${oEnv.SystemDrive || 'C:'}\\`, 'Users');
    let aUsers = [];
    try { aUsers = fList(sUsers); } catch { /* нет каталога — только свой */ }
    for (const sUser of aUsers) {
      if (/^(Public|Default|Default User|All Users)$/i.test(sUser)) continue;
      aDirs.push(win32.join(sUsers, sUser, 'Downloads'));
    }
    if (!aDirs.includes(win32.join(sHome, 'Downloads'))) aDirs.push(win32.join(sHome, 'Downloads'));
  } else {
    aDirs.push(posix.join(sHome, 'Загрузки'), posix.join(sHome, 'Downloads'));
  }
  return aDirs;
}

/** Найденные архивы ЕСМ: [{ path, name, size, mtime }], новые — первыми. */
export function aFindPacks(oOpts = {}) {
  const fList = oOpts.fList || ((s) => readdirSync(s));
  const fStat = oOpts.fStat || ((s) => statSync(s));
  const aFound = [];
  const oSeen = new Set();
  for (const sDir of aPackDirs(oOpts)) {
    let aNames;
    try { aNames = fList(sDir); } catch { continue; }
    for (const sName of aNames) {
      if (!S_PACK_RE.test(sName)) continue;
      const sPath = join(sDir, sName);
      if (oSeen.has(sPath)) continue;
      oSeen.add(sPath);
      try {
        const oStat = fStat(sPath);
        if (oStat.isFile()) aFound.push({ path: sPath, name: sName, size: oStat.size, mtime: oStat.mtimeMs });
      } catch { /* нет доступа — пропустить */ }
    }
  }
  return aFound.sort((oA, oB) => oB.mtime - oA.mtime);
}
