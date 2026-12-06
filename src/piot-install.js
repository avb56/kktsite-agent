// Установка ТС ПИоТ «ЕСМ» АО «ЕСП» из агента — «под ключ» (ККТ АТОЛ и
// Штрих-М через драйвер Посцентра, Windows и Linux). Пользователь только
// скачивает архив в кабинете ЕСП (piot-pack.js) и принимает условия лицензий
// (галка на странице, --accept-license у команды), остальное — здесь, по шагам:
//   1. драйвер ККТ той же разрядности, что сервер кассы: АТОЛ — с
//      компонентами для ЕСМ (служба atol-grpc-service); Посцентр — библиотека
//      fr_drv_ng с модулем ТС ПИоТ, распаковывается в sPoscenterDir (её
//      грузит агент, модуль поднимает :4042 в его процессе);
//   2. ЕСМ; 3. контроллер ЛМ ЧЗ;
//   4. ЛМ ЧЗ — с официальной страницы оператора «Честного знака», логин и
//      пароль admin (как по умолчанию у ЕСМ), сервер https://rsapi.crpt.ru;
//   5. перезапуск сервера кассы — чтобы загрузился новый драйвер.
// Что уже стоит той же или более новой версии — пропускается.
//
// Windows: служба агента — SYSTEM, ставит сама. Установщики АТОЛ и ЕСП —
// NSIS (тихо — /S; драйверу ещё /AcceptLicense, «Интеграционные компоненты для
// ЕСМ» выбраны по умолчанию), ЛМ ЧЗ — MSI (msiexec /qn со свойствами ADMINUSER,
// ADMINPASSWORD, SERVICEURL). Библиотеку драйвера держит процесс агента, и
// установщик не смог бы её заменить, поэтому установка — в «режиме установки»:
// агент записывает задание (piot-install.json) и перезапускается, служба
// поднимает его без драйверов и ККТ (как остановленного), он выполняет
// задание и перезапускается ещё раз — уже с новым драйвером.
//
// Linux: служба агента — обычный пользователь, ставить пакеты ей нельзя.
// Страница показывает команду: sudo <агент> piot-install --data <каталог
// данных агента> <архив>. Пакеты deb — через apt-get (зависимости — из
// репозиториев системы), без apt — dpkg -i. Установщик .run из архива ЕСП не
// используем: он рассчитан на кассы «Кристалл» и подменяет /bin/sh. Ход и
// журнал команда пишет в каталог данных агента — страница их показывает.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, chownSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline, rmSync } from './fsx.js';
import { pHttpFetch } from './http-fetch.js';
import { aArchKeys, aFindPacks, nCompareDotted, oReadPack, S_PACK_RE, sArchKey, sDebArch, sPoscenterDir } from './piot-pack.js';
import { fWriteJson, sDataDir, vReadJson } from './store.js';
import { aZipEntries, pExtractZip } from './unzip.js';
import { aScriptPayload, aWriteEntries } from './untar.js';
import {
  S_LINUX_DKKT, S_LINUX_KKT_END, S_LINUX_PROXY_END, S_PAGE as S_COMPROXY_PAGE, S_UNIT, S_UNIT_PORTS, S_VERSION_FILE as S_COMPROXY_VERSION,
  aVikiSerialById, oLinuxUnits, oPickComproxy, sComproxyDir, sComproxyIni, sKnownVersion, sLinuxInstaller, vComproxyVersion,
  O_WIN_FILES, S_PS_C0C_DEVICES, S_WIN_SERVICE, aBusyComNames, aC0cDeviceIds, nC0cFreeNumber, aFreeComPair, aWinServiceArgs, oParseIni,
} from './comproxy.js';
import { pDownload, pFetchText } from './update.js';
import { oInstallLayout } from './layout.js';
import { bWindows64 } from './winreg.js';

export const S_JOB = 'piot-install.json';
export const S_JOB_LOG = 'piot-install.log';
const S_LM_SITE = 'https://xn--80ajghhoc2aj1c8b.xn--p1ai'; // честныйзнак.рф
export const S_LM_PAGE = `${S_LM_SITE}/local-module/`;
const S_LM_URL = 'https://rsapi.crpt.ru';
const S_LM_USER = 'admin';
const S_LM_PASSWORD = 'admin';

// Порты служб после установки (стенд 04.12.2026): atol-grpc-service — 4041,
// оркестратор ЕСМ — 51077, контроллер ЛМ ЧЗ — 50063, ЛМ ЧЗ — 5995.
const O_PORTS = { grpc: 4041, esm: 51077, controller: 50063, lm: 5995 };

// ——— ЛМ ЧЗ: какой файл брать со страницы оператора ———

// Файлы на странице честныйзнак.рф/local-module (04.12.2026). Нет связи со
// страницей или её разметка поменялась — эти.
const O_LM_FALLBACK = {
  win64: 'regime-2.7.1-1.msi',
  win32: 'regime-2.7.1-1_32.msi',
  ubuntu22_amd64: 'ubuntu22_regime_2.7.1-45_amd64.deb',
  debian11_amd64: 'debian11_regime_2.7.1-45_amd64.deb',
  ubuntu22_arm64: 'ubuntu22_regime_2.7.1-46_arm64.deb',
  debian11_arm64: 'debian11_regime_2.7.1-46_arm64.deb',
};
const O_LM_RE = {
  win64: /^regime-([\d.-]+)\.msi$/i,
  win32: /^regime-([\d.-]+)_32\.msi$/i,
  ubuntu22_amd64: /^ubuntu22_regime_([\d.-]+)_amd64\.deb$/i,
  debian11_amd64: /^debian11_regime_([\d.-]+)_amd64\.deb$/i,
  ubuntu22_arm64: /^ubuntu22_regime_([\d.-]+)_arm64\.deb$/i,
  debian11_arm64: /^debian11_regime_([\d.-]+)_arm64\.deb$/i,
};

/** Какой дистрибутив ЛМ ЧЗ нужен этому ПК: win64 | win32 | ubuntu22_amd64 | … | '' (нет такого). */
export function sLmKind({ sPlatform = process.platform, sArch = process.arch, bWin64 = bWindows64(), sOsRelease = '' } = {}) {
  if (sPlatform === 'win32') return bWin64 ? 'win64' : 'win32';
  if (sPlatform !== 'linux') return '';
  const sDeb = sDebArch(sArch);
  if (sDeb !== 'amd64' && sDeb !== 'arm64') return '';
  const fField = (sName) => ((new RegExp(`^${sName}=["']?([^"'\\n]*)`, 'm').exec(sOsRelease) || [])[1] || '').toLowerCase();
  const bUbuntu = fField('ID') === 'ubuntu' || /\bubuntu\b/.test(fField('ID_LIKE'));
  return `${bUbuntu ? 'ubuntu22' : 'debian11'}_${sDeb}`;
}

/** Имя файла ЛМ ЧЗ вида sKind на странице оператора (новейшая версия); нет — запасное. */
export function sPickLmFile(sHtml, sKind) {
  const rRe = O_LM_RE[sKind];
  if (!rRe) return '';
  let sBest = '';
  let sBestVersion = '';
  for (const aMatch of String(sHtml).matchAll(/\/upload\/([^"'\s/?#<>]+)/g)) {
    const sName = decodeURIComponent(aMatch[1]);
    const aVer = rRe.exec(sName);
    if (aVer && (!sBest || nCompareDotted(aVer[1], sBestVersion) > 0)) {
      sBest = sName;
      sBestVersion = aVer[1];
    }
  }
  return sBest || O_LM_FALLBACK[sKind] || '';
}

/** Версия ЛМ ЧЗ из имени файла: regime-2.7.1-1.msi → 2.7.1. */
const sLmFileVersion = (sName) => ((/regime[-_]([\d.]+)/i.exec(sName) || [])[1] || '');

// ——— что уже установлено ———

/** Слушает ли кто-нибудь порт на этом ПК (ответ за nTimeoutMs). */
export function pPortOpen(nPort, nTimeoutMs = 1500) {
  return new Promise((fResolve) => {
    const oSocket = connect({ host: '127.0.0.1', port: nPort });
    const fDone = (b) => { oSocket.destroy(); fResolve(b); };
    oSocket.setTimeout(nTimeoutMs, () => fDone(false));
    oSocket.once('connect', () => fDone(true));
    oSocket.once('error', () => fDone(false));
  });
}

const pExecText = (sFile, aArgs) => new Promise((fResolve) => {
  execFile(sFile, aArgs, { encoding: 'utf8', windowsHide: true, timeout: 30e3 }, (oError, sOut) => fResolve({ oError, sOut: sOut || '' }));
});

/** Версии пакетов deb ({ имя: версия }; не установлен — нет в ответе). */
export async function pDebVersions(aPackages) {
  const { oError, sOut } = await pExecText('dpkg-query', ['-W', '-f=${Package} ${Version} ${db:Status-Abbrev}\n', ...aPackages]);
  if (oError && oError.code === 'ENOENT') throw new Error('Нет dpkg: автоматическая установка на Linux — только для Debian, Ubuntu и производных (пакеты deb)');
  const oResult = {};
  for (const sLine of sOut.split('\n')) {
    const [sName, sVersion, sStatus] = sLine.trim().split(/\s+/);
    if (sName && sVersion && /^ii/.test(sStatus || '')) oResult[sName] = sVersion;
  }
  return oResult;
}

/** Версия ЕСМ от его оркестратора ('' — не отвечает). */
async function pEsmVersion() {
  try {
    const oRes = await pHttpFetch(`http://127.0.0.1:${O_PORTS.esm}/api/v1/info`);
    return oRes.ok ? String((await oRes.json())?.version || '') : '';
  } catch {
    return '';
  }
}

/**
 * Что из ТС ПИоТ уже стоит: { driver: { version, grpc }, esm, controller, lm }
 * (версия, true — стоит, версия неизвестна, '' — нет). sDriverVersion —
 * версия драйвера АТОЛ, который загрузил агент (Windows: другого способа
 * узнать её без реестра нет).
 */
export async function pInstalled({ sPlatform = process.platform, sDriverVersion = '' } = {}) {
  const oHave = await pInstalledCore({ sPlatform, sDriverVersion });
  oHave.poscenter = sPoscenterVersion({ sPlatform });
  oHave.comproxy = vComproxyVersion({ sPlatform });
  if (sPlatform === 'win32') oHave.dkkt = existsSync(join(sComproxyDir('win32'), 'DkktAgent.jar'));
  return oHave;
}

/** Версия драйвера Посцентра, поставленного агентом ('' — нет; true — стоит, версия неизвестна). */
export function sPoscenterVersion({ sPlatform = process.platform, sDir = sPoscenterDir({ sPlatform }) } = {}) {
  try {
    return readFileSync(join(sDir, S_POSCENTER_VERSION), 'utf8').trim() || true;
  } catch { /* не ставили — может, поставили руками */ }
  const sLib = sPlatform === 'win32' ? 'classic_fr_drv_ng.dll' : 'libclassic_fr_drv_ng.so';
  return existsSync(join(sDir, sLib)) ? true : '';
}

const S_POSCENTER_VERSION = '.kktsite-version';

async function pInstalledCore({ sPlatform, sDriverVersion }) {
  if (sPlatform === 'linux') {
    const o = await pDebVersions(['libfptr10', 'atol-grpc-service', 'esm', 'esm-lm-controller', 'regime', 'esm-csi-dkkt']);
    // ЛМ ЧЗ не пакетом этой системы (в контейнере, на другой ОС — оператор
    // выпускает его только для Ubuntu 22.04 и Debian 11), но отвечает — стоит.
    const bLmUp = !o.regime && await pPortOpen(O_PORTS.lm);
    return {
      driver: { version: o.libfptr10 || '', grpc: Boolean(o['atol-grpc-service']) },
      esm: o.esm || '',
      controller: o['esm-lm-controller'] || '',
      lm: o.regime || (bLmUp ? 'port' : ''),
      dkkt: o['esm-csi-dkkt'] || '',
    };
  }
  const [bGrpc, sEsm, bController, bLm] = await Promise.all([
    pPortOpen(O_PORTS.grpc), pEsmVersion(), pPortOpen(O_PORTS.controller), pPortOpen(O_PORTS.lm),
  ]);
  // ЛМ ЧЗ не отвечает — может, стоит, но его службы остановлены (msi ЛМ ЧЗ
  // 2.7.1 ставит их «вручную» и не запускает — Windows, 05.12.2026).
  const bLmStopped = !bLm && sPlatform === 'win32' && await pWindowsServiceExists(A_LM_SERVICES[1]);
  return { driver: { version: sDriverVersion || '', grpc: bGrpc }, esm: sEsm, controller: bController, lm: bLm, lmStopped: bLmStopped };
}

// ——— план ———

/**
 * Шаги установки: [{ id, title, version, action: 'install' | 'skip', note }].
 * oPack — oReadPack (без error), oHave — pInstalled.
 */
export function aPiotPlan(oPack, oHave, { sLmFile = '' } = {}) {
  const aSteps = [];
  const fVersioned = (sId, sTitle, oItem, vHave, sExtra = '') => {
    const sNeed = oItem?.version || '';
    let sAction = 'install';
    let sNote = '';
    if (vHave === true) {
      sAction = 'skip';
      sNote = 'уже установлен';
    } else if (vHave) {
      if (!sNeed || nCompareDotted(vHave, sNeed) >= 0) {
        sAction = 'skip';
        sNote = `установлен ${vHave}`;
      } else {
        sNote = `обновление с ${vHave}`;
      }
    }
    // update — стоит старее: шаг мастера «Установка» становится «Обновлением».
    aSteps.push({ id: sId, title: sTitle + sExtra, version: sNeed, action: sAction, note: sNote, ...(sAction === 'install' && vHave ? { update: true } : {}) });
  };
  // Драйвер: та же версия, но без службы для ЕСМ (обычный драйвер АТОЛ) —
  // переставить: компонент «Интеграционные компоненты для ЕСМ» нужен ЕСМ.
  const oDriver = oHave.driver || {};
  if (oPack.vendor === 'viki') {
    // ЕСМ — раньше модуля: пакет esm-csi-dkkt зависит от esm. КОМ-прокси — после
    // модуля: DkktAgent он загружает при запуске.
    const sOs = oPack.os === 'windows' ? 'windows' : 'linux';
    fVersioned('esm', 'ЕСМ', oPack.esm, oHave.esm);
    fVersioned('driver', 'Модуль ЕСМ для КОМ-прокси (DkktAgent)', oPack.driver, oHave.dkkt || '');
    fVersioned('comproxy', 'КОМ-прокси Кристалла', { version: sKnownVersion(sOs) }, oHave.comproxy || '');
    const oProxy = aSteps[aSteps.length - 1];
    if (!oProxy.note) oProxy.note = 'с сайта Кристалла (crystals.ru)';
  } else if (oPack.vendor === 'poscenter') {
    fVersioned('driver', 'Драйвер ККТ Посцентр', oPack.driver, oHave.poscenter || '', oPack.driver?.arch ? `, ${oPack.driver.arch}` : '');
  } else {
    const sBits = oPack.driver?.bits ? `, ${oPack.driver.bits} бита` : '';
    fVersioned('driver', 'Драйвер ККТ АТОЛ', oPack.driver, oDriver.version && oDriver.grpc ? oDriver.version : '', sBits);
    if (oDriver.version && !oDriver.grpc) aSteps[0].note = `установлен ${oDriver.version} без компонентов для ЕСМ — переустановка`;
  }
  if (oPack.vendor !== 'viki') fVersioned('esm', 'ЕСМ', oPack.esm, oHave.esm);
  fVersioned('controller', 'Контроллер ЛМ ЧЗ', oPack.controller, oHave.controller);
  const oLm = {
    id: 'lm',
    title: 'ЛМ ЧЗ',
    version: sLmFileVersion(sLmFile),
    action: oHave.lm ? 'skip' : 'install',
    note: oHave.lm ? `${oHave.lm === 'port' ? 'уже работает (отвечает на порту 5995)' : oHave.lm === true ? 'уже установлен' : `установлен ${oHave.lm}`} — логин и пароль прежние` : `с сайта «Честного знака», логин и пароль — ${S_LM_USER}`,
  };
  if (!oHave.lm && oHave.lmStopped) Object.assign(oLm, { startOnly: true, note: 'установлен, но не запущен — запуск служб' });
  aSteps.push(oLm);
  return aSteps;
}

// ——— задание и журнал ———

/** Задание установки из каталога данных (null — нет). */
export function oReadJob() {
  try {
    return vReadJson(S_JOB, null);
  } catch {
    return null;
  }
}

/** Хвост журнала установки (до nLines строк). */
export function sReadJobLog(nLines = 300) {
  try {
    const aLines = readFileSync(join(sDataDir(), S_JOB_LOG), 'utf8').split('\n');
    return aLines.slice(-nLines).join('\n');
  } catch {
    return '';
  }
}

// Linux: команда работает от root, а читает файлы агент (обычный
// пользователь) — отдать файлы ему (SUDO_UID/SUDO_GID).
function fGiveToUser(sPath) {
  const nUid = Number(process.env.SUDO_UID);
  const nGid = Number(process.env.SUDO_GID);
  if (process.platform === 'win32' || !nUid || typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  try { chownSync(sPath, nUid, nGid || nUid); } catch { /* не вышло — агент покажет «нет доступа» */ }
}

export function fSaveJob(oJob) {
  fWriteJson(S_JOB, oJob);
  fGiveToUser(join(sDataDir(), S_JOB));
}

// Вывод установщиков в журнал: без цветовых кодов (ЕСМ пишет их в postinst) и
// без процентов «Чтение базы данных …» apt.
export function aLogLines(sOutput, nMax = 12) {
  return String(sOutput).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)
    .map((s) => s.replace(/\((?:Чтение базы данных|Reading database) …?[^)]*\)?/g, '').trimEnd())
    .filter((s) => s.trim() && !/^\s*(?:\(Чтение базы данных|\(Reading database)/.test(s))
    .slice(-nMax);
}

/** Чего не хватило apt: имена пакетов из «Зависит: x (>= …) но он не может быть установлен». */
export function aMissingDeps(sOutput) {
  return [...new Set([...String(sOutput).matchAll(/(?:Зависит|Depends):\s*([a-z0-9][a-z0-9+.-]*)[^\n]*(?:не может быть установлен|not installable|is not going to be installed)/gi)].map((a) => a[1]))];
}

function oJobLogger(fLog) {
  const sFile = join(sDataDir(), S_JOB_LOG);
  return (sText, sLevel = 'info') => {
    const sLine = `${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${sText}\n`;
    try {
      mkdirSync(sDataDir(), { recursive: true });
      const bNew = !existsSync(sFile);
      appendFileSync(sFile, sLine);
      if (bNew) fGiveToUser(sFile);
    } catch { /* журнал — не главное */ }
    fLog(sText, sLevel);
  };
}

/** Начать журнал заново (новое задание). */
export function fResetJobLog() {
  try {
    mkdirSync(sDataDir(), { recursive: true });
    writeFileSync(join(sDataDir(), S_JOB_LOG), '');
    fGiveToUser(join(sDataDir(), S_JOB_LOG));
  } catch { /* нет доступа — журнал допишется */ }
}

// ——— запуск установщиков ———

/** Запустить программу, дождаться: { nCode, sOut } (вывод — последние 8 КБ). */
function pRun(sFile, aArgs, { sInput = null, nTimeoutMs = 30 * 60e3, oEnv, sCwd } = {}) {
  return new Promise((fResolve, fReject) => {
    const oChild = spawn(sFile, aArgs, { windowsHide: true, cwd: sCwd, env: oEnv ? { ...process.env, ...oEnv } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let sOut = '';
    const fAdd = (o) => { sOut = (sOut + o.toString('utf8')).slice(-8192); };
    oChild.stdout.on('data', fAdd);
    oChild.stderr.on('data', fAdd);
    oChild.stdin.on('error', () => {});
    if (sInput != null) oChild.stdin.write(sInput);
    oChild.stdin.end();
    const oTimer = setTimeout(() => oChild.kill(), nTimeoutMs);
    oChild.on('error', (oError) => { clearTimeout(oTimer); fReject(oError); });
    oChild.on('close', (nCode, sSignal) => {
      clearTimeout(oTimer);
      fResolve({ nCode: nCode === null ? -1 : nCode, sSignal, sOut });
    });
  });
}

// Коды выхода установщика драйвера АТОЛ (документация ДТО 10, тихая установка).
const O_ATOL_CODES = {
  10: 'установщику нужен ключ /AcceptLicense',
  740: 'нужны права администратора',
  741: 'драйвер этой разрядности не ставится на 32-битную Windows',
};

// Подпись установщиков Windows не проверяем (решение пользователя,
// 05.12.2026): ЕСП подписывает их не всегда (контроллер ЛМ ЧЗ 1.6.3.0.123 —
// без подписи), а отказ в установке — только недовольные пользователи. Архив
// пользователь сам скачивает в кабинете ЕСП, что запускать на своём ПК —
// решает он. В журнал — SHA-256 каждого файла: потом видно, что ставилось.
// Так же и драйвер Посцентра fr_drv_ng: без подписи, по хэшу не отбираем.

/** SHA-256 файла потоком (установщики — сотни мегабайт). */
async function pSha256(sFile) {
  const oHash = createHash('sha256');
  await pipeline(createReadStream(sFile), oHash);
  return oHash.digest('hex');
}

async function pRunWindowsStep(oStep, sFile, fJobLog, { sVendor = 'atol' } = {}) {
  fJobLog(`${basename(sFile)}: SHA-256 ${await pSha256(sFile)}`);
  const aArgs = oStep.id === 'driver' && sVendor === 'atol' ? ['/S', '/AcceptLicense'] : ['/S'];
  fJobLog(`${oStep.title}: ${basename(sFile)} ${aArgs.join(' ')}`);
  const { nCode } = await pRun(sFile, aArgs);
  if (nCode !== 0) {
    const sWhy = (oStep.id === 'driver' && O_ATOL_CODES[nCode]) || `код ${nCode}`;
    throw new Error(`${oStep.title}: установщик завершился с ошибкой — ${sWhy}`);
  }
}

// Службы ЛМ ЧЗ на Windows: yenisei — его база, regime — сам ЛМ ЧЗ (порт 5995).
const A_LM_SERVICES = ['yenisei', 'regime'];

async function pWindowsServiceExists(sName) {
  try {
    return (await pRun('sc.exe', ['query', sName], { nTimeoutMs: 15e3 })).nCode === 0;
  } catch {
    return false;
  }
}

/**
 * Запустить службы ЛМ ЧЗ и поставить их в автозапуск: msi 2.7.1 оставляет их
 * остановленными с запуском «вручную», и без них контроллер ЛМ ЧЗ не
 * поднимает свой сервер (ЕСМ: «не смог определить версию ЛМ ЧЗ»).
 */
async function pStartWindowsLm(fJobLog) {
  for (const sName of A_LM_SERVICES) {
    const { nCode: nConfig } = await pRun('sc.exe', ['config', sName, 'start=', 'auto'], { nTimeoutMs: 30e3 });
    if (nConfig !== 0) throw new Error(`служба ${sName} не найдена (sc config: код ${nConfig})`);
    const { nCode, sOut } = await pRun('sc.exe', ['start', sName], { nTimeoutMs: 60e3 });
    // 1056 — уже запущена.
    if (nCode !== 0 && nCode !== 1056) throw new Error(`служба ${sName} не запустилась (sc start: код ${nCode}) ${sOut.trim().split(/\r?\n/).pop() || ''}`.trim());
    fJobLog(`ЛМ ЧЗ: служба ${sName} запущена, автозапуск включён`);
    if (sName === 'yenisei') await new Promise((f) => setTimeout(f, 10e3));
  }
}

async function pRunWindowsLm(sMsi, fJobLog) {
  // Журнал msiexec — в каталоге данных: временный каталог удаляется.
  const sMsiLog = join(sDataDir(), 'regime-msi.log');
  const aArgs = ['/i', sMsi, '/qn', '/norestart', '/l*v', sMsiLog, `ADMINUSER=${S_LM_USER}`, `ADMINPASSWORD=${S_LM_PASSWORD}`, `SERVICEURL=${S_LM_URL}`];
  fJobLog(`ЛМ ЧЗ: msiexec /i ${basename(sMsi)} /qn ADMINUSER=${S_LM_USER} ADMINPASSWORD=… SERVICEURL=${S_LM_URL}`);
  let { nCode } = await pRun('msiexec', aArgs);
  // 1618 — идёт другая установка Windows Installer (обновление Windows, чужой
  // установщик): ждём её до 5 минут.
  for (let nLeft = 20; nCode === 1618 && nLeft > 0; nLeft--) {
    if (nLeft === 20) fJobLog('ЛМ ЧЗ: Windows Installer занят другой установкой — жду до 5 минут');
    await new Promise((f) => setTimeout(f, 15e3));
    ({ nCode } = await pRun('msiexec', aArgs));
  }
  if (nCode === 1618) throw new Error('ЛМ ЧЗ: Windows Installer занят другой установкой больше 5 минут (msiexec: код 1618) — дождитесь её конца или перезагрузите компьютер и повторите установку');
  if (nCode === 3010) fJobLog('ЛМ ЧЗ установлен; Windows просит перезагрузку — перезагрузите компьютер в удобное время');
  else if (nCode === 1638) fJobLog('ЛМ ЧЗ: уже установлена другая версия — оставляю её');
  else if (nCode !== 0) {
    let sTail = '';
    try { sTail = readFileSync(sMsiLog, 'utf16le').split(/\r?\n/).filter((s) => /error|ошибк/i.test(s)).slice(-5).join('\n'); } catch { /* нет журнала */ }
    throw new Error(`ЛМ ЧЗ: msiexec завершился с кодом ${nCode}${sTail ? `\n${sTail}` : ''}`);
  }
  await pStartWindowsLm(fJobLog);
}

// apt-get ставит и зависимости из репозиториев системы; без него — dpkg -i.
async function pAptInstall(aDebs, fJobLog, { sInput = null } = {}) {
  const oEnv = { DEBIAN_FRONTEND: 'noninteractive' };
  let oResult;
  try {
    oResult = await pRun('apt-get', ['install', '-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', ...aDebs], { sInput, oEnv });
  } catch (oError) {
    if (oError.code !== 'ENOENT') throw oError;
    oResult = await pRun('dpkg', ['-i', ...aDebs], { sInput, oEnv });
  }
  for (const sLine of aLogLines(oResult.sOut)) fJobLog(`  ${sLine}`);
  if (oResult.nCode !== 0) {
    const aMissing = aMissingDeps(oResult.sOut);
    throw Object.assign(new Error(aMissing.length ? `в системе нет нужных пакетов: ${aMissing.join(', ')}` : `пакеты не установлены (код ${oResult.nCode})`), { aMissing });
  }
}

/** Файлы пакетов драйвера АТОЛ во вложенном архиве: обязательные и для проверки связи. */
export function oAtolDebs(aNames, sArch) {
  const fFind = (sPkg) => aNames.find((s) => new RegExp(`(^|/)${sPkg}_[\\d.]+_${sArch}\\.deb$`).test(s));
  return {
    aCore: ['libfptr10', 'atol-grpc-service', 'mdl', 'upd'].map(fFind),
    aExtra: ['libfptr10-gui', 'fptr10-test-util'].map(fFind).filter(Boolean),
  };
}

// ЛМ ЧЗ на системе новее той, под которую его собрал оператор (Debian 12–13,
// Ubuntu 24): его библиотек (libicu67, libssl1.1 …) нет в её репозиториях.
// По выбору пользователя (--lm-compat) — доставить их из репозиториев той
// системы, под которую собран ЛМ ЧЗ. Им, как и самой этой системе, больше не
// выпускают исправлений — поэтому только по выбору, со словами об этом.
// apt — со своим списком источников и каталогами в рабочей папке: настройки
// системы не меняются, подписи репозиториев проверяет apt (ключи Debian 11 —
// в debian-archive-keyring, Ubuntu 22.04 — в ubuntu-keyring).
export function aCompatSources(sKind) {
  if (sKind.startsWith('debian11_')) {
    // Debian 11 снят с поддержки: обновления безопасности — только в архиве.
    return ['deb http://archive.debian.org/debian bullseye main', 'deb http://archive.debian.org/debian-security bullseye-security main'];
  }
  if (sKind.startsWith('ubuntu22_')) {
    const sUrl = sKind.endsWith('_arm64') ? 'http://ports.ubuntu.com/ubuntu-ports' : 'http://archive.ubuntu.com/ubuntu';
    return ['jammy', 'jammy-updates', 'jammy-security'].map((s) => `deb ${sUrl} ${s} main universe`);
  }
  return [];
}

export const sCompatSystem = (sKind) => (sKind.startsWith('ubuntu22_') ? 'Ubuntu 22.04' : 'Debian 11');

async function pCompatDebs(sKind, aPackages, sWork, fJobLog) {
  const sDir = join(sWork, 'lm-compat');
  for (const s of ['lists/partial', 'cache/archives/partial', 'debs']) mkdirSync(join(sDir, s), { recursive: true });
  writeFileSync(join(sDir, 'sources.list'), `${aCompatSources(sKind).join('\n')}\n`);
  const aOpts = [
    `Dir::Etc::SourceList=${join(sDir, 'sources.list')}`, 'Dir::Etc::SourceParts=/nonexistent',
    `Dir::State::Lists=${join(sDir, 'lists')}`, `Dir::Cache=${join(sDir, 'cache')}`,
    'APT::Sandbox::User=root', 'Acquire::Check-Valid-Until=false', 'Acquire::Languages=none',
  ].flatMap((s) => ['-o', s]);
  fJobLog(`ЛМ ЧЗ: библиотеки ${aPackages.join(', ')} — из репозиториев ${sCompatSystem(sKind)}`);
  const oUpdate = await pRun('apt-get', [...aOpts, 'update'], { nTimeoutMs: 10 * 60e3 });
  if (oUpdate.nCode !== 0) {
    for (const sLine of aLogLines(oUpdate.sOut)) fJobLog(`  ${sLine}`);
    throw new Error(`не загрузился список пакетов ${sCompatSystem(sKind)} (код ${oUpdate.nCode})`);
  }
  const oGet = await pRun('apt-get', [...aOpts, 'download', ...aPackages], { nTimeoutMs: 10 * 60e3, sCwd: join(sDir, 'debs') });
  for (const sLine of aLogLines(oGet.sOut)) fJobLog(`  ${sLine}`);
  if (oGet.nCode !== 0) throw new Error(`библиотеки ${aPackages.join(', ')} не загрузились из ${sCompatSystem(sKind)} (код ${oGet.nCode})`);
  return readdirSync(join(sDir, 'debs')).filter((s) => s.endsWith('.deb')).map((s) => join(sDir, 'debs', s));
}

async function pLmDownload(sWork, fJobLog, oOpts) {
  const sKind = sLmKind(oOpts);
  if (!sKind) throw new Error('ЛМ ЧЗ для этой системы нет на странице оператора');
  let sHtml = '';
  try {
    sHtml = await pFetchText(S_LM_PAGE);
  } catch (oError) {
    fJobLog(`Страница ЛМ ЧЗ не открылась (${oError.message}) — беру известную ссылку`, 'warn');
  }
  const sName = sPickLmFile(sHtml, sKind);
  const sFile = join(sWork, sName);
  fJobLog(`ЛМ ЧЗ: загрузка ${S_LM_SITE}/upload/${sName}`);
  const { nSize } = await pDownload(new URL(`${S_LM_SITE}/upload/${encodeURIComponent(sName)}`), sFile);
  fJobLog(`ЛМ ЧЗ: загружено ${(nSize / 1048576).toFixed(1)} МБ`);
  return sFile;
}

/**
 * Драйвер Посцентра: каталог с его библиотекой (libclassic_fr_drv_ng.so /
 * classic_fr_drv_ng.dll) — целиком в sDir. Имена архивов и каталогов
 * Посцентр меняет от версии к версии, поэтому ищем саму библиотеку: во внешнем
 * архиве или во вложенных (на любой глубине); из нескольких — с архитектурой
 * агента в пути (x86_64/amd64/x64, i386…i686/x86, aarch64/arm64), а путь без
 * архитектуры годится, только если других нет. SHA-256 внешнего архива — в
 * журнал. Файлы — через временное имя и переименование: агент на Linux может
 * держать старую библиотеку открытой.
 */
export async function pInstallPoscenter(sOuter, oDriver, sWork, fJobLog, { sDir = sPoscenterDir(), sPlatform = process.platform } = {}) {
  fJobLog(`${basename(sOuter)}: SHA-256 ${await pSha256(sOuter)}`);
  const sLib = sPlatform === 'win32' ? 'classic_fr_drv_ng.dll' : 'libclassic_fr_drv_ng.so';
  const sKey = sArchKey(oDriver.arch || process.arch);
  // Путь (или имя вложенного архива) подходит: наша архитектура, или никакой.
  const nFit = (s) => { const a = aArchKeys(s); return a.includes(sKey) ? 2 : a.length ? 0 : 1; };
  let nSeq = 0;
  const pFind = async (sZip, nDepth) => {
    const aNames = aZipEntries(sZip).map((o) => o.sName);
    const aLibs = aNames.filter((s) => posix.basename(s).toLowerCase() === sLib && nFit(s))
      .sort((a, b) => nFit(b) - nFit(a));
    if (aLibs.length) return { sZip, aNames, sLibPath: aLibs[0], nScore: nFit(aLibs[0]) };
    if (nDepth >= 3) return null;
    const aInner = aNames.filter((s) => /\.zip$/i.test(s) && nFit(s)).sort((a, b) => nFit(b) - nFit(a));
    let oBest = null;
    for (const sInnerName of aInner) {
      const sUnpack = join(sWork, `fr_drv_ng-${++nSeq}`);
      await pExtractZip(sZip, sUnpack, (s) => s === sInnerName);
      const oFound = await pFind(join(sUnpack, ...sInnerName.split('/')), nDepth + 1);
      if (oFound) {
        const nScore = Math.max(oFound.nScore, nFit(sInnerName));
        if (!oBest || nScore > oBest.nScore) oBest = { ...oFound, nScore };
        if (nScore === 2) break;
      }
    }
    return oBest;
  };
  const oFound = await pFind(sOuter, 0);
  if (!oFound) throw new Error(`в архиве драйвера нет ${sLib} для ${oDriver.arch || process.arch}`);
  const sRoot = posix.dirname(oFound.sLibPath);
  const sPrefix = sRoot === '.' ? '' : `${sRoot}/`;
  const aFiles = oFound.aNames.filter((s) => s.startsWith(sPrefix) && !s.endsWith('/'));
  const sFiles = join(sWork, 'fr_drv_ng_files');
  await pExtractZip(oFound.sZip, sFiles, (s) => aFiles.includes(s));
  mkdirSync(sDir, { recursive: true });
  for (const sName of aFiles) {
    const sRel = sName.slice(sPrefix.length);
    const sTo = join(sDir, ...sRel.split('/'));
    mkdirSync(dirname(sTo), { recursive: true });
    copyFileSync(join(sFiles, ...sName.split('/')), `${sTo}.new`);
    if (sPlatform !== 'win32') chmodSync(`${sTo}.new`, /\.(h|i|html|py|lib|md|ini|service)$/.test(sRel) ? 0o644 : 0o755);
    renameSync(`${sTo}.new`, sTo);
  }
  writeFileSync(join(sDir, S_POSCENTER_VERSION), `${oDriver.version || '?'}\n`);
  fJobLog(`Драйвер Посцентра ${oDriver.version || '(версия не указана)'}: ${aFiles.length} файлов из ${sRoot === '.' ? 'корня архива' : sRoot} в ${sDir}`);
}

/** Пакеты deb из .run ЕСМ для Вики (tar.gz после __ARCHIVE_BELOW__) — в sWork/run. */
export function aVikiRunDebs(sRun, sWork) {
  const sOut = join(sWork, 'run');
  return aWriteEntries(aScriptPayload(sRun, '__ARCHIVE_BELOW__'), sOut, (s) => /\.deb$/i.test(s)).map((s) => join(sOut, ...s.split('/')));
}

/** Все файлы каталога (рекурсивно), пути через /. */
function aListTree(sDir, sRel = '') {
  const aOut = [];
  for (const o of readdirSync(join(sDir, sRel), { withFileTypes: true })) {
    const sName = sRel ? `${sRel}/${o.name}` : o.name;
    if (o.isDirectory()) aOut.push(...aListTree(sDir, sName));
    else aOut.push(sName);
  }
  return aOut;
}

/**
 * Порт Вики для КОМ-прокси: из задания (--viki-port) или единственная Вики
 * по USB в /dev/serial/by-id.
 */
export function sVikiPhysicalPort(sGiven, aFound = aVikiSerialById()) {
  if (sGiven) return sGiven;
  if (aFound.length === 1) return aFound[0];
  if (!aFound.length) throw new Error('Вики не видна по USB (/dev/serial/by-id) — подключите ККТ и запустите установку снова');
  throw new Error(`подключено несколько Вики — укажите порт нужной: --viki-port ${aFound[0]}`);
}

/**
 * КОМ-прокси на Linux (comproxy.js): unar и socat — из репозиториев; архив —
 * со страницы Кристалла; из установщика — каталог /opt/comproxy без его
 * deb (старые socat и readline) и init.d; ComProxy.ini и службы — свои.
 */
async function pInstallComproxyLinux(oJob, oStep, sWork, fJobLog) {
  const sPhysical = sVikiPhysicalPort(oJob.vikiPort);
  const aNeed = [['unar', '/usr/bin/unar'], ['socat', '/usr/bin/socat']].filter(([, sBin]) => !existsSync(sBin)).map(([sPkg]) => sPkg);
  if (aNeed.length) {
    fJobLog(`${oStep.title}: из репозиториев системы — ${aNeed.join(', ')}`);
    await pAptInstall(aNeed, fJobLog);
  }
  let sHtml = '';
  try {
    sHtml = await pFetchText(S_COMPROXY_PAGE);
  } catch (oError) {
    fJobLog(`Страница Кристалла не открылась (${oError.message}) — беру известную ссылку`, 'warn');
  }
  const oSrc = oPickComproxy(sHtml, 'linux');
  const sRar = join(sWork, oSrc.name);
  fJobLog(`${oStep.title}: загрузка ${oSrc.url}`);
  const { nSize } = await pDownload(new URL(oSrc.url), sRar);
  fJobLog(`${oSrc.name}: ${(nSize / 1048576).toFixed(1)} МБ, SHA-256 ${await pSha256(sRar)}`);
  const sUnpack = join(sWork, 'comproxy');
  mkdirSync(sUnpack, { recursive: true });
  const { nCode, sOut } = await pRun('unar', ['-q', '-f', '-o', sUnpack, sRar]);
  if (nCode !== 0) throw new Error(`архив не распаковался (unar: код ${nCode}) ${aLogLines(sOut, 2).join(' ')}`.trim());
  const sScript = sLinuxInstaller(aListTree(sUnpack));
  if (!sScript) throw new Error(`в ${oSrc.name} нет установщика для ${process.arch}`);
  const aEntries = aScriptPayload(join(sUnpack, ...sScript.split('/')), '__TARFILE_FOLLOWS__');
  const sDir = sComproxyDir('linux');
  await pRun('systemctl', ['stop', S_UNIT]);
  const aFiles = aWriteEntries(aEntries, sDir, (s) => !/^(distr|logs)(\/|$)/.test(s) && !/^(ComProxy|socat)\.ini$/.test(s));
  mkdirSync(join(sDir, 'logs'), { recursive: true });
  writeFileSync(join(sDir, 'ComProxy.ini'), sComproxyIni({ sPhysical, sVirtual: S_LINUX_PROXY_END, sVirtualOut: S_LINUX_KKT_END, sDkktDir: S_LINUX_DKKT }));
  fJobLog(`${oStep.title} ${oSrc.version}: ${aFiles.length} файлов в ${sDir}; ККТ — ${sPhysical}`);
  for (const [sName, sText] of Object.entries(oLinuxUnits({ sDir }))) writeFileSync(`/etc/systemd/system/${sName}`, sText);
  await pRun('systemctl', ['daemon-reload']);
  const oEnable = await pRun('systemctl', ['enable', '--now', `${S_UNIT_PORTS}.service`, `${S_UNIT}.service`]);
  if (oEnable.nCode !== 0) throw new Error(`службы не запустились (systemctl: код ${oEnable.nCode}) ${aLogLines(oEnable.sOut, 3).join(' ')}`.trim());
  await pRun('systemctl', ['restart', `${S_UNIT}.service`]);
  writeFileSync(join(sDir, S_COMPROXY_VERSION), `${oSrc.version}\n`);
  fJobLog(`${oStep.title}: службы ${S_UNIT_PORTS} и ${S_UNIT} запущены; агенту — порт ${S_LINUX_KKT_END}`);
}

/**
 * Windows: DkktAgent.jar, который поставил esm-csi-dkkt-installer (Program
 * Files\ESP\dkkt\pirit), — в каталог КОМ-прокси (инструкция ЕСП: «переместите
 * в папку ComProxy», dkkt_lib_path).
 */
function fCopyDkktWindows(fJobLog, { oEnv = process.env } = {}) {
  const aRoots = [oEnv.ProgramW6432, oEnv.ProgramFiles, oEnv['ProgramFiles(x86)']].filter(Boolean);
  const sJar = aRoots.map((s) => join(s, 'ESP', 'dkkt', 'pirit', 'DkktAgent.jar')).find((s) => existsSync(s));
  if (!sJar) throw new Error('установщик не положил DkktAgent.jar в Program Files\\ESP\\dkkt\\pirit');
  const sDir = sComproxyDir('win32');
  mkdirSync(sDir, { recursive: true });
  copyFileSync(sJar, join(sDir, 'DkktAgent.jar'));
  fJobLog(`DkktAgent.jar → ${sDir}`);
}

/**
 * Брошенные устройства com0com (от прежнего КОМ-прокси) — удалить до установки;
 * рабочие (статус OK) не трогаем:
 * его uninstall убирает драйвер, а шина и порты остаются в системе (setupc их
 * уже не видит), и новая пара не запускается — «Код 31: объект с указанным
 * именем уже существует». pnputil /remove-device — Windows 10 2004 и новее;
 * на старых — предупреждение в журнал.
 */
async function pRemoveC0cDevices(oStep, fJobLog) {
  let aIds = [];
  let sFound = '';
  try {
    const { nCode, sOut } = await pRun('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', S_PS_C0C_DEVICES], { nTimeoutMs: 60e3 });
    sFound = sOut;
    aIds = aC0cDeviceIds(sOut);
    // Что нашлось — в журнал целиком: брошенные устройства бывают разными.
    const aLines = aLogLines(sOut, 20);
    // Код 1 без вывода — Get-PnpDevice ничего не нашёл (его «ошибка» при пустом
    // результате): это «нет», а не сбой.
    const sCode = nCode && aLines.length ? ` (PowerShell: код ${nCode})` : '';
    fJobLog(`${oStep.title}: ${aLines.length ? 'устройства com0com в системе:' : 'устройств com0com в системе нет'}${sCode}`);
    for (const sLine of aLines) fJobLog(`  ${sLine}`);
  } catch (oError) {
    fJobLog(`${oStep.title}: старые устройства com0com не проверены — ${oError.message}`, 'warn');
    return '';
  }
  for (const sId of aIds) {
    const { nCode, sOut } = await pRun('pnputil.exe', ['/remove-device', sId], { nTimeoutMs: 60e3 }).catch((oError) => ({ nCode: -1, sOut: oError.message }));
    fJobLog(nCode === 0 ? `${oStep.title}: удалено старое устройство com0com ${sId}`
      : `${oStep.title}: старое устройство com0com ${sId} не удалено (pnputil: код ${nCode}) ${aLogLines(sOut, 1).join(' ')}`.trim(), nCode === 0 ? 'info' : 'warn');
  }
  return sFound;
}

/** Порт Вики на Windows: из задания или единственная Вики по USB (VID:PID, core.js). */
async function pVikiComWindows(sGiven) {
  if (sGiven) return sGiven;
  const { pPortList } = await import('./core.js');
  return sVikiPhysicalPort('', (await pPortList()).filter((o) => o.model === 'viki').map((o) => o.path));
}

/**
 * КОМ-прокси на Windows — шаги install.cmd Кристалла: файлы с переименованием
 * в C:\ComProxy, JRE из jre.zip, com0com и пара портов (setupc), ComProxy.ini,
 * служба ComProxy (procrun). Стоял — служба останавливается и ставится заново,
 * пара портов прежняя.
 */
async function pInstallComproxyWindows(oJob, oStep, sWork, fJobLog) {
  const sPhysical = await pVikiComWindows(oJob.vikiPort);
  let sHtml = '';
  try {
    sHtml = await pFetchText(S_COMPROXY_PAGE);
  } catch (oError) {
    fJobLog(`Страница Кристалла не открылась (${oError.message}) — беру известную ссылку`, 'warn');
  }
  const oSrc = oPickComproxy(sHtml, 'windows');
  const sZip = join(sWork, oSrc.name);
  fJobLog(`${oStep.title}: загрузка ${oSrc.url}`);
  const { nSize } = await pDownload(new URL(oSrc.url), sZip);
  fJobLog(`${oSrc.name}: ${(nSize / 1048576).toFixed(1)} МБ, SHA-256 ${await pSha256(sZip)}`);
  const sUnpack = join(sWork, 'comproxy');
  await pExtractZip(sZip, sUnpack);
  // Файлы — в корне архива или в одном каталоге.
  const sCpJar = aListTree(sUnpack).find((s) => /(^|\/)CP\.jar$/i.test(s));
  if (!sCpJar) throw new Error(`в ${oSrc.name} нет CP.jar`);
  const sFrom = join(sUnpack, ...sCpJar.split('/').slice(0, -1));
  const sDir = sComproxyDir('win32');
  const bService = await pWindowsServiceExists(S_WIN_SERVICE);
  let oOld = {};
  try { oOld = oParseIni(readFileSync(join(sDir, 'ComProxy.ini'), 'utf8')); } catch { /* ставим впервые */ }
  if (bService) {
    await pRun('sc.exe', ['stop', S_WIN_SERVICE], { nTimeoutMs: 60e3 });
    await new Promise((f) => setTimeout(f, 5000));
    await pRun(join(sDir, 'ComProxySrv.exe'), ['delete', S_WIN_SERVICE], { nTimeoutMs: 60e3 });
  }
  mkdirSync(join(sDir, 'logs'), { recursive: true });
  for (const [sName, sTo] of Object.entries(O_WIN_FILES)) {
    if (existsSync(join(sFrom, sName))) copyFileSync(join(sFrom, sName), join(sDir, sTo));
  }
  await pExtractZip(join(sFrom, 'jre.zip'), join(sDir, 'jre'));
  const sJvm = ['client', 'server'].map((s) => join(sDir, 'jre', 'bin', s, 'jvm.dll')).find((s) => existsSync(s));
  if (!sJvm) throw new Error('в jre.zip нет jvm.dll');
  // Пара портов: прежняя (обновление) или новая на свободных номерах.
  const sC0c = join(sDir, 'c0c');
  let [sVirtual, sVirtualOut] = [oOld.virtual_port, oOld.virtual_port_out];
  if (!sVirtual || !sVirtualOut || !existsSync(join(sC0c, 'setupc.exe'))) {
    const sC0cFound = await pRemoveC0cDevices(oStep, fJobLog);
    const sSetup = join(sFrom, bWindows64() ? 'c0c64' : 'c0c32', 'setup.exe');
    fJobLog(`${oStep.title}: com0com (драйвер виртуальных COM-портов) — ${basename(dirname(sSetup))}\\setup.exe /S`);
    const { nCode } = await pRun(sSetup, ['/S', `/D=${sC0c}`]);
    if (nCode !== 0 || !existsSync(join(sC0c, 'setupc.exe'))) throw new Error(`com0com не установился (код ${nCode})`);
    const fSetupc = (aArgs) => pRun(join(sC0c, 'setupc.exe'), ['--silent', ...aArgs], { sCwd: sC0c, nTimeoutMs: 5 * 60e3 });
    const { aListSerialPorts } = await import('./serial.js');
    // Рабочие пары com0com (чужие программы) не трогаем — обходим нумерацией:
    // занятые имена — и порты в системе, и записи ComDB (busynames), и порт ККТ.
    const aBusy = aBusyComNames((await fSetupc(['busynames', 'COM*'])).sOut);
    [sVirtual, sVirtualOut] = aFreeComPair((await aListSerialPorts().catch(() => [])).map((o) => o.path).concat(aBusy, sPhysical));
    if (!sVirtual) throw new Error('нет свободных номеров COM-портов для пары com0com');
    // Номер пары — явно, мимо занятых (и у брошенных): сам setupc их не видит.
    const nPair = nC0cFreeNumber(`${sC0cFound}\n${(await fSetupc(['list'])).sOut}`);
    const oPair = await fSetupc(['install', String(nPair), `PortName=${sVirtual}`, `PortName=${sVirtualOut}`]);
    for (const sLine of aLogLines(oPair.sOut, 4)) fJobLog(`  ${sLine}`);
    if (oPair.nCode !== 0) throw new Error(`пара портов ${sVirtual}–${sVirtualOut} не создана (setupc: код ${oPair.nCode})`);
  }
  // setupc создаёт устройства, но драйвер Windows может и не запустить (Диспетчер
  // устройств: код 31 и т. п.) — тогда портов нет в системе, и КОМ-прокси ждать нечего.
  const { aListSerialPorts } = await import('./serial.js');
  let aPorts = [];
  for (let i = 0; i < 10; i += 1) {
    aPorts = (await aListSerialPorts().catch(() => [])).map((o) => o.path.toUpperCase());
    if (aPorts.includes(sVirtual.toUpperCase()) && aPorts.includes(sVirtualOut.toUpperCase())) break;
    await new Promise((f) => setTimeout(f, 1000));
  }
  if (!aPorts.includes(sVirtualOut.toUpperCase())) {
    throw new Error(`порты ${sVirtual}–${sVirtualOut} не появились в Windows: драйвер com0com не запустился. `
      + 'Диспетчер устройств → «com0com - bus for serial port pair emulator»: состояние устройства покажет причину; '
      + 'часто помогает перезагрузка ПК и повтор установки');
  }
  writeFileSync(join(sDir, 'ComProxy.ini'), sComproxyIni({ sPhysical, sVirtual, sVirtualOut, sDkktDir: sDir }).replace(/\n/g, '\r\n'));
  fJobLog(`${oStep.title} ${oSrc.version}: ${sDir}; ККТ — ${sPhysical}, пара ${sVirtual}–${sVirtualOut}, агенту — ${sVirtualOut}`);
  const oInstall = await pRun(join(sDir, 'ComProxySrv.exe'), aWinServiceArgs(sDir, sJvm), { sCwd: sDir, nTimeoutMs: 60e3 });
  if (oInstall.nCode !== 0) throw new Error(`служба ${S_WIN_SERVICE} не установлена (код ${oInstall.nCode}) ${aLogLines(oInstall.sOut, 2).join(' ')}`.trim());
  const oStart = await pRun('sc.exe', ['start', S_WIN_SERVICE], { nTimeoutMs: 60e3 });
  // 1056 — уже запущена.
  if (oStart.nCode !== 0 && oStart.nCode !== 1056) throw new Error(`служба ${S_WIN_SERVICE} не запустилась (sc start: код ${oStart.nCode})`);
  writeFileSync(join(sDir, S_COMPROXY_VERSION), `${oSrc.version}\n`);
  fJobLog(`${oStep.title}: служба ${S_WIN_SERVICE} запущена`);
}

/** Подождать, пока порт начнёт отвечать (до nWaitMs). */
async function pWaitPort(nPort, nWaitMs) {
  const nUntil = Date.now() + nWaitMs;
  for (;;) {
    if (await pPortOpen(nPort)) return true;
    if (Date.now() > nUntil) return false;
    await new Promise((f) => setTimeout(f, 2000));
  }
}

/**
 * Выполнить задание oJob ({ pack, plan }): распаковать нужное из архива,
 * поставить по шагам, проверить службы. Ход — в задании (fSaveJob), журнал —
 * в piot-install.log и в fLog. Ошибка шага ЛМ ЧЗ не останавливает
 * установку: без ЛМ ЧЗ не будет только проверки кодов офлайн.
 */
export async function pRunJob(oJob, { fLog = () => {}, sPlatform = process.platform } = {}) {
  const fJobLog = oJobLogger(fLog);
  const oPack = oReadPack(oJob.pack);
  if (oPack.error) throw new Error(oPack.error);
  const sWork = mkdtempSync(join(sPlatform === 'win32' ? sDataDir() : tmpdir(), 'piot-install-'));
  const aTodo = oJob.plan.filter((o) => o.action === 'install');
  oJob.state = 'running';
  oJob.startedAt = new Date().toISOString();
  fSaveJob(oJob);
  fJobLog(`Установка из ${oPack.name}: ${aTodo.map((o) => o.title).join(', ') || 'всё уже установлено'}`);
  fLogConsent(oJob, fJobLog);
  const aWarnings = [];
  try {
    const aWant = aTodo.map((o) => oPack[o.id]?.name).filter(Boolean);
    if (aWant.length) {
      fJobLog(`Распаковка: ${aWant.map((s) => s.split('/').pop()).join(', ')}`);
      await pExtractZip(oJob.pack, sWork, (s) => aWant.includes(s));
    }
    let aRunDebs = null;
    for (const oStep of aTodo) {
      oStep.status = 'running';
      fSaveJob(oJob);
      try {
        if (oStep.id === 'comproxy') {
          if (sPlatform === 'win32') await pInstallComproxyWindows(oJob, oStep, sWork, fJobLog);
          else await pInstallComproxyLinux(oJob, oStep, sWork, fJobLog);
        } else if (oPack.vendor === 'viki' && sPlatform === 'win32' && oStep.id === 'driver') {
          await pRunWindowsStep(oStep, join(sWork, ...oPack.driver.name.split('/')), fJobLog, { sVendor: 'viki' });
          fCopyDkktWindows(fJobLog);
        } else if (oPack.vendor === 'viki' && sPlatform !== 'win32' && (oStep.id === 'esm' || oStep.id === 'driver')) {
          // ЕСМ и модуль — пакеты из .run (сам .run не запускаем: см. untar.js).
          if (!aRunDebs) aRunDebs = aVikiRunDebs(join(sWork, ...oPack.esm.name.split('/')), sWork);
          const rDeb = oStep.id === 'esm' ? /\/esm_[\d.]+_amd64\.deb$/ : /\/esm-csi-dkkt_[^/]*\.deb$/;
          const sDeb = aRunDebs.find((s) => rDeb.test(s));
          if (!sDeb) throw new Error(`в ${basename(oPack.esm.name)} нет пакета`);
          fJobLog(`${oStep.title}: ${basename(sDeb)} (из ${basename(oPack.esm.name)})`);
          await pAptInstall([sDeb], fJobLog);
        } else if (oStep.id === 'driver' && oPack.vendor === 'poscenter') {
          await pInstallPoscenter(join(sWork, ...oPack.driver.name.split('/')), oPack.driver, sWork, fJobLog, { sDir: sPoscenterDir({ sPlatform }) });
        } else if (sPlatform === 'win32') {
          if (oStep.id === 'lm' && oStep.startOnly) await pStartWindowsLm(fJobLog);
          else if (oStep.id === 'lm') await pRunWindowsLm(await pLmDownload(sWork, fJobLog, { sPlatform }), fJobLog);
          else await pRunWindowsStep(oStep, join(sWork, ...oPack[oStep.id].name.split('/')), fJobLog);
        } else if (oStep.id === 'driver') {
          const sInner = join(sWork, ...oPack.driver.name.split('/'));
          const sDrv = join(sWork, 'driver');
          const { aCore, aExtra } = oAtolDebs(aZipEntries(sInner).map((o) => o.sName), oPack.driver.arch);
          if (aCore.some((s) => !s)) throw new Error(`в архиве драйвера нет пакетов для ${oPack.driver.arch}`);
          await pExtractZip(sInner, sDrv, (s) => aCore.includes(s) || aExtra.includes(s));
          fJobLog(`${oStep.title}: ${aCore.map((s) => s.split('/').pop()).join(', ')}`);
          await pAptInstall(aCore.map((s) => join(sDrv, ...s.split('/'))), fJobLog);
          if (aExtra.length) {
            // «Тест драйвера ККТ» — для проверки связи вручную; ему нужен Qt из
            // репозиториев. Не встал — не беда: серверу кассы он не нужен.
            try {
              await pAptInstall(aExtra.map((s) => join(sDrv, ...s.split('/'))), fJobLog);
            } catch (oError) {
              aWarnings.push(`«Тест драйвера ККТ» не установлен: ${oError.message}`);
              fJobLog(aWarnings[aWarnings.length - 1], 'warn');
            }
          }
        } else if (oStep.id === 'lm') {
          let sOsRelease = '';
          try { sOsRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* нет — как Debian */ }
          const sDeb = await pLmDownload(sWork, fJobLog, { sPlatform, sOsRelease });
          // Пакет regime спрашивает в postinst: логин, пароль, адрес сервера,
          // прокси — отвечаем на всё (пустой адрес — https://rsapi.crpt.ru).
          const sKind = sLmKind({ sPlatform, sOsRelease });
          const aLibs = [];
          for (let nRound = 0; ; nRound += 1) {
            try {
              await pAptInstall([...aLibs, sDeb], fJobLog, { sInput: `${S_LM_USER}\n${S_LM_PASSWORD}\n\n\n` });
              break;
            } catch (oError) {
              // Оператор собирает ЛМ ЧЗ под Ubuntu 22.04 и Debian 11: на других
              // выпусках (Debian 12–13 — 04.12.2026 на стенде) нет его библиотек.
              if (!oError.aMissing?.length) throw oError;
              if (oJob.lmCompat && nRound < 3) {
                aLibs.push(...await pCompatDebs(sKind, oError.aMissing, sWork, fJobLog));
                continue;
              }
              const sSystem = (/^PRETTY_NAME=["']?([^"'\n]*)/m.exec(sOsRelease) || [])[1] || 'эта система';
              oStep.missing = oError.aMissing;
              oStep.compatFrom = sCompatSystem(sKind);
              throw Object.assign(new Error(`${oError.message}. Оператор выпускает ЛМ ЧЗ для Ubuntu 22.04 и Debian 11, а здесь — ${sSystem}`), { bSystem: true });
            }
          }
        } else {
          const sDeb = join(sWork, ...oPack[oStep.id].name.split('/'));
          fJobLog(`${oStep.title}: ${basename(sDeb)}`);
          await pAptInstall([sDeb], fJobLog);
        }
        oStep.status = 'done';
        fJobLog(`${oStep.title}: ${oStep.startOnly ? 'запущен' : 'установлен'}`);
      } catch (oError) {
        oStep.status = 'failed';
        oStep.error = oError.message;
        if (oStep.id !== 'lm') throw new Error(oError.message.startsWith(oStep.title) ? oError.message : `${oStep.title}: ${oError.message}`);
        // Не та система — вручную тоже не встанет: варианты — на странице
        // (другой компьютер или библиотеки из Debian 11 / Ubuntu 22.04).
        aWarnings.push(oError.bSystem
          ? `ЛМ ЧЗ не установлен: ${oError.message}. Варианты — на странице сервера кассы, шаг «Установка»`
          : `ЛМ ЧЗ не установлен: ${oError.message}. Установите его вручную — инструкция на docs.kktsite.ru/marking/lm`);
        fJobLog(aWarnings[aWarnings.length - 1], 'warn');
      }
      fSaveJob(oJob);
    }
    // Проверка: службы подняли свои порты.
    // Посцентр: :4042 поднимет сам агент, когда загрузит драйвер, — после перезапуска.
    const aChecks = [['grpc', 'служба atol-grpc-service'], ['esm', 'оркестратор ЕСМ'], ['controller', 'контроллер ЛМ ЧЗ'], ['lm', 'ЛМ ЧЗ']]
      // Вики: :4041 поднимает DkktAgent внутри КОМ-прокси, когда тот держит ККТ, — после перевода ККТ на КОМ-прокси.
      .filter(([sKey]) => !(sKey === 'grpc' && oPack.vendor !== 'atol'));
    // Windows: atol-grpc-service падает (06.12.2026, ДТО 10.10.9.20: при установке
    // через 8 с, потом через ~5 мин после запуска), а перезапуска при сбое у неё
    // нет — ЕСМ теряет ККТ. Включаем перезапуск через 5 с.
    if (process.platform === 'win32' && oPack.vendor === 'atol') {
      const { nCode } = await pRun('sc.exe', ['failure', 'atol-grpc-service', 'reset=', '86400', 'actions=', 'restart/5000/restart/5000/restart/5000'], { nTimeoutMs: 30e3 }).catch(() => ({ nCode: -1 }));
      fJobLog(`служба atol-grpc-service: перезапуск при сбое ${nCode === 0 ? 'включён' : `не включён (sc failure: код ${nCode})`}`, nCode === 0 ? 'info' : 'warn');
    }
    for (const [sKey, sName] of aChecks) {
      let bOk = await pWaitPort(O_PORTS[sKey], sKey === 'lm' ? 90e3 : 60e3);
      // Windows: atol-grpc-service падает сразу после установки драйвера
      // (06.12.2026, ДТО 10.10.9.20: «служба неожиданно прервана» через 8 с),
      // а перезапуска при сбое у неё нет. Вручную стартует нормально — запускаем.
      if (!bOk && sKey === 'grpc') {
        const [sCmd, aArgs] = process.platform === 'win32' ? ['sc.exe', ['start', 'atol-grpc-service']] : ['systemctl', ['start', 'atol-grpc-service']];
        const { nCode } = await pRun(sCmd, aArgs, { nTimeoutMs: 60e3 }).catch(() => ({ nCode: -1 }));
        fJobLog(`${sName} не отвечает — запускаю её (${sCmd} start: код ${nCode})`, 'warn');
        bOk = await pWaitPort(O_PORTS[sKey], 30e3);
      }
      fJobLog(`Проверка: ${sName} (порт ${O_PORTS[sKey]}) — ${bOk ? 'отвечает' : 'не отвечает'}`, bOk ? 'info' : 'warn');
      if (!bOk && sKey !== 'lm') aWarnings.push(`${sName} не отвечает на порту ${O_PORTS[sKey]}`);
    }
    oJob.state = 'done';
    oJob.warnings = aWarnings;
    fJobLog(aWarnings.length ? `Установка завершена с замечаниями: ${aWarnings.length}` : 'Установка завершена');
  } catch (oError) {
    oJob.state = 'failed';
    oJob.error = oError.message;
    oJob.warnings = aWarnings;
    fJobLog(`Установка прервана: ${oError.message}`, 'warn');
  } finally {
    oJob.finishedAt = new Date().toISOString();
    fSaveJob(oJob);
    try { rmSync(sWork, { recursive: true, force: true }); } catch { /* временные файлы — не страшно */ }
  }
  return oJob;
}

/**
 * Задание, ждущее выполнения при запуске агента (Windows: агент перезапустился
 * в режиме установки), или null. Застрявшее в «running» (агент упал, ПК
 * выключили посреди установки) — помечается прерванным.
 */
export function oPendingJob() {
  const oJob = oReadJob();
  if (!oJob) return null;
  if (oJob.state === 'pending') return oJob;
  if (oJob.state === 'running') {
    oJob.state = 'failed';
    oJob.error = 'Установка прервана: сервер кассы перезапустился посреди неё. Запустите установку ещё раз';
    oJob.finishedAt = new Date().toISOString();
    try { fSaveJob(oJob); } catch { /* нет доступа */ }
  }
  return null;
}

/** Linux: строка команды для терминала (пути — в одинарных кавычках). */
export function sLinuxCommand({ sNode, sMain, sData, sPack, bLmCompat = false }) {
  const fQ = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  // Команду страница показывает только после галки согласия — флаг и есть это согласие.
  return `sudo ${fQ(sNode)} ${fQ(sMain)} piot-install --accept-license${bLmCompat ? ' --lm-compat' : ''} --data ${fQ(sData)} ${fQ(sPack)}`;
}

/** Ссылки на условия: оферта АО «ЕСП» (на неё ссылается соглашение ЕСМ, п. 5), страница ЛМ ЧЗ оператора. */
export const S_ESP_OFFER = 'https://lk.ao-esp.ru/oferta';
const S_ESM_LICENSE = 'opt/esp/esm/bin/Правила использования программных продуктов.txt';
const oLicenseCache = new Map();

/**
 * Текст лицензионного соглашения ЕСМ из архива пользователя (на свой сайт его
 * не копируем). Linux — из deb ЕСМ (dpkg-deb); Windows — установщик NSIS
 * сжат, текста не достать: '' (страница даёт ссылку на оферту).
 */
export async function pPackLicense(sPack, { aPacks = aKnownPacks() } = {}) {
  // Только архив из списка (не любой файл по пути из запроса).
  if (!aPacks.some((o) => o.path === sPack)) return '';
  const oPack = oReadPack(sPack);
  if (oPack.error || oPack.os !== 'linux' || !oPack.esm) return '';
  const sKey = `${sPack}|${oPack.mtime}`;
  if (oLicenseCache.has(sKey)) return oLicenseCache.get(sKey);
  const sWork = mkdtempSync(join(tmpdir(), 'kktsite-esm-lic-'));
  let sText = '';
  try {
    await pExtractZip(sPack, sWork, (s) => s === oPack.esm.name);
    let sDeb = join(sWork, ...oPack.esm.name.split('/'));
    // Вики: deb ЕСМ — внутри .run.
    if (oPack.esm.fromRun) sDeb = aVikiRunDebs(sDeb, sWork).find((s) => /\/esm_[\d.]+_amd64\.deb$/.test(s)) || '';
    const sOut = join(sWork, 'x');
    const { nCode } = await pRun('dpkg-deb', ['-x', sDeb, sOut], { nTimeoutMs: 120e3 });
    if (nCode === 0) sText = readFileSync(join(sOut, ...S_ESM_LICENSE.split('/')), 'utf8').replace(/\r\n/g, '\n').trim();
  } catch { /* нет dpkg-deb или файла — только оферта */ } finally {
    rmSync(sWork, { recursive: true, force: true });
  }
  oLicenseCache.set(sKey, sText);
  return sText;
}

/** Согласие с условиями — в журнал установки: кто, когда, из какого архива. */
function fLogConsent(oJob, fJobLog) {
  if (oJob.licenseAcceptedAt) fJobLog(`Условия лицензий устанавливаемых программ приняты ${oJob.licenseAcceptedBy || ''} ${oJob.licenseAcceptedAt} (архив ${basename(oJob.pack)}; оферта АО «ЕСП» ${S_ESP_OFFER})`.replace(/\s+/g, ' '));
}

/**
 * sudo kktsite-agent piot-install [--data <каталог данных агента>] [<архив>]
 * Linux: поставить ТС ПИоТ из архива ЕСП (без архива — новейший из «Загрузок»
 * пользователя, вызвавшего sudo) и перезапустить службу агента.
 */
export async function pPiotInstallCommand(aArgs, { pAsk = pAskTty } = {}) {
  let sPack = '';
  let bAccepted = false;
  let bLmCompat = false;
  let sVikiPort = '';
  for (let n = 0; n < aArgs.length; n += 1) {
    if (aArgs[n] === '--accept-license') bAccepted = true;
    else if (aArgs[n] === '--lm-compat') bLmCompat = true;
    else if (aArgs[n] === '--viki-port') sVikiPort = aArgs[++n] || '';
    else if (aArgs[n] === '--data') process.env.KKT_AGENT_DATA = aArgs[++n] || '';
    else if (aArgs[n].startsWith('--data=')) process.env.KKT_AGENT_DATA = aArgs[n].slice(7);
    else if (!sPack) sPack = aArgs[n];
    else throw new Error(`Лишний параметр: ${aArgs[n]}`);
  }
  if (process.platform !== 'linux') throw new Error('Команда piot-install — для Linux. На Windows установка запускается кнопкой на странице сервера кассы');
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new Error('Нужны права администратора: sudo kktsite-agent piot-install …');
  if (!sPack) {
    let sHome = '';
    try {
      const sUser = process.env.SUDO_USER;
      sHome = (readFileSync('/etc/passwd', 'utf8').split('\n').map((s) => s.split(':')).find((a) => a[0] === sUser) || [])[5] || '';
    } catch { /* нет — только явный путь */ }
    sPack = (sHome && aFindPacks({ sHome }).map((o) => o.path).find((s) => !oReadPack(s).error)) || '';
    if (!sPack) throw new Error('Архив ЕСМ (esmpack_linux64_….zip) не найден в «Загрузках» — укажите путь: sudo kktsite-agent piot-install <архив>');
  }
  if (!existsSync(sPack) || !statSync(sPack).isFile()) throw new Error(`Нет файла ${sPack}`);
  const oPack = oReadPack(sPack);
  if (oPack.error) throw new Error(oPack.error);
  if (!bAccepted) {
    console.log(`Будут установлены программы АО «ЕСП» и производителя ККТ на их условиях: лицензионное соглашение ЕСМ (в пакете ЕСМ, ${S_ESM_LICENSE.split('/').pop()}), оферта ${S_ESP_OFFER}, условия драйвера ККТ (для Вики — КОМ-прокси Кристалла, crystals.ru) и ЛМ ЧЗ.`);
    if (!/^(y|yes|д|да)$/i.test((await pAsk('Принимаете условия? [y/N] ')).trim())) throw new Error('Условия не приняты — установка отменена (или запустите с --accept-license)');
  }
  const fLog = (s) => console.log(s);
  const oHave = await pInstalled({ sPlatform: 'linux' });
  let sOsRelease = '';
  try { sOsRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* нет */ }
  const aPlan = aPiotPlan(oPack, oHave, { sLmFile: sPickLmFile('', sLmKind({ sOsRelease })) });
  fResetJobLog();
  const sNow = new Date().toISOString();
  const oJob = { state: 'pending', pack: sPack, plan: aPlan, createdAt: sNow, by: 'command', ...(bLmCompat ? { lmCompat: true } : {}), ...(sVikiPort ? { vikiPort: sVikiPort } : {}), licenseAcceptedAt: sNow, licenseAcceptedBy: `${process.env.SUDO_USER || 'root'} (команда)` };
  for (const oStep of aPlan) console.log(`${oStep.action === 'install' ? '+' : '='} ${oStep.title} ${oStep.version}${oStep.note ? ` (${oStep.note})` : ''}`);
  await pRunJob(oJob, { fLog, sPlatform: 'linux' });
  // Новый драйвер агент загрузит только после перезапуска.
  if (existsSync('/etc/systemd/system/kktsite-agent.service')) {
    const { nCode } = await pRun('systemctl', ['restart', 'kktsite-agent']);
    console.log(nCode === 0 ? 'Сервер кассы перезапущен' : 'Перезапустите сервер кассы: sudo systemctl restart kktsite-agent');
  }
  if (oJob.state !== 'done') throw new Error(oJob.error || 'Установка не завершена');
  return oJob.warnings?.length ? `Готово, с замечаниями:\n${oJob.warnings.join('\n')}` : 'Готово: ТС ПИоТ установлен. Дальше — страница сервера кассы, вкладка «Маркировка», блок «ЕСМ АО «ЕСП» — настройка»';
}

// ——— для страницы агента (server.js) ———

export class PiotInstallError extends Error {}

/** Вопрос в терминале; не терминал — пустой ответ (отказ). */
async function pAskTty(sQuestion) {
  if (!process.stdin.isTTY) return '';
  const { createInterface } = await import('node:readline');
  const oRl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((fDone) => oRl.question(sQuestion, fDone));
  } finally {
    oRl.close();
  }
}

const sUploadDir = () => join(sDataDir(), 'piot');
const N_MAX_PACK = 2 * 1024 ** 3;

/** Архивы ЕСП, которые видит агент: в «Загрузках» и загруженный со страницы. */
function aKnownPacks() {
  return aFindPacks({ sUploadDir: sUploadDir() }).map((o) => {
    const oInfo = oReadPack(o.path);
    return { path: o.path, name: o.name, size: o.size, mtime: o.mtime, os: oInfo.os, vendor: oInfo.vendor, vendorName: oInfo.vendorName, version: oInfo.version, error: oInfo.error };
  });
}

// Терминалы рабочего стола: как передать им программу (одним путём к скрипту).
const A_TERMINALS = [
  ['x-terminal-emulator', ['-e']], ['gnome-terminal', ['--']], ['konsole', ['-e']], ['xfce4-terminal', ['-x']],
  ['mate-terminal', ['-x']], ['lxterminal', ['-e']], ['xterm', ['-e']],
];

/** Терминал, который есть в системе: [путь, аргументы] или null. */
export function aFindTerminal({ fExists = existsSync, sPath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin' } = {}) {
  const aDirs = [...new Set([...sPath.split(':').filter(Boolean), '/usr/bin', '/bin'])];
  for (const [sName, aArgs] of A_TERMINALS) {
    const sDir = aDirs.find((s) => fExists(posix.join(s, sName)));
    if (sDir) return [posix.join(sDir, sName), aArgs];
  }
  return null;
}

/** Скрипт для окна терминала: команда установки и пауза, чтобы итог не закрылся. */
export function sTerminalScript(sCommand) {
  return `#!/bin/sh
echo 'Установка ТС ПИоТ (сервер кассы). Нужны права администратора — введите пароль, когда sudo спросит.'
echo
${sCommand}
echo
printf '%s' 'Готово — нажмите Enter, чтобы закрыть окно. '
read _
`;
}

/**
 * Linux: открыть окно терминала на рабочем столе пользователя службы с
 * командой установки. Служба агента окна открыть не может (нет связи с
 * рабочим столом, sudo запрещён — NoNewPrivileges), поэтому терминал
 * запускает менеджер служб пользователя (systemd-run --user): окно — в его
 * сеансе, sudo в нём спросит пароль как обычно. Не вышло (нет сеанса,
 * терминала, рабочий стол не передал DISPLAY) — ошибка, страница оставляет
 * команду для копирования.
 */
export async function pOpenInstallTerminal({ sPack, bAccepted = false, bLmCompat = false }) {
  if (process.platform !== 'linux') throw new PiotInstallError('Окно терминала — только на Linux');
  if (!bAccepted) throw new PiotInstallError('Примите условия лицензий устанавливаемых программ — галка перед кнопкой');
  const oKnown = aKnownPacks().find((o) => o.path === sPack);
  if (!oKnown) throw new PiotInstallError('Архив не найден — выберите его из списка или загрузите заново');
  if (oKnown.error) throw new PiotInstallError(oKnown.error);
  const oJob = oReadJob();
  if (oJob && ['pending', 'running'].includes(oJob.state)) throw new PiotInstallError('Установка уже идёт');
  const aTerm = aFindTerminal();
  if (!aTerm) throw new PiotInstallError('Терминал не найден — выполните команду ниже в терминале сами');
  const sScript = join(sDataDir(), 'piot-install-terminal.sh');
  mkdirSync(sDataDir(), { recursive: true });
  writeFileSync(sScript, sTerminalScript(sCommandFor(sPack, { bLmCompat })), { mode: 0o700 });
  chmodSync(sScript, 0o700);
  const sRuntime = `/run/user/${process.getuid()}`;
  const { nCode, sOut } = await pRun('systemd-run', ['--user', '--collect', '--quiet', `--unit=kktsite-piot-install-${Date.now()}`,
    aTerm[0], ...aTerm[1], sScript], {
    nTimeoutMs: 15e3,
    oEnv: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || sRuntime, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${sRuntime}/bus` },
  }).catch((oError) => ({ nCode: -1, sOut: oError.message }));
  if (nCode !== 0) {
    throw new PiotInstallError(`Окно терминала не открылось (нужен вход в рабочий стол под пользователем сервера кассы): ${sOut.trim().split('\n').pop() || `код ${nCode}`}. Выполните команду ниже в терминале сами`);
  }
  return { terminal: basename(aTerm[0]) };
}

/** Команда Linux для архива sPack: тем же node и main.js, что служба. */
function sCommandFor(sPack, { bLmCompat = false } = {}) {
  const oLayout = oInstallLayout();
  return sLinuxCommand({
    bLmCompat,
    sNode: oLayout?.sCurrentNode ?? process.execPath,
    sMain: oLayout?.sCurrentMain ?? join(dirname(fileURLToPath(import.meta.url)), 'main.js'),
    sData: sDataDir(),
    sPack,
  });
}

/**
 * Состояние для страницы: { platform, packs, pack, plan, job, log, command }.
 * sPack — выбранный на странице архив (из packs); не выбран — новейший
 * подходящий. sDriverVersion — загруженный агентом драйвер АТОЛ (Windows).
 */
export async function pInstallState({ sPack = '', sVendor = '', sDriverVersion = '', bInstalling = false } = {}) {
  const sPlatform = process.platform;
  const oResult = {
    platform: sPlatform === 'win32' ? 'windows' : sPlatform === 'darwin' ? 'macos' : sPlatform,
    installing: bInstalling,
    packs: [],
    pack: null,
    plan: [],
    job: oReadJob(),
    log: sReadJobLog(),
    command: '',
    error: '',
  };
  if (sPlatform !== 'win32' && sPlatform !== 'linux') {
    oResult.error = 'ТС ПИоТ ЕСМ для этой системы нет: установите сервер кассы и ЕСМ на компьютер с Windows или Linux';
    return oResult;
  }
  oResult.packs = aKnownPacks();
  // Архив не выбран — подходящий для производителя ККТ из мастера (vendor — как в архиве: atol, poscenter).
  oResult.pack = (sPack && oResult.packs.find((o) => o.path === sPack))
    || (sVendor && oResult.packs.find((o) => !o.error && o.vendor === sVendor))
    || oResult.packs.find((o) => !o.error) || oResult.packs[0] || null;
  if (bInstalling || !oResult.pack || oResult.pack.error) return oResult;
  try {
    const oPack = oReadPack(oResult.pack.path);
    let sOsRelease = '';
    if (sPlatform === 'linux') try { sOsRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* нет */ }
    oResult.plan = aPiotPlan(oPack, await pInstalled({ sDriverVersion }), { sLmFile: sPickLmFile('', sLmKind({ sOsRelease })) });
    if (sPlatform === 'linux') oResult.command = sCommandFor(oResult.pack.path);
    // ЛМ ЧЗ не встал из-за системы (нет его библиотек) — страница предложит
    // выбор: другой компьютер или библиотеки из той системы, под которую он собран.
    const oLmStep = oResult.job?.plan?.find((o) => o.id === 'lm' && o.missing?.length);
    if (sPlatform === 'linux' && oLmStep && oResult.plan.some((o) => o.id === 'lm' && o.action === 'install')) {
      oResult.lmMissing = { libs: oLmStep.missing, from: oLmStep.compatFrom || 'Debian 11' };
      oResult.commandCompat = sCommandFor(oResult.pack.path, { bLmCompat: true });
    }
  } catch (oError) {
    oResult.error = oError.message;
  }
  return oResult;
}

/**
 * Windows: записать задание установки из архива sPack (только из найденных
 * агентом — не произвольный путь). Дальше агент перезапускается и выполняет
 * его в режиме установки (main.js).
 */
export async function pStartJob({ sPack, sDriverVersion = '', bAccepted = false, sBy = '' }) {
  if (!bAccepted) throw new PiotInstallError('Примите условия лицензий устанавливаемых программ — галка перед кнопкой «Установить»');
  if (process.platform !== 'win32') throw new PiotInstallError('На Linux установка — командой в терминале (она показана на странице)');
  const oKnown = aKnownPacks().find((o) => o.path === sPack);
  if (!oKnown) throw new PiotInstallError('Архив не найден — выберите его из списка или загрузите заново');
  const oPack = oReadPack(sPack);
  if (oPack.error) throw new PiotInstallError(oPack.error);
  const oJob = oReadJob();
  if (oJob && (oJob.state === 'pending' || oJob.state === 'running')) throw new PiotInstallError('Установка уже идёт');
  const aPlan = aPiotPlan(oPack, await pInstalled({ sDriverVersion }), { sLmFile: sPickLmFile('', sLmKind()) });
  if (!aPlan.some((o) => o.action === 'install')) throw new PiotInstallError('Всё из этого архива уже установлено');
  fResetJobLog();
  const sNow = new Date().toISOString();
  const oNew = { state: 'pending', pack: sPack, plan: aPlan, createdAt: sNow, by: 'page', licenseAcceptedAt: sNow, licenseAcceptedBy: sBy ? `${sBy} (страница)` : 'страница' };
  fSaveJob(oNew);
  return oNew;
}

/**
 * Сохранить архив, загруженный со страницы (тело запроса — сам файл), в
 * каталог данных агента. Хранится один — последний. Не архив ЕСП — ошибка.
 */
export async function pSavePack(oReq, sName) {
  if (!S_PACK_RE.test(sName) || /[\\/]/.test(sName) || sName.length > 200) {
    throw new PiotInstallError('Нужен архив из кабинета ЕСП вида esmpack_<система>_<версия>.zip');
  }
  const nLength = Number(oReq.headers['content-length'] || 0);
  if (nLength > N_MAX_PACK) throw new PiotInstallError('Архив больше 2 ГБ — это не дистрибутив ЕСМ');
  const sDir = sUploadDir();
  mkdirSync(sDir, { recursive: true });
  const sPart = join(sDir, `${sName}.part`);
  let nSize = 0;
  oReq.on('data', (oChunk) => {
    nSize += oChunk.length;
    if (nSize > N_MAX_PACK) oReq.destroy(new PiotInstallError('Архив больше 2 ГБ — это не дистрибутив ЕСМ'));
  });
  try {
    await pipeline(oReq, createWriteStream(sPart));
  } catch (oError) {
    rmSync(sPart, { force: true });
    throw oError instanceof PiotInstallError ? oError : new PiotInstallError(`Архив не загрузился: ${oError.message}`);
  }
  const oPack = oReadPack(sPart);
  if (oPack.error && !oPack.os) {
    rmSync(sPart, { force: true });
    throw new PiotInstallError(oPack.error);
  }
  for (const sOld of readdirSync(sDir)) if (sOld !== `${sName}.part`) rmSync(join(sDir, sOld), { force: true });
  const sPath = join(sDir, sName);
  renameSync(sPart, sPath);
  return { path: sPath };
}
