// Мастер ТС ПИоТ ЕСМ на странице настроек (src/ui/wizard.js): шаги по делу.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aWizardSteps, sDefaultVendor, sPiotPortProblem } from '../src/ui/wizard.js';
import { A_KKT_VENDORS, bPiotDevice, sDeviceVendor, sVendorOfEsmDriver } from '../src/ui/vendors.js';
import { aListenInodes, nNetstatPid } from '../src/port-holder.js';

const fStates = (o) => Object.fromEntries(aWizardSteps(o).map((oStep) => [oStep.id, oStep.state]));
const oPack = { path: 'C:\\Users\\u\\Downloads\\esmpack_windows_1.6.3.0.123.zip', name: 'esmpack_windows_1.6.3.0.123.zip' };
const oAtol = { id: '1', name: 'АТОЛ', isActive: true, connectionSettings: { model: 500 } };
const oEsmBase = { available: true, version: '1.6.3.0', kkt: { serial: '00106107', model: 'АТОЛ 30Ф', shiftOpened: false } };

test('мастер: ничего нет — текущий шаг «Архив»', () => {
  const o = fStates({ oPinst: { packs: [], pack: null, plan: [] }, oEsm: { available: false, error: 'нет связи' } });
  assert.equal(o.pack, 'current');
  assert.equal(o.install, 'todo');
});

test('мастер: архив есть — «Установка»; идёт — с индикатором', () => {
  const oPinst = { pack: oPack, plan: [{ id: 'esm', action: 'install' }] };
  assert.equal(fStates({ oPinst, oEsm: { available: false } }).install, 'current');
  assert.equal(fStates({ oPinst: { ...oPinst, job: { state: 'running' } } }).install, 'busy');
  const aFailed = aWizardSteps({ oPinst: { ...oPinst, job: { state: 'failed', error: 'подпись' } }, oEsm: { available: false } });
  assert.deepEqual(aFailed.find((o) => o.id === 'install'), { id: 'install', title: 'Установка', state: 'failed', summary: 'подпись' });
});

test('мастер: ЕСМ стоит, ККТ АТОЛ нет — «ККТ АТОЛ»; Штрих не в счёт', () => {
  const oShtrih = { id: '1', name: 'Штрих', isActive: true, connectionSettings: { model: 'shtrih' } };
  const o = fStates({ oPinst: { pack: null, plan: [] }, oEsm: { available: true, version: '1.6.3.0', kkt: null }, aDevices: [oShtrih], sDeviceId: '1' });
  assert.equal(o.pack, 'done', 'архив не нужен, раз ЕСМ стоит');
  assert.equal(o.install, 'done');
  assert.equal(o.kkt, 'current');
  assert.equal(fStates({ oEsm: { available: true }, oFind: { busy: true } }).kkt, 'busy');
});

test('мастер: ККТ есть, но ЕСМ её не видит — ошибка на шаге ККТ', () => {
  const o = fStates({ oEsm: { available: true, kkt: null }, aDevices: [oAtol], sDeviceId: '1' });
  assert.equal(o.kkt, 'failed');
  assert.equal(o.shift, 'todo', 'дальше — только когда ЕСМ увидит ККТ');
  const oWait = fStates({ oEsm: { available: true, kkt: null }, aDevices: [oAtol], sDeviceId: '1', bEsmSeeWait: true });
  assert.equal(oWait.kkt, 'busy', 'только что подключена — ЕСМ ищет её, это не ошибка');
  assert.equal(oWait.shift, 'todo');
  const oOff = { ...oAtol, isActive: false };
  assert.equal(fStates({ oEsm: { available: true, kkt: null }, aDevices: [oOff], sDeviceId: '1', bEsmSeeWait: true }).kkt, 'failed', 'не подключена к серверу кассы — ждать нечего');
});

test('мастер: смена, регистрация, ЛМ ЧЗ, проверка кодов', () => {
  const oArgs = { aDevices: [oAtol], sDeviceId: '1' };
  assert.equal(fStates({ ...oArgs, oEsm: oEsmBase }).shift, 'current');
  const oOpened = { ...oEsmBase, shift: { state: 'opened', number: 5 } };
  assert.equal(fStates({ ...oArgs, oEsm: oOpened }).register, 'current');
  // ЕСМ данные принял, а ЕСП лицензии не выдал (07.12.2026) — ошибка с причиной.
  const oNoLic = { ...oOpened, instance: { registered: false }, regProblem: { text: 'АО «ЕСП» не выдал лицензию ЕСМ' } };
  const oStep = aWizardSteps({ ...oArgs, oEsm: oNoLic }).find((o) => o.id === 'register');
  assert.equal(oStep.state, 'failed');
  assert.match(oStep.summary, /лицензию/);
  const oReg = { ...oOpened, instance: { registered: true, tspiotId: 'X' }, lm: { login: '' }, status: { lm: { ok: false, text: 'нет' } } };
  assert.equal(fStates({ ...oArgs, oEsm: oReg }).lm, 'current');
  const oLmBad = { ...oReg, lm: { login: 'admin' }, lmState: { status: 'sync_error' } };
  assert.equal(fStates({ ...oArgs, oEsm: oLmBad }).lm, 'failed');
  const oLm = { ...oLmBad, lmState: { status: 'ready', lastSync: '' }, piotUrl: 'https://localhost:51401', piotTarget: 'http://other' };
  assert.equal(fStates({ ...oArgs, oEsm: oLm }).piot, 'current');
  const aAll = aWizardSteps({ ...oArgs, oEsm: { ...oLm, piotTarget: 'https://localhost:51401' } });
  assert.ok(aAll.every((o) => o.state === 'done'), JSON.stringify(aAll));
});

test('мастер: смена истекла после регистрации — ошибка смены, регистрация пройдена', () => {
  const oEsm = { ...oEsmBase, shift: { state: 'expired', number: 7 }, instance: { registered: true } };
  const o = fStates({ aDevices: [oAtol], sDeviceId: '1', oEsm });
  assert.equal(o.shift, 'failed');
  assert.equal(o.register, 'done');
  const oClosed = fStates({ aDevices: [oAtol], sDeviceId: '1', oEsm: { ...oEsm, shift: { state: 'closed' } } });
  assert.equal(oClosed.shift, 'done', 'закрытую откроет кассир');
});

test('мастер: ЛМ ЧЗ — по его собственному состоянию, не по коду связи ЕСМ', () => {
  const oEsm = { ...oEsmBase, shift: { state: 'opened' }, instance: { registered: true }, lm: { login: 'admin' }, status: { lm: { ok: true } } };
  const fLm = (lmState) => aWizardSteps({ aDevices: [oAtol], sDeviceId: '1', oEsm: { ...oEsm, lmState } }).find((o) => o.id === 'lm');
  assert.equal(fLm({ status: 'not_configured' }).state, 'busy', 'связь есть, а ЛМ ЧЗ не настроен — не «готово»');
  assert.equal(fLm({ status: 'initialization' }).state, 'busy');
  assert.equal(fLm({ status: 'sync_error' }).state, 'failed');
  assert.equal(fLm({ status: 'ready', lastSync: '' }).state, 'done');
});

test('мастер: ЛМ ЧЗ не настроен, а ЕСМ не регистрируется в ГИС МТ — причина в шаге', () => {
  const oEsm = { ...oEsmBase, shift: { state: 'opened' }, instance: { registered: true }, lm: { login: 'admin' },
    lmState: { status: 'not_configured' }, gismtProblem: { text: 'сервер «Честного знака» не принял подтверждение от ФН (код -928)' } };
  const oLm = aWizardSteps({ aDevices: [oAtol], sDeviceId: '1', oEsm }).find((o) => o.id === 'lm');
  assert.equal(oLm.state, 'failed');
  assert.match(oLm.summary, /ГИС МТ: сервер «Честного знака».*-928/);
});

const oShtrihDrv = { id: '2', name: 'РИТЕЙЛ-01Ф', isActive: true, connectionSettings: { model: 'shtrih', port: 'driver' } };
const oShtrihRndis = { id: '2', name: 'РИТЕЙЛ-01Ф', isActive: true, connectionSettings: { model: 'shtrih', port: 'rndis' } };

test('производители: одна таблица — список ККТ и мастер; Штрих-М для ЕСМ — только через драйвер', () => {
  assert.deepEqual(A_KKT_VENDORS.map((o) => o.id), ['atol', 'shtrih', 'viki']);
  assert.equal(sDeviceVendor(oAtol), 'atol');
  assert.equal(sDeviceVendor(oShtrihRndis), 'shtrih');
  assert.equal(bPiotDevice('shtrih', oShtrihDrv), true);
  assert.equal(bPiotDevice('shtrih', oShtrihRndis), false);
  assert.equal(bPiotDevice('atol', oShtrihDrv), false);
  assert.equal(sVendorOfEsmDriver('Посцентр 1.9.1-111'), 'shtrih');
  assert.equal(sVendorOfEsmDriver('АТОЛ 10.10.9.20'), 'atol');
  // По умолчанию: ККТ, которую видит ЕСМ; выбранная ККТ; архив; Атол.
  assert.equal(sDefaultVendor({ oEsm: { kkt: { driver: 'Посцентр 1.9.1' } }, oDevice: oAtol }), 'shtrih');
  assert.equal(sDefaultVendor({ oDevice: oShtrihRndis }), 'shtrih');
  assert.equal(sDefaultVendor({ oPack: { vendor: 'poscenter' } }), 'shtrih');
  assert.equal(sDefaultVendor({ oDevice: { connectionSettings: { model: 'viki' } } }), 'viki');
  assert.equal(sDefaultVendor({ oPack: { vendor: 'viki' } }), 'viki');
});

test('мастер для Штрих-М: шаг «ККТ Штрих-М»; добавлен не через драйвер — не пройден; архив АТОЛ — ошибка', () => {
  const oEsm = { ...oEsmBase, kkt: { ...oEsmBase.kkt, model: 'РИТЕЙЛ-01Ф' } };
  const aDone = aWizardSteps({ oEsm, aDevices: [oShtrihDrv], sDeviceId: '2', sVendor: 'shtrih' });
  assert.deepEqual(aDone.find((o) => o.id === 'kkt'), { id: 'kkt', title: 'ККТ Штрих-М', state: 'done', summary: 'РИТЕЙЛ-01Ф, ЗН 00106107' });
  assert.equal(fStates({ oEsm: { available: true, kkt: null }, aDevices: [oShtrihRndis], sDeviceId: '2', sVendor: 'shtrih' }).kkt, 'current');
  const oPinst = { pack: { ...oPack, vendor: 'atol', vendorName: 'АТОЛ' }, plan: [] };
  const oStep = aWizardSteps({ oPinst, oEsm: { available: false }, sVendor: 'shtrih' }).find((o) => o.id === 'pack');
  assert.equal(oStep.state, 'failed');
  assert.match(oStep.summary, /архив для АТОЛ, а выбрана ККТ Штрих-М/);
});

test('мастер для Штрих-М: порт 4042 занят службой АТОЛ — ошибка на шаге «ККТ», сам ничего не выключает', () => {
  const oEsm = { available: true, kkt: null, piotPort: { state: 'other', name: 'atol-grpc-service' } };
  const oStep = aWizardSteps({ oEsm, aDevices: [oShtrihDrv], sDeviceId: '2', sVendor: 'shtrih' }).find((o) => o.id === 'kkt');
  assert.equal(oStep.state, 'failed');
  assert.match(oStep.summary, /порт 4042 занят службой АТОЛ для ЕСМ \(atol-grpc-service\)/);
  assert.equal(sPiotPortProblem(oEsm, 'atol'), '', 'для АТОЛ служба на 4042 — своя');
  assert.equal(sPiotPortProblem({ piotPort: { state: 'self' } }, 'shtrih'), '');
});

test('кто держит :4042 — разбор /proc/net/tcp и netstat -ano', () => {
  const sTcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0FCA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0
   1: 0100007F:0FCA 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1 0`;
  assert.deepEqual(aListenInodes([sTcp], 4042), ['4242']);
  assert.deepEqual(aListenInodes([sTcp], 4041), []);
  const sNetstat = '\r\nActive Connections\r\n\r\n  Proto  Local Address  Foreign Address  State  PID\r\n'
    + '  TCP    0.0.0.0:14042  0.0.0.0:0  LISTENING  11\r\n  TCP    0.0.0.0:4042   0.0.0.0:0  LISTENING  2236\r\n';
  assert.equal(nNetstatPid(sNetstat, 4042), 2236);
  assert.equal(nNetstatPid(sNetstat, 4041), 0);
});

test('мастер: ЕСМ стоит, в выбранном архиве новее — шаг «Обновление» с тем, что обновится', () => {
  const oPinst = { pack: oPack, plan: [{ id: 'esm', title: 'ЕСМ', version: '1.6.4.4', action: 'install', update: true }, { id: 'lm', action: 'skip' }] };
  const oStep = aWizardSteps({ oPinst, oEsm: oEsmBase }).find((o) => o.id === 'install');
  assert.deepEqual(oStep, { id: 'install', title: 'Обновление', state: 'done', summary: 'ЕСМ 1.6.3.0 — в архиве новее: ЕСМ 1.6.4.4' });
  const oNew = aWizardSteps({ oPinst: { pack: oPack, plan: [{ id: 'lm', action: 'install' }] }, oEsm: oEsmBase }).find((o) => o.id === 'install');
  assert.equal(oNew.title, 'Установка', 'доставить недостающее — не обновление');
});

const S_PROXY_PORT = '/run/kktsite-comproxy/kkt';
const oVikiDirect = { id: '3', name: 'Вики', isActive: true, connectionSettings: { model: 'viki', port: 'com', com: '/dev/serial/by-id/usb-STMicroelectronics_STM32-if00' } };
const oVikiProxy = { ...oVikiDirect, connectionSettings: { ...oVikiDirect.connectionSettings, com: S_PROXY_PORT } };
const oProxy = { installed: true, active: true, version: '3.3.9', kktPort: S_PROXY_PORT, physicalPort: '/dev/serial/by-id/usb-STMicroelectronics_STM32-if00' };

test('мастер для Вики: ККТ — только на порту КОМ-прокси; служба остановлена; ЕСМ не видит — про прошивку', () => {
  assert.equal(bPiotDevice('viki', oVikiProxy, S_PROXY_PORT), true);
  assert.equal(bPiotDevice('viki', oVikiDirect, S_PROXY_PORT), false, 'напрямую — ЕСМ её не увидит');
  assert.equal(bPiotDevice('viki', oVikiProxy), false, 'КОМ-прокси нет');
  assert.equal(sVendorOfEsmDriver('Кристалл ДККТ 1.0.1'), 'viki');
  const oEsm = { available: true, version: '1.6.4.3', kkt: null, comproxy: oProxy, piotPort: { state: 'other', name: 'kktsite-comproxy' } };
  const fKkt = (o) => aWizardSteps({ sVendor: 'viki', sDeviceId: '3', ...o }).find((oStep) => oStep.id === 'kkt');
  assert.equal(fKkt({ oEsm, aDevices: [oVikiDirect] }).state, 'current');
  assert.deepEqual(fKkt({ oEsm, aDevices: [oVikiProxy] }), { id: 'kkt', title: 'ККТ Вики', state: 'failed', summary: 'ЕСМ не видит эту ККТ — ЕСМ работает с Вики на прошивке 665.4.45 и новее' });
  assert.equal(fKkt({ oEsm: { ...oEsm, kkt: { serial: '0493033379' } }, aDevices: [oVikiProxy] }).state, 'done');
  assert.equal(fKkt({ oEsm: { ...oEsm, comproxy: { ...oProxy, active: false } }, aDevices: [oVikiProxy] }).summary, 'служба КОМ-прокси не запущена');
  // КОМ-прокси не стоит — шаг «Установка» не пройден, хоть ЕСМ и отвечает.
  const oInstall = aWizardSteps({ oEsm: { available: true, version: '1.6.4.3' }, sVendor: 'viki', bDriver: false }).find((o) => o.id === 'install');
  assert.equal(oInstall.summary, 'ЕСМ 1.6.4.3 стоит, нет КОМ-прокси Кристалла');
});

test('мастер для Вики: :4042 у модуля Посцентра в сервере кассы или у службы АТОЛ — ошибка; у КОМ-прокси — так и надо', () => {
  assert.match(sPiotPortProblem({ piotPort: { state: 'self' } }, 'viki'), /драйвером Посцентра в сервере кассы/);
  assert.match(sPiotPortProblem({ piotPort: { state: 'other', name: 'atol-grpc-service' } }, 'viki'), /службой АТОЛ/);
  assert.equal(sPiotPortProblem({ piotPort: { state: 'other', name: 'kktsite-comproxy' } }, 'viki'), '');
  assert.equal(sPiotPortProblem({ piotPort: { state: 'other', name: 'ComProxySrv.exe' } }, 'viki'), '');
  assert.equal(sPiotPortProblem({ piotPort: { state: 'other', name: '' } }, 'viki'), '', 'на Linux чужое имя не узнать — не пугаем');
  assert.match(sPiotPortProblem({ piotPort: { state: 'other', name: 'kktsite-comproxy' } }, 'shtrih'), /занят КОМ-прокси Кристалла \(ККТ Вики\)/);
});
