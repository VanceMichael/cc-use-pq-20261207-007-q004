import { result } from '../core/model.js';
import type {
  Actor, Command, Cup, Inspection, InspectionEvidence, InspectionItem, InspectionItemState,
  InspectionRecheck, State, Station
} from '../core/model.js';
import { accessStation, manager, station } from '../core/access.js';
import { BusinessError, check, found, id, object, string, unused, version } from '../core/validate.js';

/* ------------------------------------------------------------------ */
/* 输入归一化：命令字段在保持规范命名的同时兼容常见同义写法              */
/* ------------------------------------------------------------------ */

function pick(data: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(data, key) && data[key] !== undefined && data[key] !== null) {
      return data[key];
    }
  }
  return undefined;
}

/** 清洗条件代码：允许字母、数字、连字符、下划线或中文短词，按原文精确匹配覆盖 */
function conditionToken(value: unknown, label: string): string {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    value = pick(row, ['name', 'condition', 'code', 'key', 'check', 'id']);
  }
  check(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 40 &&
    !/[\x00-\x1f\x7f]/.test(value), 'invalid_condition', label + '含无效清洗条件', 400);
  return value.trim();
}

/** 接受字符串（逗号/顿号/分号分隔）或字符串/对象数组，返回去重后的条件代码 */
export function conditionList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  let raw: unknown[];
  if (Array.isArray(value)) {
    raw = value;
  } else if (typeof value === 'string') {
    raw = value.split(/[,，、;；]+/).map((item) => item.trim()).filter(Boolean);
  } else {
    throw new BusinessError('invalid_conditions', label + '须为条件清单', 400);
  }
  check(raw.length <= 40, 'invalid_conditions', label + '数量超出范围', 400);
  const list = raw.map((item) => conditionToken(item, label));
  return [...new Set(list)];
}

function cupIdList(value: unknown, label = '受影响杯具'): string[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= 200,
    'invalid_list', label + '清单无效', 400);
  const list = value.map((item) => id(item, label));
  check(new Set(list).size === list.length, 'duplicate_item', label + '含重复编号', 400);
  return list;
}

function optionalVersion(value: unknown, current: number): void {
  if (value !== undefined) version(value, current);
}

function optionalText(value: unknown, label: string, max = 300): string | undefined {
  if (value === undefined) return undefined;
  return string(value, label, max);
}

function recheckResult(value: unknown): InspectionRecheck['result'] {
  if (value === undefined) return 'pass';
  if (typeof value === 'boolean') return value ? 'pass' : 'fail';
  const textValue = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (['pass', 'passed', 'ok', 'clean', 'covered', 'true'].includes(textValue)) return 'pass';
  if (['fail', 'failed', 'bad', 'quarantine', 'missing', 'false'].includes(textValue)) return 'fail';
  throw new BusinessError('invalid_choice', '复检结果须为 pass 或 fail', 400);
}

interface RecheckInput {
  cupId: string;
  result: InspectionRecheck['result'];
  conditions: string[];
  note?: string;
}

function readRechecks(data: Record<string, unknown>): RecheckInput[] {
  const rows = pick(data, ['results', 'rechecks', 'items', 'records']);
  if (Array.isArray(rows)) {
    return rows.map((raw) => {
      const row = object(raw);
      return {
        cupId: id(pick(row, ['cupId', 'cup', 'cup_id']), '复检杯具'),
        result: recheckResult(pick(row, ['result', 'outcome', 'verdict', 'passed'])),
        conditions: conditionList(pick(row, ['conditions', 'checks', 'covered', 'checkItems', 'verified', 'conditionCodes']),
          '复检覆盖条件'),
        note: optionalText(pick(row, ['note', 'remark']), '复检说明')
      };
    });
  }
  const sharedConditions = conditionList(pick(data, ['conditions', 'checks', 'covered', 'conditionCodes']), '复检覆盖条件');
  const result = recheckResult(pick(data, ['result', 'outcome', 'verdict', 'passed']));
  const note = optionalText(pick(data, ['note', 'remark']), '复检说明');
  const single = pick(data, ['cupId', 'cup']);
  if (typeof single === 'string') {
    return [{ cupId: id(single, '复检杯具'), result, conditions: sharedConditions, note }];
  }
  const cups = pick(data, ['cupIds', 'cups', 'affectedCups']);
  if (Array.isArray(cups)) {
    return cupIdList(cups, '复检杯具').map((cupId) => ({ cupId, result, conditions: sharedConditions, note }));
  }
  throw new BusinessError('invalid_recheck', '缺少复检杯具或复检结果清单', 400);
}

/* ------------------------------------------------------------------ */
/* 证据与单件判定：所有放行判断都落到单只杯的证据并集上                  */
/* ------------------------------------------------------------------ */

export interface EvidenceEvaluation {
  covered: string[];
  missing: string[];
  sources: InspectionEvidence[];
}

/** 汇总该杯在被质疑批之后的独立洗消记录与已登记复检所覆盖的条件 */
export function evaluateEvidence(state: State, insp: Inspection, item: InspectionItem): EvidenceEvaluation {
  const covered = new Set<string>();
  const sources: InspectionEvidence[] = [];
  const suspect = state.washes[insp.batchId];
  for (const batch of Object.values(state.washes)) {
    if (batch.id === insp.batchId) continue;
    if (batch.marketId !== insp.marketId || batch.status !== 'complete' || batch.finishedAt === undefined) continue;
    // 只承认被质疑记录之后的下一轮及更晚的独立洗消
    if (suspect?.finishedAt !== undefined && batch.finishedAt <= suspect.finishedAt) continue;
    if (!batch.items.includes(item.cupId)) continue;
    const outcome = batch.outcomes.find((row) => row.cupId === item.cupId);
    const checks = outcome?.checks ?? [];
    if (checks.length > 0) {
      for (const code of checks) covered.add(code);
      sources.push({
        kind: 'wash', refId: batch.id, at: batch.finishedAt, stationId: batch.stationId,
        conditions: [...checks], result: outcome?.result
      });
    }
  }
  for (const recheck of item.rechecks) {
    if (recheck.result === 'pass' && recheck.conditions.length > 0) {
      for (const code of recheck.conditions) covered.add(code);
      sources.push({
        kind: 'recheck', refId: recheck.id, at: recheck.at, stationId: recheck.stationId,
        conditions: [...recheck.conditions], result: recheck.result
      });
    }
  }
  return {
    covered: [...covered],
    missing: insp.conditions.filter((code) => !covered.has(code)),
    sources
  };
}

export type InspectionCategory =
  | 'released' | 'retired' | 'on-loan' | 'in-transit' | 'washing'
  | 'isolated' | 'evidence-ready' | 'recheck-here' | 'recover';

const CATEGORY_LABELS: Record<InspectionCategory, string> = {
  released: '已凭证据恢复发放资格',
  retired: '杯具已报废或押金没收',
  'on-loan': '在借中：原借用与退押权保留，正常归还时先隔离',
  'in-transit': '已装车在途：须如实签收，签收后仍处暂停',
  washing: '正在独立洗消：等待新一轮记录',
  isolated: '已隔离：按异常隔离/修复流程处理',
  'evidence-ready': '已取得足够放行依据：主管可按单件恢复',
  'recheck-here': '杯在洗消/归还站且无在途借用：可就地复检',
  recover: '仍需追回至洗消或归还站后再复检'
};

export interface AdjudicatedItem extends InspectionItem {
  category: InspectionCategory;
  categoryLabel: string;
  cupStatus: Cup['status'];
  stationId: string;
  stationKind?: Station['kind'];
  transferId?: string;
  loanId?: string;
  covered: string[];
  missing: string[];
  evidence: InspectionEvidence[];
  releaseable: boolean;
  recheckable: boolean;
  /** 处置分类的同义字段，便于按处置口径查询 */
  disposition: InspectionCategory;
  /** 单件抽检状态的同义字段（held/released/retired） */
  status: InspectionItemState;
}

export function adjudicateItem(state: State, insp: Inspection, item: InspectionItem): AdjudicatedItem {
  const cup = found(state.cups, item.cupId, '杯具');
  const site = state.stations[cup.stationId];
  const evaluation = evaluateEvidence(state, insp, item);
  let category: InspectionCategory;
  if (item.state === 'released') {
    category = 'released';
  } else if (item.state === 'retired' || cup.status === 'retired') {
    category = 'retired';
  } else if (cup.status === 'issued') {
    category = 'on-loan';
  } else if (cup.transferId) {
    category = 'in-transit';
  } else if (cup.status === 'washing') {
    category = 'washing';
  } else if (cup.status === 'quarantine') {
    category = 'isolated';
  } else if (evaluation.missing.length === 0) {
    category = 'evidence-ready';
  } else if (site && (site.kind === 'wash' || site.kind === 'return') &&
    (cup.status === 'clean' || cup.status === 'dirty')) {
    category = 'recheck-here';
  } else {
    category = 'recover';
  }
  return {
    ...item,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    cupStatus: cup.status,
    stationId: cup.stationId,
    stationKind: site?.kind,
    transferId: cup.transferId,
    loanId: cup.loanId,
    covered: evaluation.covered,
    missing: evaluation.missing,
    evidence: evaluation.sources,
    releaseable: item.state === 'held' && evaluation.missing.length === 0,
    recheckable: category === 'recheck-here',
    disposition: category,
    status: item.state
  };
}

/** 杯具当前仍生效的抽检停用关联 */
export function activeHoldRefs(state: State, cupId: string): Array<{ inspection: Inspection; item: InspectionItem }> {
  const cup = state.cups[cupId];
  if (!cup) return [];
  const refs: Array<{ inspection: Inspection; item: InspectionItem }> = [];
  for (const inspectionId of cup.inspectionHolds ?? []) {
    const inspection = state.inspections[inspectionId];
    if (!inspection) continue;
    const item = inspection.items.find((row) => row.cupId === cupId);
    if (item && item.state === 'held') refs.push({ inspection, item });
  }
  return refs;
}

function refreshClosed(inspection: Inspection, at: number): void {
  if (inspection.status === 'open' && inspection.items.every((item) => item.state !== 'held')) {
    inspection.status = 'closed';
    inspection.closedAt = at;
  }
}

/* ------------------------------------------------------------------ */
/* 办理：提交抽检结论                                                    */
/* ------------------------------------------------------------------ */

export function submitInspection(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  const inspectionId = id(pick(data, ['inspectionId', 'spotCheckId', 'checkId', 'sampleId', 'caseId', 'id']), '抽检单');
  unused(state.inspections, inspectionId, '抽检单');
  const batchId = id(pick(data, ['batchId', 'washBatchId', 'washRecordId', 'recordId', 'batchNo', 'washId']), '洗消记录批');
  const batch = found(state.washes, batchId, '洗消批');
  check(batch.status === 'complete' && batch.finishedAt !== undefined,
    'wash_record_open', '被引用的洗消记录尚未结束，不能作为有误记录', 409);
  const conditions = conditionList(pick(data, ['conditions', 'conditionCodes', 'checks', 'checkItems', 'concerns']), '抽检关注条件');
  check(conditions.length > 0, 'invalid_conditions', '请明确抽检关注的清洗条件', 400);
  const cupIds = cupIdList(pick(data, ['cupIds', 'affectedCups', 'scopeCups', 'cups', 'scope', 'items']));
  const reason = string(pick(data, ['reason', 'finding', 'conclusion', 'summary', 'note']) ?? '', '抽检结论依据', 300);
  const market = found(state.markets, batch.marketId, '市集');
  check(market.status !== 'closed', 'market_closed', '市集已关闭，不能新增抽检结论', 409);
  found(state.stations, batch.stationId, '洗消站');
  for (const cupId of cupIds) {
    const cup = found(state.cups, cupId, '杯具');
    check(cup.marketId === batch.marketId, 'cross_market', '受影响杯具与洗消批不属于同一市集');
    // 同一个洗消批只对名册内、且被明确列入范围的杯起作用
    check(batch.items.includes(cupId), 'scope_mismatch',
      '杯具 ' + cupId + ' 不在所引洗消批名册内，不能按该批停用');
  }
  const at = cmd.at;
  const items: InspectionItem[] = cupIds.map((cupId) => ({
    cupId,
    state: 'held',
    conditions: [...conditions],
    reason,
    createdAt: at,
    suspectBatchId: batch.id,
    suspectFinishedAt: batch.finishedAt,
    rechecks: [],
    events: [{
      at, type: 'submitted', actor: cmd.actor.id,
      detail: '依据洗消批 ' + batch.id + ' 的记录异常暂停发放；关注条件：' + conditions.join('、')
    }]
  }));
  const inspection: Inspection = {
    id: inspectionId, marketId: batch.marketId, batchId: batch.id, stationId: batch.stationId,
    conditions: [...conditions], reason, actor: cmd.actor.id, status: 'open',
    createdAt: at, revision: 1, items
  };
  state.inspections[inspectionId] = inspection;
  for (const cupId of cupIds) {
    const cup = state.cups[cupId];
    const holds = cup.inspectionHolds ?? [];
    if (!holds.includes(inspectionId)) cup.inspectionHolds = [...holds, inspectionId];
    cup.revision += 1;
  }
  return result(inspectionId, inspection);
}

/* ------------------------------------------------------------------ */
/* 办理：登记受影响杯的实际接收（追回直送复检点；在途杯走调拨签收钩子）    */
/* ------------------------------------------------------------------ */

export function receiveInspection(state: State, cmd: Command) {
  const data = cmd.data;
  const inspection = found(state.inspections,
    id(pick(data, ['inspectionId', 'spotCheckId', 'checkId', 'caseId', 'id']), '抽检单'), '抽检单');
  optionalVersion(pick(data, ['revision']), inspection.revision);
  const stationValue = pick(data, ['stationId', 'receivedStation', 'site']);
  const stationId = typeof stationValue === 'string'
    ? id(stationValue, '接收站点')
    : inspection.stationId;
  const at = station(state, cmd.actor, stationId);
  const cupIds = cupIdList(pick(data, ['cupIds', 'affectedCups', 'scopeCups', 'cups', 'items']), '接收杯具');
  const note = optionalText(pick(data, ['note', 'remark']), '接收说明');
  for (const cupId of cupIds) {
    const cup = found(state.cups, cupId, '杯具');
    const item = inspection.items.find((row) => row.cupId === cupId);
    check(item, 'inspection_scope', '杯具不在该抽检单范围内', 404);
    check(item.state === 'held', 'inspection_item_state', '该杯具的抽检事项已经终结', 409);
    check(cup.status !== 'issued', 'cup_on_loan', '在借杯具保留原借用与退押权，应在正常归还时隔离，不能直接接收', 409);
    check(!cup.transferId, 'cup_in_transit', '在途杯具须通过 receive-transfer 如实签收', 409);
    check(cup.status !== 'retired', 'cup_retired', '杯具已报废，无需接收', 409);
    cup.stationId = at.id;
    cup.revision += 1;
    item.receipt = { at: cmd.at, stationId: at.id, kind: 'registered', actor: cmd.actor.id, note };
    item.events.push({
      at: cmd.at, type: 'receipt', actor: cmd.actor.id,
      detail: '实际接收到 ' + at.id + (note ? '：' + note : '')
    });
  }
  inspection.revision += 1;
  return result(inspection.id, { inspection, received: cupIds });
}

/** receive-transfer 成功后调用：把如实签收事实回写到抽检单件，停用不解除 */
export function annotateTransferReceipt(
  state: State, cup: Cup, transferId: string, stationId: string, at: number, actor: string
): void {
  for (const ref of activeHoldRefs(state, cup.id)) {
    const { inspection, item } = ref;
    if (item.receipt?.kind === 'transfer' && item.receipt.transferId === transferId) continue;
    item.receipt = { at, stationId, kind: 'transfer', transferId, actor };
    item.events.push({
      at, type: 'receipt', ref: transferId, actor,
      detail: '调拨 ' + transferId + ' 已如实签收至 ' + stationId + '，签收后继续抽检暂停'
    });
    inspection.revision += 1;
  }
}

/** 正常归还命中抽检暂停时调用：登记隔离事实（杯具已由 loans 层置为 quarantine 并建异常单） */
export function recordCupIsolation(state: State, cupId: string, incidentId: string, at: number): void {
  for (const { inspection, item } of activeHoldRefs(state, cupId)) {
    item.isolationIncidentId = incidentId;
    item.events.push({
      at, type: 'isolation', ref: incidentId,
      detail: '正常归还时先行隔离（异常单 ' + incidentId + '），原借用与退款凭证保持有效'
    });
    inspection.revision += 1;
  }
}

/** 借用被主管没收、杯具报废时终结对应抽检单件 */
export function markCupRetiredFromInspections(
  state: State, cupId: string, at: number, detail: string
): void {
  const cup = found(state.cups, cupId, '杯具');
  for (const { inspection, item } of activeHoldRefs(state, cupId)) {
    item.state = 'retired';
    item.retiredAt = at;
    item.events.push({ at, type: 'retired', detail });
    cup.inspectionHolds = (cup.inspectionHolds ?? []).filter((hold) => hold !== inspection.id);
    inspection.revision += 1;
    refreshClosed(inspection, at);
  }
}

/* ------------------------------------------------------------------ */
/* 办理：登记复检（可只覆盖部分条件，证据按件累计）                       */
/* ------------------------------------------------------------------ */

export function registerRecheck(state: State, cmd: Command) {
  const data = cmd.data;
  const inspection = found(state.inspections,
    id(pick(data, ['inspectionId', 'spotCheckId', 'checkId', 'caseId', 'id']), '抽检单'), '抽检单');
  optionalVersion(pick(data, ['revision']), inspection.revision);
  const inputs = readRechecks(data);
  check(inputs.length > 0, 'invalid_recheck', '复检记录不能为空', 400);
  const recheckIdValue = pick(data, ['recheckId', 'recordId']);
  const prefix = typeof recheckIdValue === 'string' ? id(recheckIdValue, '复检单号') : 'rc-' + cmd.id;
  const declaredStation = pick(data, ['stationId']);
  if (typeof declaredStation === 'string') id(declaredStation, '复检站点');

  const records: InspectionRecheck[] = [];
  inputs.forEach((entry, index) => {
    const cup = found(state.cups, entry.cupId, '杯具');
    const item = inspection.items.find((row) => row.cupId === entry.cupId);
    check(item, 'inspection_scope', '杯具不在该抽检单范围内', 404);
    check(item.state === 'held', 'inspection_item_state', '该杯具抽检事项已经终结', 409);
    check(cup.status !== 'issued', 'cup_on_loan', '在借杯具须先正常归还并隔离，再登记复检', 409);
    check(!cup.transferId, 'cup_in_transit', '在途杯具须先签收再复检', 409);
    check(cup.status !== 'washing', 'wash_in_progress', '杯具正在独立洗消，待洗消记录完成后判定', 409);
    check(cup.status !== 'retired', 'cup_retired', '杯具已报废，不能复检', 409);
    const site = found(state.stations, cup.stationId, '杯具所在站点');
    if (typeof declaredStation === 'string') {
      check(declaredStation === cup.stationId, 'recheck_site', '复检站点须与杯具实际所在站点一致');
    }
    accessStation(cmd.actor, site);
    const record: InspectionRecheck = {
      id: inputs.length === 1 ? prefix : prefix + '-' + (index + 1),
      at: cmd.at, stationId: cup.stationId, actor: cmd.actor.id,
      result: entry.result, conditions: entry.conditions, note: entry.note
    };
    item.rechecks.push(record);
    item.events.push({
      at: cmd.at, type: 'recheck', ref: record.id, actor: cmd.actor.id,
      detail: '复检' + (entry.result === 'pass' ? '通过' : '未通过') +
        '，本次覆盖条件：' + (entry.conditions.join('、') || '无（仅无关检查）')
    });
    records.push(record);
  });
  inspection.revision += 1;
  return result(inspection.id, { inspection, rechecks: records });
}

/* ------------------------------------------------------------------ */
/* 办理：主管按单件证据恢复资格（证据不齐整件拒绝，不做整批放行）         */
/* ------------------------------------------------------------------ */

export function releaseInspection(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  const inspection = found(state.inspections,
    id(pick(data, ['inspectionId', 'spotCheckId', 'checkId', 'caseId', 'id']), '抽检单'), '抽检单');
  optionalVersion(pick(data, ['revision']), inspection.revision);
  const cupValue = pick(data, ['cupIds', 'affectedCups', 'scopeCups', 'cups', 'items', 'selected']);
  const cupIds = cupValue === undefined
    ? inspection.items.filter((item) => item.state === 'held').map((item) => item.cupId)
    : cupIdList(cupValue, '恢复杯具');
  check(cupIds.length > 0, 'invalid_list', '请指定需要恢复资格的杯具', 400);
  const released: string[] = [];
  for (const cupId of cupIds) {
    const cup = found(state.cups, cupId, '杯具');
    const item = inspection.items.find((row) => row.cupId === cupId);
    check(item, 'inspection_scope', '杯具不在该抽检单范围内', 404);
    check(item.state === 'held', 'inspection_item_state', '杯具 ' + cupId + ' 已恢复或已终结', 409);
    const evaluation = evaluateEvidence(state, inspection, item);
    check(evaluation.missing.length === 0, 'insufficient_evidence',
      '杯具 ' + cupId + ' 仍缺少放行证据条件：' + evaluation.missing.join('、') +
      '；只允许证据齐备的单件恢复，不能按调拨或旧批状态整批放行', 409);
    item.state = 'released';
    item.releasedAt = cmd.at;
    item.clearance = { at: cmd.at, actor: cmd.actor.id, evidence: evaluation.sources };
    item.events.push({
      at: cmd.at, type: 'released', actor: cmd.actor.id,
      detail: '证据齐备（' + evaluation.sources.map((source) => source.kind + ':' + source.refId).join('，') +
        '），主管恢复发放资格'
    });
    cup.inspectionHolds = (cup.inspectionHolds ?? []).filter((hold) => hold !== inspection.id);
    cup.revision += 1;
    released.push(cupId);
  }
  refreshClosed(inspection, cmd.at);
  inspection.revision += 1;
  return result(inspection.id, { inspection, released });
}

export function closeInspection(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  const inspection = found(state.inspections,
    id(pick(data, ['inspectionId', 'spotCheckId', 'checkId', 'caseId', 'id']), '抽检单'), '抽检单');
  optionalVersion(pick(data, ['revision']), inspection.revision);
  check(inspection.items.every((item) => item.state !== 'held'),
    'inspection_open_items', '仍有杯具处于抽检停用或证据不足，不能闭合抽检单', 409);
  if (inspection.status === 'open') {
    inspection.status = 'closed';
    inspection.closedAt = cmd.at;
    inspection.revision += 1;
  }
  return result(inspection.id, inspection);
}

/* ------------------------------------------------------------------ */
/* 查询：主管工作台与证据回读                                            */
/* ------------------------------------------------------------------ */

function summarize(items: AdjudicatedItem[]) {
  const count = (category: InspectionCategory) => items.filter((item) => item.category === category).length;
  return {
    total: items.length,
    held: items.filter((item) => item.state === 'held').length,
    released: items.filter((item) => item.state === 'released').length,
    retired: items.filter((item) => item.state === 'retired').length,
    evidenceReady: count('evidence-ready'),
    recheckHere: count('recheck-here'),
    recover: count('recover'),
    onLoan: count('on-loan'),
    inTransit: count('in-transit'),
    washing: count('washing'),
    isolated: count('isolated')
  };
}

export function inspectionDesk(state: State, who: Actor, inspectionId: string) {
  manager(who);
  const inspection = found(state.inspections, inspectionId, '抽检单');
  const items = inspection.items.map((item) => adjudicateItem(state, inspection, item));
  return { inspection, summary: summarize(items), items };
}

export function marketInspectionList(state: State, who: Actor, marketId: string) {
  manager(who);
  found(state.markets, marketId, '市集');
  return Object.values(state.inspections)
    .filter((row) => row.marketId === marketId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((inspection) => {
      const items = inspection.items.map((item) => adjudicateItem(state, inspection, item));
      return {
        id: inspection.id, marketId: inspection.marketId, batchId: inspection.batchId,
        stationId: inspection.stationId, conditions: inspection.conditions, reason: inspection.reason,
        actor: inspection.actor, status: inspection.status, createdAt: inspection.createdAt,
        closedAt: inspection.closedAt, revision: inspection.revision, summary: summarize(items)
      };
    });
}

export function cupInspectionView(state: State, who: Actor, cupId: string) {
  manager(who);
  const cup = found(state.cups, cupId, '杯具');
  const cases = Object.values(state.inspections)
    .filter((inspection) => inspection.items.some((item) => item.cupId === cupId))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((inspection) => {
      const item = inspection.items.find((row) => row.cupId === cupId)!;
      return { inspectionId: inspection.id, revision: inspection.revision, status: inspection.status,
        batchId: inspection.batchId, conditions: inspection.conditions, reason: inspection.reason,
        createdAt: inspection.createdAt, item: adjudicateItem(state, inspection, item) };
    });
  return { cup, holds: cup.inspectionHolds ?? [], cases };
}

export function stationInspectionDesk(state: State, who: Actor, stationId: string) {
  const at = station(state, who, stationId);
  const rows: Array<{ inspectionId: string; item: AdjudicatedItem }> = [];
  for (const inspection of Object.values(state.inspections)) {
    for (const item of inspection.items) {
      const cup = state.cups[item.cupId];
      if (cup && cup.stationId === at.id && item.state === 'held') {
        rows.push({ inspectionId: inspection.id, item: adjudicateItem(state, inspection, item) });
      }
    }
  }
  rows.sort((a, b) => a.item.cupId.localeCompare(b.item.cupId));
  return {
    station: at, clock: state.clock,
    tasks: rows.map(({ inspectionId, item }) => ({ inspectionId, ...item }))
  };
}
