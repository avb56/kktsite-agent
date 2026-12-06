// КОМ-прокси Кристалла (ComProxy, «Кристалл Сервис Интеграция») — связь ЕСМ
// с ККТ Вики Принт по инструкции АО «ЕСП» «ЕСМ + Дримкас ComProxy» (v1.8):
//
//   Вики (USB) ⇄ КОМ-прокси ⇄ пара виртуальных портов ⇄ агент (kkt-core)
//                    └─ DkktAgent.jar (модуль ЕСП) — gRPC :4041/:4042 для ЕСМ
//
// КОМ-прокси держит физический порт ККТ и сам ведёт обмен с ОФД, ОИСМ и ОКП
// (IP — по адресам из настроек 77, 203, 93 ККТ): посылки обмена до агента не
// доходят, и kkt-core выключать ничего не нужно — у Вики обмен начинает ККТ.
// Агент говорит с ККТ через второй конец пары, как через обычный COM-порт.
//
// Режим TCP (start_pos_ip, pos_tcp_port) не берём: виртуальную пару КОМ-прокси
// открывает и в нём, а TCP слушает на всех адресах (стенд, 05.12.2026).
//
// Откуда: страница загрузок Кристалла (S_PAGE) — агент берёт самую новую
// версию для своей ОС; страница поменялась — известная ссылка.
//   Linux:   COMProxy-<в>-Linux.rar → install_comproxy64_<в>_<сборка>.sh —
//            скрипт с tar.gz (каталог /opt/comproxy с JRE). Сам скрипт не
//            запускаем: под bash, а начинается с #!/bin/sh — на Debian (dash)
//            не ставит ничего, и служба у него — init.d. Своё: пара socat в
//            /run/kktsite-comproxy и две службы systemd.
//   Windows: ComProxyWindows_Agent_<в>_<сборка>.zip → C:\ComProxy, com0com,
//            служба ComProxySrv (procrun) — шаги install.cmd (сам он ждёт
//            нажатия клавиши).

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { nCompareDotted } from './piot-pack.js';

export const S_PAGE = 'https://crystals.ru/service/downloads/fiskalnyy-registrator-i-printer-chekov/kkt-pirit-2f/';
const S_SITE = 'https://crystals.ru';

// Страница Кристалла, 05.12.2026.
const O_FALLBACK = {
  windows: '/upload/iblock/3c0/bvbljsoim3viekw4hisqkr7fm9oo9rbw/ComProxyWindows_Agent_3.3.9_231.zip',
  linux: '/upload/iblock/3d5/kjyj3yegixco7ap14no30s3u2sunpcjk/COMProxy-3.3.9-Linux.rar',
};
const O_RE = {
  windows: /ComProxyWindows(?:_Agent)?_([\d.]+)_\d+\.zip$/i,
  linux: /COMProxy-([\d.]+)-Linux\.rar$/i,
};
/** Нужен ComProxy не ниже 3.3.8: в нём загрузка DkktAgent (инструкция ЕСП). */
export const S_MIN_VERSION = '3.3.8';

/**
 * Архив КОМ-прокси для ОС ('windows' | 'linux') со страницы Кристалла:
 * { url, name, version } — новейший; на странице нет — известный.
 */
export function oPickComproxy(sHtml, sOs) {
  const rRe = O_RE[sOs];
  let sBest = '';
  let sVersion = '';
  for (const aMatch of String(sHtml).matchAll(/href="([^"]+)"/g)) {
    const sHref = aMatch[1];
    const aVer = rRe.exec(sHref);
    if (aVer && nCompareDotted(aVer[1], S_MIN_VERSION) >= 0 && (!sBest || nCompareDotted(aVer[1], sVersion) > 0)) {
      sBest = sHref;
      sVersion = aVer[1];
    }
  }
  if (!sBest) {
    sBest = O_FALLBACK[sOs];
    sVersion = rRe.exec(sBest)[1];
  }
  const sUrl = /^https?:/i.test(sBest) ? sBest : `${S_SITE}${sBest.startsWith('/') ? '' : '/'}${sBest}`;
  return { url: sUrl, name: decodeURIComponent(sUrl.split('/').pop()), version: sVersion };
}

/** Известная версия (для плана до обращения к странице). */
export const sKnownVersion = (sOs) => O_RE[sOs].exec(O_FALLBACK[sOs])[1];

/** Каталог КОМ-прокси: Linux — /opt/comproxy (как у Кристалла), Windows — C:\ComProxy (как в инструкции ЕСП). */
export const sComproxyDir = (sPlatform = process.platform) => (sPlatform === 'win32' ? 'C:\\ComProxy' : '/opt/comproxy');

export const S_VERSION_FILE = '.kktsite-version';

/** Версия поставленного КОМ-прокси: отметка мастера; поставлен вручную — true; нет — ''. */
export function vComproxyVersion({ sPlatform = process.platform, sDir = sComproxyDir(sPlatform), fExists = existsSync, fRead = readFileSync } = {}) {
  const fJoin = sPlatform === 'win32' ? win32.join : posix.join;
  try {
    return String(fRead(fJoin(sDir, S_VERSION_FILE), 'utf8')).trim() || true;
  } catch { /* не мастер */ }
  return fExists(fJoin(sDir, 'ComProxy.jar')) ? true : '';
}

// ——— Linux ———

/** Каталог пары портов (RuntimeDirectory службы пары). */
export const S_LINUX_PORTS = '/run/kktsite-comproxy';
/** Конец пары, который держит КОМ-прокси (virtual_port). */
export const S_LINUX_PROXY_END = `${S_LINUX_PORTS}/comproxy`;
/** Конец пары для агента (virtual_port_out): его — в настройки ККТ. */
export const S_LINUX_KKT_END = `${S_LINUX_PORTS}/kkt`;
export const S_UNIT_PORTS = 'kktsite-comproxy-ports';
export const S_UNIT = 'kktsite-comproxy';
/** DkktAgent.jar из пакета esm-csi-dkkt. */
export const S_LINUX_DKKT = '/opt/esp/dkkt/pirit';

/**
 * Порты Вики в /dev/serial/by-id (VCOM STM32, 0483:5740) — постоянные имена:
 * ttyACM* меняется при переподключении.
 */
export function aVikiSerialById({ fList = (s) => readdirSync(s) } = {}) {
  let aNames = [];
  try { aNames = fList('/dev/serial/by-id'); } catch { /* нет USB-портов */ }
  return aNames.filter((s) => /STMicroelectronics_STM32_Virtual_ComPort/i.test(s)).map((s) => `/dev/serial/by-id/${s}`);
}

/**
 * ComProxy.ini. Скорость физического порта Вики по USB не важна (VCOM);
 * агент к КОМ-прокси — 57600, как в образце Кристалла. start_agent —
 * AgentService (связь с кабинетом ККТ Кристалла) не нужен.
 */
export function sComproxyIni({ sPhysical, sVirtual, sVirtualOut, sDkktDir, sSerial = '' }) {
  return [
    '#ComProxy — настроен сервером кассы (kktsite-agent), мастер ТС ПИоТ',
    `physical_port=${sPhysical}`,
    'physical_port_baudrate=57600',
    `virtual_port=${sVirtual}`,
    `virtual_port_out=${sVirtualOut}`,
    'virtual_port_baudrate=57600',
    'fr_connection_type=USB',
    ...(sSerial ? [`fr_serial_number=${sSerial}`] : []),
    'start_agent=false',
    `dkkt_lib_path=${sDkktDir}`,
    'log_level=ERROR',
    '',
  ].join('\n');
}

/**
 * Службы systemd: пара портов (socat; pty — группе dialout, как COM-порты
 * агенту) и сам КОМ-прокси на своей JRE. Пара перезапустилась — КОМ-прокси
 * тоже (BindsTo): старые pty уже не те.
 */
export function oLinuxUnits({ sDir = sComproxyDir('linux'), sSocat = '/usr/bin/socat' } = {}) {
  const sPty = (sLink) => `PTY,link=${sLink},raw,echo=0,group=dialout,mode=660`;
  return {
    [`${S_UNIT_PORTS}.service`]: [
      '[Unit]',
      'Description=Пара виртуальных портов КОМ-прокси для ККТ Вики (kktsite-agent)',
      '',
      '[Service]',
      'RuntimeDirectory=kktsite-comproxy',
      'RuntimeDirectoryMode=0755',
      `ExecStart=${sSocat} ${sPty(S_LINUX_PROXY_END)} ${sPty(S_LINUX_KKT_END)}`,
      'Restart=always',
      'RestartSec=2',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n'),
    [`${S_UNIT}.service`]: [
      '[Unit]',
      'Description=КОМ-прокси Кристалла для ККТ Вики и ЕСМ (kktsite-agent)',
      `BindsTo=${S_UNIT_PORTS}.service`,
      `After=${S_UNIT_PORTS}.service network-online.target`,
      'Wants=network-online.target',
      '',
      '[Service]',
      `WorkingDirectory=${sDir}`,
      // Ссылки на pty появляются не сразу после запуска socat.
      `ExecStartPre=/bin/sh -c 'for i in 1 2 3 4 5 6 7 8 9 10; do [ -e ${S_LINUX_PROXY_END} ] && exit 0; sleep 0.5; done; exit 1'`,
      `ExecStart=${sDir}/jre/bin/java -Xms16m -Xmx64m -Dfile.encoding=UTF-8 -jar ${sDir}/ComProxy.jar ${sDir}`,
      'Restart=always',
      'RestartSec=5',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n'),
  };
}

/** Скрипт с tar.gz внутри архива КОМ-прокси для Linux: 64 бита — install_comproxy64_*, 32 — install_comproxy_*. */
export function sLinuxInstaller(aNames, sArch = process.arch) {
  const r64 = /(?:^|\/)install_comproxy64_[^/]*\.sh$/i;
  const r32 = /(?:^|\/)install_comproxy_[^/]*\.sh$/i;
  // JRE в архиве — только x86: на ARM КОМ-прокси не запустится.
  const rRe = { x64: r64, ia32: r32 }[sArch];
  return (rRe && aNames.find((s) => rRe.test(s))) || '';
}

// ——— состояние для мастера (agentEsm → comproxy) ———

/** Настройки из ComProxy.ini: { ключ: значение }. */
export function oParseIni(sText) {
  const o = {};
  for (const sLine of String(sText).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(sLine);
    if (m && !sLine.trim().startsWith('#')) o[m[1]] = m[2];
  }
  return o;
}

/** Имя службы КОМ-прокси на Windows (install.cmd: ComProxySrv.exe install ComProxy). */
export const S_WIN_SERVICE = 'ComProxy';

const pExecOut = (sFile, aArgs) => new Promise((fDone) => {
  execFile(sFile, aArgs, { timeout: 10000, windowsHide: true, encoding: 'utf8' }, (oError, sOut) => fDone(String(sOut || '')));
});

/** Служба КОМ-прокси запущена. */
/** Служба запущена — по выводу sc query на любом языке Windows. */
export const bScRunning = (sOut) => /:\s*4\s+RUNNING\b/.test(String(sOut));

export async function pComproxyActive(sPlatform = process.platform) {
  // «STATE : 4 RUNNING»; на русской Windows — «СОСТОЯНИЕ» (и в кодировке OEM): по коду.
  if (sPlatform === 'win32') return bScRunning(await pExecOut('sc.exe', ['query', S_WIN_SERVICE]));
  if (sPlatform === 'linux') return (await pExecOut('systemctl', ['is-active', S_UNIT])).trim() === 'active';
  return false;
}

/**
 * КОМ-прокси на этом ПК: { installed, active, version, kktPort, physicalPort }.
 * kktPort — конец пары для агента (virtual_port_out), physicalPort — ККТ.
 * Не стоит — null.
 */
export async function pComproxyState({ sPlatform = process.platform } = {}) {
  const sDir = sComproxyDir(sPlatform);
  const fJoin = sPlatform === 'win32' ? win32.join : posix.join;
  if (!existsSync(fJoin(sDir, 'ComProxy.jar'))) return null;
  let oIni = {};
  try { oIni = oParseIni(readFileSync(fJoin(sDir, 'ComProxy.ini'), 'utf8')); } catch { /* нет доступа */ }
  return {
    installed: true,
    active: await pComproxyActive(sPlatform),
    version: vComproxyVersion({ sPlatform, sDir }),
    kktPort: oIni.virtual_port_out || '',
    physicalPort: oIni.physical_port || '',
  };
}

// ——— Windows (шаги install.cmd Кристалла) ———

/** Файлы архива → имена в каталоге КОМ-прокси (install.cmd: xcopy и rename). ComProxy.ini — свой. */
export const O_WIN_FILES = {
  'CPU.jar': 'ComProxyUpdater.jar',
  'CP.jar': 'ComProxy.jar',
  'unst.cmd': 'uninstallService.cmd',
  'CPsrv.exe': 'ComProxySrv.exe',
  'KSL.exe': 'KSL.exe',
  'AS.jar': 'AgentService.jar',
  'AS.ini': 'AgentService.ini',
};

/**
 * Свободная пара COM-портов для com0com: первые два подряд свободных номера
 * не ниже nFrom (инструкция ЕСП: COM10/COM11). aUsed — занятые (COM5, 5…).
 */
export function aFreeComPair(aUsed, nFrom = 10) {
  const oUsed = new Set(aUsed.map((v) => Number((/(\d+)$/.exec(String(v)) || [])[1])).filter(Boolean));
  for (let n = nFrom; n < 255; n += 1) {
    if (!oUsed.has(n) && !oUsed.has(n + 1)) return [`COM${n}`, `COM${n + 1}`];
  }
  return [];
}

/**
 * Параметры установки службы ComProxy (procrun ComProxySrv.exe), как в
 * install.cmd; память — 64 МБ: в КОМ-прокси работает ещё и DkktAgent (gRPC).
 * StartPath — каталог КОМ-прокси: он ищет ComProxy.ini в рабочем каталоге.
 */
export function aWinServiceArgs(sDir, sJvm) {
  return [
    'install', S_WIN_SERVICE,
    `--Install=${sDir}\\ComProxySrv.exe`,
    `--Jvm=${sJvm}`,
    '--JvmOptions=-Xmx64M', '++JvmOptions=-Dfile.encoding=UTF-8',
    '--Startup=auto',
    `--LogPath=${sDir}\\logs`,
    `--StartPath=${sDir}`,
    `--Classpath=${sDir}\\ComProxy.jar`,
    '--StartMode', 'jvm', '--StartClass', 'org.comproxy.Main', '--StartMethod', 'start',
    '--StopMode', 'jvm', '--StopClass', 'org.comproxy.Main', '--StopMethod', 'stop',
  ];
}

/** Имена COM-портов из вывода «setupc busynames COM*» (ComDB и устройства). */
export const aBusyComNames = (sOut) => [...new Set((String(sOut).match(/\bCOM\d+\b/gi) || []).map((s) => s.toUpperCase()))];

/**
 * PowerShell: устройства com0com — «статус|код проблемы|есть ли родитель|ID
 * экземпляра», и отсутствующие; затем «param|CNCA0…» — пары из реестра драйвера.
 * После удаления КОМ-прокси его скриптом бывает так: шины root\\com0com нет,
 * а её порт CNCA0 остался и даже «OK» (стенд 06.12.2026); setupc такой пары не
 * видит и создаёт новую с тем же номером — код 31 «объект с указанным именем
 * уже существует». Без двойных кавычек — аргумент командной строки.
 */
export const S_PS_C0C_DEVICES = "Get-PnpDevice | Where-Object { ($_.HardwareID -join ' ') -match 'com0com' } | ForEach-Object { "
  + "$p = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName DEVPKEY_Device_Parent -ErrorAction SilentlyContinue).Data; "
  + "$h = [int][bool]($p -and (Get-PnpDevice -InstanceId $p -ErrorAction SilentlyContinue)); "
  + "($_.Status, [int]$_.ConfigManagerErrorCode, $h, $_.InstanceId) -join '|' }; "
  + "Get-ChildItem HKLM:\\SYSTEM\\CurrentControlSet\\Services\\com0com\\Parameters -ErrorAction SilentlyContinue | ForEach-Object { 'param|' + $_.PSChildName }";

const N_CM_PROB_DISABLED = '22';
const aC0cDevices = (sOut) => String(sOut).split(/\r?\n/)
  .map((s) => /^\s*(\w+)\|(\d*)\|([01])\|([\w&\\.-]+)\s*$/.exec(s))
  .filter(Boolean)
  .map((m) => ({ sStatus: m[1].toUpperCase(), sCode: m[2], bParent: m[3] === '1', sId: m[4] }));
const bC0cBus = (s) => /^ROOT\\/i.test(s);

/**
 * Брошенные устройства из вывода S_PS_C0C_DEVICES: порты без шины (любой
 * статус) и всё не работающее — отсутствующее (Unknown), с ошибкой (Error:
 * код 31 и т. п.). Рабочие пары и отключённые пользователем (код 22) не
 * трогаем — новая пара обходит их номером. Сначала порты, потом шины.
 */
export function aC0cDeviceIds(sOut) {
  const aIds = [];
  for (const o of aC0cDevices(sOut)) {
    const bBroken = o.sStatus !== 'OK' && o.sCode !== N_CM_PROB_DISABLED;
    const bOrphan = !bC0cBus(o.sId) && !o.bParent;
    if ((bBroken || bOrphan) && !aIds.includes(o.sId)) aIds.push(o.sId);
  }
  return [...aIds.filter((s) => !bC0cBus(s)), ...aIds.filter(bC0cBus)];
}

/**
 * Номер новой пары для «setupc install <n>»: первый, которого нет ни у
 * устройств (CNCA<n>/CNCB<n>), ни в реестре драйвера — и у удалённых брошенных
 * тоже (их имена в ядре могут жить до перезагрузки).
 */
export function nC0cFreeNumber(sOut) {
  const oUsed = new Set();
  for (const m of String(sOut).matchAll(/\bCNC[AB](\d+)\b/gi)) oUsed.add(Number(m[1]));
  let n = 0;
  while (oUsed.has(n)) n += 1;
  return n;
}
