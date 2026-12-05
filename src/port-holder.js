// Кто слушает порт ТС ПИоТ драйвера ККТ (:4042). Его поднимает модуль ТС ПИоТ
// драйвера Посцентра в процессе агента, служба АТОЛ для ЕСМ
// (atol-grpc-service) и DkktAgent в КОМ-прокси Кристалла (Вики; Windows —
// процесс ComProxySrv.exe); вдвоём им не ужиться: ЕСМ увидит ту ККТ, чья служба
// заняла порт первой. Мастер ТС ПИоТ только предупреждает — службу АТОЛ сам не
// выключает.

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

export const N_PIOT_PORT = 4042;

/** Inode слушающих сокетов порта из /proc/net/tcp{,6} (state 0A — LISTEN). */
export function aListenInodes(aTables, nPort) {
  const sPort = nPort.toString(16).toUpperCase().padStart(4, '0');
  const aOut = [];
  for (const sTable of aTables) {
    for (const sLine of sTable.split('\n').slice(1)) {
      const a = sLine.trim().split(/\s+/);
      if (a.length > 9 && a[1].endsWith(`:${sPort}`) && a[3] === '0A') aOut.push(a[9]);
    }
  }
  return aOut;
}

/** Слушающий PID порта из вывода netstat -ano (Windows). */
export function nNetstatPid(sOutput, nPort) {
  for (const sLine of sOutput.split(/\r?\n/)) {
    const a = sLine.trim().split(/\s+/);
    if (a[0] === 'TCP' && /LISTEN/i.test(a[3] || '') && new RegExp(`:${nPort}$`).test(a[1])) return Number(a[4]) || 0;
  }
  return 0;
}

const pExec = (sFile, aArgs) => new Promise((fDone) => {
  execFile(sFile, aArgs, { timeout: 10000, windowsHide: true, encoding: 'utf8' }, (oError, sOut) => fDone(oError ? '' : sOut));
});

/**
 * Кто держит :4042 — { state: 'free' | 'self' | 'other' | 'unknown', name }.
 * name — имя чужого процесса, если удалось узнать.
 */
export async function pPiotPortHolder({ nPort = N_PIOT_PORT, sPlatform = process.platform } = {}) {
  if (sPlatform === 'linux') {
    let aInodes;
    try {
      aInodes = aListenInodes(['/proc/net/tcp', '/proc/net/tcp6'].map((s) => {
        try { return readFileSync(s, 'utf8'); } catch { return ''; }
      }), nPort);
    } catch { return { state: 'unknown', name: '' }; }
    if (!aInodes.length) return { state: 'free', name: '' };
    const aMine = new Set();
    try {
      for (const sFd of readdirSync('/proc/self/fd')) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/fd/${sFd}`));
          if (m) aMine.add(m[1]);
        } catch { /* закрылся */ }
      }
    } catch { return { state: 'unknown', name: '' }; }
    if (aInodes.some((s) => aMine.has(s))) return { state: 'self', name: '' };
    // Чей — по службам: процесс root не прочитать от пользователя агента.
    const bAtol = (await pExec('systemctl', ['is-active', 'atol-grpc-service'])).trim() === 'active';
    const bComproxy = !bAtol && (await pExec('systemctl', ['is-active', 'kktsite-comproxy'])).trim() === 'active';
    return { state: 'other', name: bAtol ? 'atol-grpc-service' : bComproxy ? 'kktsite-comproxy' : '' };
  }
  if (sPlatform === 'win32') {
    const nPid = nNetstatPid(await pExec('netstat', ['-ano', '-p', 'TCP']), nPort);
    if (!nPid) return { state: 'free', name: '' };
    if (nPid === process.pid) return { state: 'self', name: '' };
    const sCsv = await pExec('tasklist', ['/FI', `PID eq ${nPid}`, '/FO', 'CSV', '/NH']);
    return { state: 'other', name: (/^"([^"]+)"/.exec(sCsv.trim()) || [])[1] || `PID ${nPid}` };
  }
  return { state: 'unknown', name: '' };
}
