// Установка ТС ПИоТ «ЕСМ» АО «ЕСП» из агента — «под ключ» (итерация 1: ККТ
// АТОЛ, Windows и Linux). Пользователь только скачивает архив в кабинете ЕСП
// (piot-pack.js), остальное — здесь, по шагам:
//   1. драйвер ККТ АТОЛ с компонентами для ЕСМ (служба atol-grpc-service),
//      той же разрядности, что сервер кассы;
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
import { appendFileSync, chownSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline, rmSync } from './fsx.js';
import { pHttpFetch } from './http-fetch.js';
import { aFindPacks, nCompareDotted, oReadPack, S_PACK_RE, sDebArch } from './piot-pack.js';
import { fWriteJson, sDataDir, vReadJson } from './store.js';
import { aZipEntries, pExtractZip } from './unzip.js';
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
  if (sPlatform === 'linux') {
    const o = await pDebVersions(['libfptr10', 'atol-grpc-service', 'esm', 'esm-lm-controller', 'regime']);
    return {
      driver: { version: o.libfptr10 || '', grpc: Boolean(o['atol-grpc-service']) },
      esm: o.esm || '',
      controller: o['esm-lm-controller'] || '',
      lm: o.regime || '',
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
    aSteps.push({ id: sId, title: sTitle + sExtra, version: sNeed, action: sAction, note: sNote });
  };
  // Драйвер: та же версия, но без службы для ЕСМ (обычный драйвер АТОЛ) —
  // переставить: компонент «Интеграционные компоненты для ЕСМ» нужен ЕСМ.
  const oDriver = oHave.driver || {};
  const sBits = oPack.driver?.bits ? `, ${oPack.driver.bits} бита` : '';
  fVersioned('driver', 'Драйвер ККТ АТОЛ', oPack.driver, oDriver.version && oDriver.grpc ? oDriver.version : '', sBits);
  if (oDriver.version && !oDriver.grpc) aSteps[0].note = `установлен ${oDriver.version} без компонентов для ЕСМ — переустановка`;
  fVersioned('esm', 'ЕСМ', oPack.esm, oHave.esm);
  fVersioned('controller', 'Контроллер ЛМ ЧЗ', oPack.controller, oHave.controller);
  const oLm = {
    id: 'lm',
    title: 'ЛМ ЧЗ',
    version: sLmFileVersion(sLmFile),
    action: oHave.lm ? 'skip' : 'install',
    note: oHave.lm ? `${oHave.lm === true ? 'уже установлен' : `установлен ${oHave.lm}`} — логин и пароль прежние` : `с сайта «Честного знака», логин и пароль — ${S_LM_USER}`,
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
function pRun(sFile, aArgs, { sInput = null, nTimeoutMs = 30 * 60e3, oEnv } = {}) {
  return new Promise((fResolve, fReject) => {
    const oChild = spawn(sFile, aArgs, { windowsHide: true, env: oEnv ? { ...process.env, ...oEnv } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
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

// Установщики из архива запускаются от SYSTEM — только с действительной
// подписью АО «ЕСП» (так подписаны и ЕСМ, и контроллер, и драйвер АТОЛ в
// архиве; сертификат — GlobalSign). Иначе подложенный в «Загрузки» архив
// выполнил бы что угодно с правами системы.
const A_SIGNERS = [/\bO="?JSC ESP\b/i];

export function sSignatureProblem(sOutput, aSigners = A_SIGNERS) {
  const [sStatus = '', sSubject = ''] = String(sOutput).trim().split('|');
  if (sStatus !== 'Valid') return `подпись файла недействительна (${sStatus || 'нет ответа PowerShell'})`;
  if (!aSigners.some((r) => r.test(sSubject))) return `файл подписан не АО «ЕСП» (${sSubject})`;
  return '';
}

// Установщики ЕСП, выпущенные без подписи, — по SHA-256 файла: контроллер ЛМ
// ЧЗ в архиве 1.6.3.0.123 не подписан (в 1.6.4.3 — уже подписан).
const O_KNOWN_UNSIGNED = {
  e5f30c9ed0233bd2c02ae712f642071748656be5a44278266574353a24fe6af4: 'esm-lm-controller_1.6.3.0-windows-setup.exe (esmpack_windows_1.6.3.0.123)',
};

/** SHA-256 файла потоком (установщики — сотни мегабайт). */
async function pSha256(sFile) {
  const oHash = createHash('sha256');
  await pipeline(createReadStream(sFile), oHash);
  return oHash.digest('hex');
}

export function bKnownUnsigned(sSha256) {
  return Object.prototype.hasOwnProperty.call(O_KNOWN_UNSIGNED, sSha256);
}

async function pCheckSignature(sFile, fJobLog = () => {}) {
  const sSha256 = await pSha256(sFile);
  if (bKnownUnsigned(sSha256)) {
    fJobLog(`${basename(sFile)}: без подписи, но совпадает с известным файлом ЕСП (${O_KNOWN_UNSIGNED[sSha256]}, SHA-256 ${sSha256.slice(0, 12)}…)`);
    return;
  }
  // Путь — через переменную окружения: без экранирования в командной строке.
  const { nCode, sOut } = await pRun('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "$s = Get-AuthenticodeSignature -FilePath $env:KKT_AGENT_SIGNED_FILE; Write-Output ($s.Status.ToString() + '|' + $s.SignerCertificate.Subject)"],
  { oEnv: { KKT_AGENT_SIGNED_FILE: sFile }, nTimeoutMs: 120e3 });
  const sProblem = nCode === 0 ? sSignatureProblem(sOut) : `PowerShell не проверил подпись (код ${nCode})`;
  if (sProblem) throw new Error(`${basename(sFile)}: ${sProblem} — не запускаю`);
}

async function pRunWindowsStep(oStep, sFile, fJobLog) {
  await pCheckSignature(sFile, fJobLog);
  const aArgs = oStep.id === 'driver' ? ['/S', '/AcceptLicense'] : ['/S'];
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
  const { nCode } = await pRun('msiexec', aArgs);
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
  const aWarnings = [];
  try {
    const aWant = aTodo.map((o) => oPack[o.id]?.name).filter(Boolean);
    if (aWant.length) {
      fJobLog(`Распаковка: ${aWant.map((s) => s.split('/').pop()).join(', ')}`);
      await pExtractZip(oJob.pack, sWork, (s) => aWant.includes(s));
    }
    for (const oStep of aTodo) {
      oStep.status = 'running';
      fSaveJob(oJob);
      try {
        if (sPlatform === 'win32') {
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
          try {
            await pAptInstall([sDeb], fJobLog, { sInput: `${S_LM_USER}\n${S_LM_PASSWORD}\n\n\n` });
          } catch (oError) {
            // Оператор собирает ЛМ ЧЗ под Ubuntu 22.04 и Debian 11: на других
            // выпусках (Debian 12–13 — 04.12.2026 на стенде) нет его библиотек.
            if (!oError.aMissing?.length) throw oError;
            const sSystem = (/^PRETTY_NAME=["']?([^"'\n]*)/m.exec(sOsRelease) || [])[1] || 'эта система';
            throw new Error(`${oError.message}. Оператор выпускает ЛМ ЧЗ для Ubuntu 22.04 и Debian 11, а здесь — ${sSystem}`);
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
        aWarnings.push(`ЛМ ЧЗ не установлен: ${oError.message}. Установите его вручную — инструкция на docs.kktsite.ru/marking/lm`);
        fJobLog(aWarnings[aWarnings.length - 1], 'warn');
      }
      fSaveJob(oJob);
    }
    // Проверка: службы подняли свои порты.
    const aChecks = [['grpc', 'служба atol-grpc-service'], ['esm', 'оркестратор ЕСМ'], ['controller', 'контроллер ЛМ ЧЗ'], ['lm', 'ЛМ ЧЗ']];
    for (const [sKey, sName] of aChecks) {
      const bOk = await pWaitPort(O_PORTS[sKey], sKey === 'lm' ? 90e3 : 60e3);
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
export function sLinuxCommand({ sNode, sMain, sData, sPack }) {
  const fQ = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `sudo ${fQ(sNode)} ${fQ(sMain)} piot-install --data ${fQ(sData)} ${fQ(sPack)}`;
}

/**
 * sudo kktsite-agent piot-install [--data <каталог данных агента>] [<архив>]
 * Linux: поставить ТС ПИоТ из архива ЕСП (без архива — новейший из «Загрузок»
 * пользователя, вызвавшего sudo) и перезапустить службу агента.
 */
export async function pPiotInstallCommand(aArgs) {
  let sPack = '';
  for (let n = 0; n < aArgs.length; n += 1) {
    if (aArgs[n] === '--data') process.env.KKT_AGENT_DATA = aArgs[++n] || '';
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
  const fLog = (s) => console.log(s);
  const oHave = await pInstalled({ sPlatform: 'linux' });
  let sOsRelease = '';
  try { sOsRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* нет */ }
  const aPlan = aPiotPlan(oPack, oHave, { sLmFile: sPickLmFile('', sLmKind({ sOsRelease })) });
  fResetJobLog();
  const oJob = { state: 'pending', pack: sPack, plan: aPlan, createdAt: new Date().toISOString(), by: 'command' };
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

const sUploadDir = () => join(sDataDir(), 'piot');
const N_MAX_PACK = 2 * 1024 ** 3;

/** Архивы ЕСП, которые видит агент: в «Загрузках» и загруженный со страницы. */
function aKnownPacks() {
  return aFindPacks({ sUploadDir: sUploadDir() }).map((o) => {
    const oInfo = oReadPack(o.path);
    return { path: o.path, name: o.name, size: o.size, mtime: o.mtime, os: oInfo.os, vendorName: oInfo.vendorName, version: oInfo.version, error: oInfo.error };
  });
}

/** Команда Linux для архива sPack: тем же node и main.js, что служба. */
function sCommandFor(sPack) {
  const oLayout = oInstallLayout();
  return sLinuxCommand({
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
export async function pInstallState({ sPack = '', sDriverVersion = '', bInstalling = false } = {}) {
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
  oResult.pack = (sPack && oResult.packs.find((o) => o.path === sPack)) || oResult.packs.find((o) => !o.error) || oResult.packs[0] || null;
  if (bInstalling || !oResult.pack || oResult.pack.error) return oResult;
  try {
    const oPack = oReadPack(oResult.pack.path);
    let sOsRelease = '';
    if (sPlatform === 'linux') try { sOsRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* нет */ }
    oResult.plan = aPiotPlan(oPack, await pInstalled({ sDriverVersion }), { sLmFile: sPickLmFile('', sLmKind({ sOsRelease })) });
    if (sPlatform === 'linux') oResult.command = sCommandFor(oResult.pack.path);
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
export async function pStartJob({ sPack, sDriverVersion = '' }) {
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
  const oNew = { state: 'pending', pack: sPack, plan: aPlan, createdAt: new Date().toISOString(), by: 'page' };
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
