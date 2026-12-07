import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { Accounts } from '../src/http/accounts.js';
import { server } from '../src/http/server.js';
import { chief, returns, setup, vendor, wash } from './setup.js';
import type { Actor } from '../src/core/model.js';
import {
  cupInspectionView, inspectionDesk, marketInspectionList, stationInspectionDesk
} from '../src/inspection/inspection.js';
import { loanStatus, stationInventory } from '../src/market/queries.js';
import { cupTimeline } from '../src/market/audit-item.js';
import { reconcile } from '../src/finance/reconcile.js';

const washB: Actor = { id: 'wash-b-staff', scope: 'wash-b', role: 'wash-desk' };

/** 一只杯在 vendor-a 借出并在 return-a 正常归还（形成 dirty 实物与一对押金凭证） */
function issueAndReturn(h: ReturnType<typeof setup>, cupId: string, tag: string, at: number) {
  h.send('issue-cup', {
    loanId: 'loan-' + tag, stationId: 'vendor-a', cupId, customerRef: 'cust-' + tag,
    paymentId: 'dep-' + tag, paymentRef: 'paper-dep-' + tag
  }, at, vendor);
  h.send('return-cup', {
    loanId: 'loan-' + tag, revision: 1, cupId, stationId: 'return-a', customerRef: 'cust-' + tag,
    refundId: 'ref-' + tag, refundRef: 'paper-ref-' + tag
  }, at + 2, returns);
}

function toWash(h: ReturnType<typeof setup>, transferId: string, cupIds: string[], at: number,
  target: string, targetActor: Actor) {
  h.send('start-transfer', { transferId, source: 'return-a', target, cupIds }, at, returns);
  h.send('receive-transfer', { transferId, revision: 1, cupIds }, at + 1, targetActor);
}

test('抽检结论限定明确范围停用发放，在途杯如实签收后仍暂停，同批外与异站洗消继续', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-station', {
    marketId: 'market', stationId: 'wash-b', kind: 'wash', operator: washB.id, name: 'wash-b'
  }, 4, chief);
  h.send('register-cups', { stationId: 'vendor-a', kind: 'mug', cupIds: ['cup-other'] }, 5, chief);

  // cup-a/b/c 先各自走完借用归还，再进入同一个被质疑的 wash-bad 批（记录不带条件覆盖）
  issueAndReturn(h, 'cup-a', 'bad-a', 10);
  issueAndReturn(h, 'cup-b', 'bad-b', 13);
  issueAndReturn(h, 'cup-c', 'bad-c', 16);
  toWash(h, 'trip-bad', ['cup-a', 'cup-b', 'cup-c'], 20, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-bad', stationId: 'wash-a', cupIds: ['cup-a', 'cup-b', 'cup-c'] }, 22, wash);
  h.send('finish-wash', {
    batchId: 'wash-bad', revision: 1,
    outcomes: [{ cupId: 'cup-a', result: 'clean' }, { cupId: 'cup-b', result: 'clean' },
      { cupId: 'cup-c', result: 'clean' }]
  }, 28, wash);

  // cup-b 在抽检发现前已装车；cup-a/c 已发到经营站并签收
  h.send('start-transfer', { transferId: 'trip-load', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-b'] }, 30, wash);
  h.send('start-transfer', { transferId: 'trip-dispatch', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-a', 'cup-c'] }, 31, wash);
  h.send('receive-transfer', { transferId: 'trip-dispatch', revision: 1, cupIds: ['cup-a', 'cup-c'] }, 32, vendor);

  // 另一站 wash-b 有一只未受影响杯正在独立洗消
  issueAndReturn(h, 'cup-other', 'other', 33);
  toWash(h, 'trip-other', ['cup-other'], 35, 'wash-b', washB);
  h.send('start-wash', { batchId: 'wash-other', stationId: 'wash-b', cupIds: ['cup-other'] }, 37, washB);

  // 主管提交抽检结论：范围只含 cup-a/cup-b，证据指向 wash-bad，关注两个清洗条件
  const conclusion = h.send('submit-inspection', {
    inspectionId: 'insp-1', batchId: 'wash-bad',
    conditions: ['heat', 'detergent'], cupIds: ['cup-a', 'cup-b'],
    reason: '设备温度与洗涤剂登记记录有误'
  }, 40, chief);
  assert.equal(conclusion.subject, 'insp-1');
  let state = h.store.snapshot();
  assert.equal(state.inspections['insp-1'].status, 'open');
  assert.deepEqual(state.cups['cup-a'].inspectionHolds, ['insp-1']);
  assert.deepEqual(state.cups['cup-b'].inspectionHolds, ['insp-1']);
  assert.equal(state.cups['cup-c'].inspectionHolds, undefined);

  // 只有主管能提交结论；范围外杯不能挂到该批
  assert.throws(() => h.send('submit-inspection', {
    inspectionId: 'insp-forbidden', batchId: 'wash-bad', conditions: ['heat'], cupIds: ['cup-a'], reason: 'x'
  }, 40, wash), { code: 'forbidden' });
  assert.throws(() => h.send('submit-inspection', {
    inspectionId: 'insp-scope', batchId: 'wash-bad', conditions: ['heat'], cupIds: ['cup-other'], reason: 'x'
  }, 41, chief), { code: 'scope_mismatch' });
  assert.deepEqual(h.store.snapshot(), state);

  // 经营站库存：cup-a 被暂停（不计可用）；同批但不在范围的 cup-c 与初始 cup-glass 仍可用
  let inv = stationInventory(state, chief, 'vendor-a');
  assert.equal(inv.totals.available, 2);
  assert.equal(inv.totals.inspectionHeld, 1);
  assert.deepEqual(inv.cups.filter((c) => c.status === 'clean' && !c.inspectionHolds).map((c) => c.id).sort(),
    ['cup-c', 'cup-glass']);

  // 暂停杯不能发放；范围外杯正常借用
  assert.throws(() => h.send('issue-cup', {
    loanId: 'loan-blocked-a', stationId: 'vendor-a', cupId: 'cup-a', customerRef: 'cust-blocked-a',
    paymentId: 'dep-blocked-a', paymentRef: 'paper-blocked-a'
  }, 42, vendor), { code: 'cup_inspection_hold' });
  h.send('issue-cup', {
    loanId: 'loan-c-free', stationId: 'vendor-a', cupId: 'cup-c', customerRef: 'cust-cfree',
    paymentId: 'dep-cfree', paymentRef: 'paper-cfree'
  }, 43, vendor);

  // 已装车的 cup-b 仍按原清单如实签收；签收事实回写抽检单，但暂停不解除
  h.send('receive-transfer', { transferId: 'trip-load', revision: 1, cupIds: ['cup-b'] }, 44, vendor);
  state = h.store.snapshot();
  assert.equal(state.cups['cup-b'].stationId, 'vendor-a');
  assert.equal(state.cups['cup-b'].transferId, undefined);
  assert.equal(state.cups['cup-b'].status, 'clean');
  assert.deepEqual(state.cups['cup-b'].inspectionHolds, ['insp-1']);
  const desk = inspectionDesk(state, chief, 'insp-1');
  const bItem = desk.items.find((item) => item.cupId === 'cup-b')!;
  assert.equal(bItem.receipt?.kind, 'transfer');
  assert.equal(bItem.receipt?.transferId, 'trip-load');
  assert.equal(bItem.category, 'recover');
  assert.deepEqual(bItem.missing, ['heat', 'detergent']);
  assert.throws(() => h.send('issue-cup', {
    loanId: 'loan-blocked-b', stationId: 'vendor-a', cupId: 'cup-b', customerRef: 'cust-blocked-b',
    paymentId: 'dep-blocked-b', paymentRef: 'paper-blocked-b'
  }, 45, vendor), { code: 'cup_inspection_hold' });

  // 另一站正在洗的未受影响杯可以正常办结
  h.send('finish-wash', {
    batchId: 'wash-other', revision: 1, outcomes: [{ cupId: 'cup-other', result: 'clean' }]
  }, 46, washB);
  state = h.store.snapshot();
  assert.equal(state.washes['wash-other'].status, 'complete');
  assert.equal(state.cups['cup-other'].status, 'clean');
  assert.equal(state.cups['cup-other'].inspectionHolds, undefined);
  assert.equal(stationInspectionDesk(state, washB, 'wash-b').tasks.length, 0);

  inv = stationInventory(state, chief, 'vendor-a');
  assert.equal(inv.totals.inspectionHeld, 2); // cup-a、cup-b 均在经营站且暂停
  const list = marketInspectionList(state, chief, 'market');
  assert.equal(list.length, 1);
  assert.equal(list[0].summary.total, 2);
  assert.equal(list[0].summary.held, 2);
  assert.equal(cupInspectionView(state, chief, 'cup-a').cases[0].inspectionId, 'insp-1');
  assert.equal(reconcile(state, chief, 'market').consistent, true);
});

test('后续独立洗消与复检证据按单件累计，部分覆盖不得恢复，证据齐备才逐件放行', t => {
  const h = setup();
  t.after(() => h.store.close());

  // 被质疑批 wash-bad：cup-a、cup-b 首轮洗消
  issueAndReturn(h, 'cup-a', 'a1', 10);
  issueAndReturn(h, 'cup-b', 'b1', 13);
  toWash(h, 'trip-bad1', ['cup-a', 'cup-b'], 16, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-bad', stationId: 'wash-a', cupIds: ['cup-a', 'cup-b'] }, 18, wash);
  h.send('finish-wash', {
    batchId: 'wash-bad', revision: 1,
    outcomes: [{ cupId: 'cup-a', result: 'clean' }, { cupId: 'cup-b', result: 'clean' }]
  }, 24, wash);

  // 两 Cup 回到经营站并再次借出归还，进入下一轮独立洗消 wash-cover
  h.send('start-transfer', { transferId: 'trip-back', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-a', 'cup-b'] }, 26, wash);
  h.send('receive-transfer', { transferId: 'trip-back', revision: 1, cupIds: ['cup-a', 'cup-b'] }, 27, vendor);
  h.send('issue-cup', {
    loanId: 'loan-a2', stationId: 'vendor-a', cupId: 'cup-a', customerRef: 'cust-a2',
    paymentId: 'dep-a2', paymentRef: 'paper-dep-a2'
  }, 28, vendor);
  h.send('issue-cup', {
    loanId: 'loan-b2', stationId: 'vendor-a', cupId: 'cup-b', customerRef: 'cust-b2',
    paymentId: 'dep-b2', paymentRef: 'paper-dep-b2'
  }, 29, vendor);
  h.send('return-cup', {
    loanId: 'loan-a2', revision: 1, cupId: 'cup-a', stationId: 'return-a', customerRef: 'cust-a2',
    refundId: 'ref-a2', refundRef: 'paper-ref-a2'
  }, 30, returns);
  h.send('return-cup', {
    loanId: 'loan-b2', revision: 1, cupId: 'cup-b', stationId: 'return-a', customerRef: 'cust-b2',
    refundId: 'ref-b2', refundRef: 'paper-ref-b2'
  }, 31, returns);
  toWash(h, 'trip-second', ['cup-a', 'cup-b'], 32, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-cover', stationId: 'wash-a', cupIds: ['cup-a', 'cup-b'] }, 34, wash);
  h.send('finish-wash', {
    batchId: 'wash-cover', revision: 1, outcomes: [
      { cupId: 'cup-a', result: 'clean', checks: ['heat', 'detergent'] },
      { cupId: 'cup-b', result: 'clean', checks: ['appearance'] }
    ]
  }, 40, wash);

  // 抽检结论在第二轮洗消之后才提交
  h.send('submit-inspection', {
    inspectionId: 'insp-2', batchId: 'wash-bad',
    conditions: ['heat', 'detergent'], cupIds: ['cup-a', 'cup-b'], reason: '旧记录条件失真'
  }, 42, chief);
  let state = h.store.snapshot();
  let desk = inspectionDesk(state, chief, 'insp-2');
  const a = desk.items.find((i) => i.cupId === 'cup-a')!;
  const b = desk.items.find((i) => i.cupId === 'cup-b')!;
  assert.equal(a.category, 'evidence-ready'); // 新洗消记录完整覆盖
  assert.equal(a.releaseable, true);
  assert.equal(b.category, 'recheck-here');   // 只补了无关检查
  assert.deepEqual(b.missing, ['heat', 'detergent']);
  assert.deepEqual(b.covered, ['appearance']);
  assert.equal(desk.summary.evidenceReady, 1);
  assert.equal(desk.summary.recheckHere, 1);

  // 旧洗消批记录保持当时事实，不被新状态改写
  assert.deepEqual(state.washes['wash-bad'].outcomes, [
    { cupId: 'cup-a', result: 'clean' }, { cupId: 'cup-b', result: 'clean' }
  ]);

  // 证据不足的单件不能恢复，且失败不占用版本
  assert.throws(() => h.send('release-inspection', {
    inspectionId: 'insp-2', cupIds: ['cup-b']
  }, 43, chief), { code: 'insufficient_evidence' });
  assert.equal(h.store.snapshot().inspections['insp-2'].revision, 1);

  // 第一次复检只覆盖 heat
  h.send('register-recheck', {
    inspectionId: 'insp-2', results: [{ cupId: 'cup-b', result: 'pass', conditions: ['heat'] }]
  }, 44, wash);
  desk = inspectionDesk(h.store.snapshot(), chief, 'insp-2');
  const b2 = desk.items.find((i) => i.cupId === 'cup-b')!;
  assert.deepEqual(b2.missing, ['detergent']);
  assert.equal(b2.releaseable, false);
  assert.throws(() => h.send('release-inspection', {
    inspectionId: 'insp-2', cupIds: ['cup-b']
  }, 45, chief), { code: 'insufficient_evidence' });

  // 第二次复检补齐 detergent（并带一项无关检查）
  h.send('register-recheck', {
    inspectionId: 'insp-2',
    results: [{ cupId: 'cup-b', result: 'pass', conditions: ['detergent', 'appearance'], note: '补检洗涤剂' }]
  }, 46, wash);
  h.send('release-inspection', { inspectionId: 'insp-2', cupIds: ['cup-a', 'cup-b'] }, 47, chief);
  state = h.store.snapshot();
  assert.equal(state.inspections['insp-2'].status, 'closed');
  assert.deepEqual(state.cups['cup-a'].inspectionHolds, []);
  assert.deepEqual(state.cups['cup-b'].inspectionHolds, []);
  const inv = stationInventory(state, chief, 'wash-a');
  assert.equal(inv.totals.available, 2);

  // 同义动作名与别名同样可用：新抽检单凭已存在的覆盖证据走别名恢复
  h.send('create-inspection', {
    inspectionId: 'insp-alias', batchId: 'wash-bad', conditions: ['heat'], cupIds: ['cup-a'], reason: '别名入口'
  }, 48, chief);
  h.send('restore-inspection', { inspectionId: 'insp-alias', cupIds: ['cup-a'] }, 49, chief);
  assert.equal(h.store.snapshot().inspections['insp-alias'].status, 'closed');

  // 时间线可按事件回读停用、复检与恢复证据，洗消明细保留各自覆盖条件
  const timelineB = cupTimeline(state, chief, 'cup-b', 0, 100);
  const kindsB = timelineB.entries.map((e) => e.kind);
  assert.ok(kindsB.includes('inspection-hold'));
  assert.ok(kindsB.includes('inspection-recheck'));
  assert.ok(kindsB.includes('inspection-release'));
  const coverFinishB = timelineB.entries.find((e) => e.kind === 'wash-finish' && e.reference === 'wash-cover');
  assert.match(coverFinishB?.detail ?? '', /覆盖条件:appearance/);
  const recheckEvents = timelineB.entries.filter((e) => e.kind === 'inspection-recheck');
  assert.equal(recheckEvents.length, 2);
  assert.match(recheckEvents[1].detail ?? '', /detergent/);
  const timelineA = cupTimeline(state, chief, 'cup-a', 0, 100);
  const coverFinishA = timelineA.entries.find((e) => e.kind === 'wash-finish' && e.reference === 'wash-cover');
  assert.match(coverFinishA?.detail ?? '', /覆盖条件:heat\|detergent/);
  assert.equal(reconcile(state, chief, 'market').consistent, true);
});

test('在借杯不抹掉原借用与退押权，正常归还先隔离，再凭后续洗消证据恢复', t => {
  const h = setup();
  t.after(() => h.store.close());

  // 首轮洗消 wash-bad-c
  issueAndReturn(h, 'cup-c', 'c1', 10);
  toWash(h, 'trip-c1', ['cup-c'], 14, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-bad-c', stationId: 'wash-a', cupIds: ['cup-c'] }, 16, wash);
  h.send('finish-wash', { batchId: 'wash-bad-c', revision: 1, outcomes: [{ cupId: 'cup-c', result: 'clean' }] }, 22, wash);
  h.send('start-transfer', { transferId: 'trip-c2', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-c'] }, 24, wash);
  h.send('receive-transfer', { transferId: 'trip-c2', revision: 1, cupIds: ['cup-c'] }, 25, vendor);

  // 第二轮借用在抽检时仍在借
  h.send('issue-cup', {
    loanId: 'loan-c2', stationId: 'vendor-a', cupId: 'cup-c', customerRef: 'cust-c2',
    paymentId: 'dep-c2', paymentRef: 'paper-dep-c2'
  }, 27, vendor);
  h.send('submit-inspection', {
    inspectionId: 'insp-3', batchId: 'wash-bad-c', conditions: ['heat'], cupIds: ['cup-c'],
    reason: '温度记录有误'
  }, 30, chief);

  let state = h.store.snapshot();
  assert.equal(state.loans['loan-c2'].status, 'open');
  assert.equal(state.cups['cup-c'].status, 'issued');
  assert.deepEqual(state.cups['cup-c'].inspectionHolds, ['insp-3']);
  const status = loanStatus(state, chief, 'loan-c2', 'cust-c2');
  assert.equal(status.loan.amount, 500);
  assert.equal(status.payments[0].id, 'dep-c2');
  assert.equal(status.payments[0].kind, 'deposit');
  assert.equal(inspectionDesk(state, chief, 'insp-3').items[0].category, 'on-loan');

  // 顾客正常归还：退款凭证照常生成，杯具先隔离而不是直接转脏杯流程
  const returned = h.send('return-cup', {
    loanId: 'loan-c2', revision: 1, cupId: 'cup-c', stationId: 'return-a', customerRef: 'cust-c2',
    refundId: 'ref-c2', refundRef: 'paper-ref-c2'
  }, 35, returns);
  const refundValue = returned.value as { payment: { kind: string; amount: number } };
  assert.equal(refundValue.payment.kind, 'refund');
  assert.equal(refundValue.payment.amount, 500);
  state = h.store.snapshot();
  assert.equal(state.loans['loan-c2'].status, 'returned');
  assert.equal(state.loans['loan-c2'].refundId, 'ref-c2');
  assert.equal(state.loans['loan-c2'].returnStation, 'return-a');
  assert.equal(state.payments['ref-c2'].kind, 'refund');
  assert.equal(state.payments['ref-c2'].stationId, 'return-a');
  assert.equal(state.cups['cup-c'].status, 'quarantine');
  assert.equal(state.cups['cup-c'].stationId, 'return-a');
  assert.equal(state.cups['cup-c'].loanId, undefined);
  const isolation = Object.values(state.incidents).find((i) => i.cupId === 'cup-c' && i.state === 'open');
  assert.ok(isolation);
  assert.match(isolation!.reason, /insp-3/);
  const item3 = state.inspections['insp-3'].items[0];
  assert.equal(item3.isolationIncidentId, isolation!.id);
  assert.equal(inspectionDesk(state, chief, 'insp-3').items[0].category, 'isolated');
  // 借用、押金、退款与隔离在同一套账内仍然闭合
  assert.equal(reconcile(state, chief, 'market').consistent, true);

  // 主管按既有异常流程修复隔离杯，随后走一轮带条件覆盖的独立洗消
  h.send('resolve-incident', { incidentId: isolation!.id, revision: 1, outcome: 'repair' }, 40, chief);
  toWash(h, 'trip-c3', ['cup-c'], 42, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-c2', stationId: 'wash-a', cupIds: ['cup-c'] }, 44, wash);
  h.send('finish-wash', {
    batchId: 'wash-c2', revision: 1,
    outcomes: [{ cupId: 'cup-c', result: 'clean', checks: ['heat'] }]
  }, 50, wash);

  state = h.store.snapshot();
  assert.equal(inspectionDesk(state, chief, 'insp-3').items[0].category, 'evidence-ready');
  h.send('release-inspection', { inspectionId: 'insp-3', cupIds: ['cup-c'] }, 52, chief);
  state = h.store.snapshot();
  assert.equal(state.inspections['insp-3'].status, 'closed');
  assert.deepEqual(state.cups['cup-c'].inspectionHolds, []);
  assert.equal(state.cups['cup-c'].status, 'clean');
  assert.equal(state.cups['cup-c'].stationId, 'wash-a');
  // 原洗消凭证仍按当时事实回读：被质疑批没有后来补写的条件
  assert.deepEqual(state.washes['wash-bad-c'].outcomes, [{ cupId: 'cup-c', result: 'clean' }]);
  const timeline = cupTimeline(state, chief, 'cup-c', 0, 100);
  const kinds = timeline.entries.map((e) => e.kind);
  assert.ok(kinds.includes('inspection-hold'));
  assert.ok(kinds.includes('isolation'));
  assert.ok(kinds.includes('inspection-isolate'));
  assert.ok(kinds.includes('inspection-release'));
  assert.equal(reconcile(state, chief, 'market').consistent, true);
});

test('HTTP 入口提供抽检单查询并强制主管身份', async t => {
  const h = setup();
  // 先在服务层造出一条已结束洗消记录
  issueAndReturn(h, 'cup-a', 'http1', 10);
  toWash(h, 'trip-http', ['cup-a'], 14, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-http', stationId: 'wash-a', cupIds: ['cup-a'] }, 16, wash);
  h.send('finish-wash', {
    batchId: 'wash-http', revision: 1, outcomes: [{ cupId: 'cup-a', result: 'clean' }]
  }, 22, wash);

  const adminKey = 'a'.repeat(33);
  const washKey = 'b'.repeat(33);
  let now = 60;
  const errors: unknown[] = [];
  const app = server({
    service: h.service, clock: () => now, onError: (error) => errors.push(error),
    accounts: new Accounts([{ key: adminKey, actor: chief }, { key: washKey, actor: wash }])
  });
  const port = await new Promise<number>((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', () => resolve((app.address() as AddressInfo).port));
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    h.store.close();
  });
  const url = 'http://127.0.0.1:' + port;
  const auth = (key: string) => ({ Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' });
  const get = (path: string, key?: string) => fetch(url + path, key ? { headers: auth(key) } : {});
  const post = (key: string, data: unknown) => fetch(url + '/v1/commands', {
    method: 'POST', headers: auth(key), body: JSON.stringify(data)
  });

  assert.equal((await get('/health')).status, 200);
  assert.equal((await get('/v1/inspections/insp-http')).status, 401);

  const submitted = await post(adminKey, {
    id: 'http-insp-1', action: 'submit-inspection',
    data: {
      inspectionId: 'insp-http', batchId: 'wash-http',
      conditions: ['heat'], cupIds: ['cup-a'], reason: 'HTTP 提交抽检结论'
    }
  });
  assert.equal(submitted.status, 200);
  const receipt = await submitted.json();
  assert.equal(receipt.subject, 'insp-http');
  assert.equal(receipt.value.status, 'open');

  const detail = await (await get('/v1/inspections/insp-http', adminKey)).json();
  assert.equal(detail.summary.total, 1);
  assert.equal(detail.items[0].category, 'recheck-here');
  const marketList = await (await get('/v1/markets/market/inspections', adminKey)).json();
  assert.equal(marketList.length, 1);
  assert.equal(marketList[0].id, 'insp-http');
  const listAll = await (await get('/v1/inspections?marketId=market', adminKey)).json();
  assert.equal(listAll.length, 1);
  const cupView = await (await get('/v1/cups/cup-a/inspection', adminKey)).json();
  assert.equal(cupView.cases[0].inspectionId, 'insp-http');
  const desk = await (await get('/v1/stations/wash-a/inspections', adminKey)).json();
  assert.equal(desk.tasks.length, 1);
  assert.equal(desk.tasks[0].cupId, 'cup-a');

  // 洗消经办人不能提交主管抽检结论
  const forbidden = await post(washKey, {
    id: 'http-insp-2', action: 'submit-inspection',
    data: {
      inspectionId: 'insp-http-2', batchId: 'wash-http',
      conditions: ['heat'], cupIds: ['cup-a'], reason: '越权'
    }
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error, 'forbidden');
  assert.deepEqual(errors, []);
});

test('receive-inspection 登记追回接收并校验流转位置，本站经办人可登记，在借在途被拒', t => {
  const h = setup();
  t.after(() => h.store.close());

  issueAndReturn(h, 'cup-a', 'r-a', 10);
  issueAndReturn(h, 'cup-b', 'r-b', 13);
  issueAndReturn(h, 'cup-c', 'r-c', 16);
  toWash(h, 'trip-rbad', ['cup-a', 'cup-b', 'cup-c'], 20, 'wash-a', wash);
  h.send('start-wash', { batchId: 'wash-r', stationId: 'wash-a', cupIds: ['cup-a', 'cup-b', 'cup-c'] }, 22, wash);
  h.send('finish-wash', {
    batchId: 'wash-r', revision: 1,
    outcomes: [{ cupId: 'cup-a', result: 'clean' }, { cupId: 'cup-b', result: 'clean' },
      { cupId: 'cup-c', result: 'clean' }]
  }, 28, wash);
  h.send('start-transfer', { transferId: 'trip-rback', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-a', 'cup-b', 'cup-c'] }, 30, wash);
  h.send('receive-transfer', { transferId: 'trip-rback', revision: 1, cupIds: ['cup-a', 'cup-b', 'cup-c'] }, 31, vendor);
  // cup-b 抽检时仍在借；cup-c 已装车追回且在途
  h.send('issue-cup', {
    loanId: 'loan-rb', stationId: 'vendor-a', cupId: 'cup-b', customerRef: 'cust-rb',
    paymentId: 'dep-rb', paymentRef: 'paper-dep-rb'
  }, 32, vendor);
  h.send('start-transfer', { transferId: 'trip-rc', source: 'vendor-a', target: 'wash-a', cupIds: ['cup-c'] }, 33, vendor);

  h.send('submit-inspection', {
    inspectionId: 'insp-r', batchId: 'wash-r', conditions: ['heat'],
    cupIds: ['cup-a', 'cup-b', 'cup-c'], reason: '追回复检'
  }, 34, chief);

  // 洗消站经办人把原在经营站的 cup-a 实际接收到 wash-a
  const received = h.send('receive-inspection', {
    inspectionId: 'insp-r', stationId: 'wash-a', cupIds: ['cup-a'], note: '主管安排追回'
  }, 35, wash);
  assert.equal(received.subject, 'insp-r');
  let state = h.store.snapshot();
  assert.equal(state.cups['cup-a'].stationId, 'wash-a');
  assert.equal(state.inspections['insp-r'].items[0].receipt?.kind, 'registered');
  assert.equal(state.inspections['insp-r'].items[0].receipt?.note, '主管安排追回');
  assert.equal(inspectionDesk(state, chief, 'insp-r').items.find((i) => i.cupId === 'cup-a')!.category,
    'recheck-here');

  // 在借杯不能直接登记接收
  assert.throws(() => h.send('receive-inspection', {
    inspectionId: 'insp-r', stationId: 'wash-a', cupIds: ['cup-b']
  }, 36, wash), { code: 'cup_on_loan' });
  // 在途杯必须走调拨签收
  assert.throws(() => h.send('receive-inspection', {
    inspectionId: 'insp-r', stationId: 'wash-a', cupIds: ['cup-c']
  }, 37, wash), { code: 'cup_in_transit' });
  // 不能替其他站点登记接收
  assert.throws(() => h.send('receive-inspection', {
    inspectionId: 'insp-r', stationId: 'return-a', cupIds: ['cup-a']
  }, 38, wash), { code: 'forbidden' });

  // cup-c 经调拨如实签收，接收事实回写；cup-a 就地复检覆盖 heat 后逐件恢复
  h.send('receive-transfer', { transferId: 'trip-rc', revision: 1, cupIds: ['cup-c'] }, 39, wash);
  h.send('register-recheck', {
    inspectionId: 'insp-r', cupId: 'cup-a', result: 'pass', conditions: ['heat']
  }, 40, wash);
  h.send('release-inspection', { inspectionId: 'insp-r', cupIds: ['cup-a'] }, 41, chief);
  state = h.store.snapshot();
  assert.deepEqual(state.cups['cup-a'].inspectionHolds, []);
  assert.equal(state.inspections['insp-r'].items.find((i) => i.cupId === 'cup-c')!.receipt?.kind, 'transfer');
  assert.equal(inspectionDesk(state, chief, 'insp-r').items.find((i) => i.cupId === 'cup-a')!.category,
    'released');
  assert.equal(reconcile(state, chief, 'market').consistent, true);
});
