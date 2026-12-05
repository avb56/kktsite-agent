// Мастер ТС ПИоТ ЕСМ на странице настроек (src/ui/wizard.js): шаги по делу.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aWizardSteps } from '../src/ui/wizard.js';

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
});

test('мастер: смена, регистрация, ЛМ ЧЗ, проверка кодов', () => {
  const oArgs = { aDevices: [oAtol], sDeviceId: '1' };
  assert.equal(fStates({ ...oArgs, oEsm: oEsmBase }).shift, 'current');
  const oOpened = { ...oEsmBase, shift: { state: 'opened', number: 5 } };
  assert.equal(fStates({ ...oArgs, oEsm: oOpened }).register, 'current');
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
