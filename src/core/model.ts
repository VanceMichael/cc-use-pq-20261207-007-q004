import type { MerchantBill } from '../finance/merchant.js';
import type { Recall } from '../fulfillment/recall.js';
import type { Product, Lot } from '../sales/catalogue.js';
import type { Order } from '../sales/orders.js';
export type Role = 'manager' | 'vendor' | 'return-desk' | 'wash-desk';
export interface Actor {
  id: string;
  role: Role;
  scope: string;
}
export interface Market {
  id: string;
  name: string;
  starts: number;
  ends: number;
  status: 'planned' | 'open' | 'closed';
}
export interface Station {
  id: string;
  marketId: string;
  kind: 'vendor' | 'return' | 'wash';
  name: string;
  operator: string;
  active: boolean;
}
export interface Plan {
  id: string;
  marketId: string;
  kind: string;
  deposit: number;
  graceMinutes: number;
  washLimit: number;
  currency: 'CNY';
}
export type CupStatus = 'clean' | 'issued' | 'dirty' | 'washing' | 'quarantine' | 'retired';
export interface Cup {
  id: string;
  marketId: string;
  kind: string;
  status: CupStatus;
  stationId: string;
  revision: number;
  cycles: number;
  loanId?: string;
  transferId?: string;
  batchId?: string;
  /** 仍对该杯生效的抽检单编号；非空时暂停发放，直到对应单件凭证据恢复 */
  inspectionHolds?: string[];
}
export interface Loan {
  id: string;
  marketId: string;
  vendorId: string;
  planId: string;
  cupId: string;
  customerRef: string;
  amount: number;
  issuedAt: number;
  dueAt: number;
  status: 'open' | 'returned' | 'forfeited';
  revision: number;
  returnStation?: string;
  returnedAt?: number;
  refundId?: string;
}
export interface Payment {
  id: string;
  marketId: string;
  loanId: string;
  stationId: string;
  amount: number;
  at: number;
  kind: 'deposit' | 'refund' | 'forfeit';
  reference: string;
}
export interface Transfer {
  id: string;
  marketId: string;
  source: string;
  target: string;
  items: string[];
  status: 'pending' | 'received' | 'cancelled';
  createdAt: number;
  completedAt?: number;
  revision: number;
}
export interface WashBatch {
  id: string;
  marketId: string;
  stationId: string;
  items: string[];
  startedAt: number;
  finishedAt?: number;
  status: 'washing' | 'complete';
  outcomes: Array<{
    cupId: string;
    result: 'clean' | 'quarantine';
    reason?: string;
    /** 本条洗消记录实际覆盖的清洗条件（如温度、洗涤剂、时长） */
    checks?: string[];
  }>;
  revision: number;
}
export interface Incident {
  id: string;
  marketId: string;
  cupId: string;
  stationId: string;
  reason: string;
  state: 'open' | 'resolved';
  reportedAt: number;
  resolvedAt?: number;
  outcome?: 'repair' | 'retire';
  revision: number;
}
/** 抽检关注的清洗条件以规范化文本代码表示，覆盖判定按单件取并集 */
export interface InspectionEvidence {
  kind: 'suspect-wash' | 'wash' | 'recheck';
  refId: string;
  at: number;
  stationId?: string;
  conditions: string[];
  result?: string;
}
export interface InspectionReceipt {
  at: number;
  stationId: string;
  kind: 'transfer' | 'registered';
  transferId?: string;
  actor?: string;
  note?: string;
}
export interface InspectionRecheck {
  id: string;
  at: number;
  stationId: string;
  actor: string;
  result: 'pass' | 'fail';
  conditions: string[];
  note?: string;
}
export type InspectionEventType =
  | 'submitted' | 'receipt' | 'recheck' | 'released' | 'retired' | 'isolation';
export interface InspectionEvent {
  at: number;
  type: InspectionEventType;
  ref?: string;
  detail?: string;
  actor?: string;
}
export type InspectionItemState = 'held' | 'released' | 'retired';
export interface InspectionItem {
  cupId: string;
  state: InspectionItemState;
  /** 抽检结论关注的清洗条件快照 */
  conditions: string[];
  reason: string;
  createdAt: number;
  /** 被质疑的原洗消批（停用证据） */
  suspectBatchId: string;
  suspectFinishedAt?: number;
  /** 受影响杯实际接收登记（调拨签收或追回接收） */
  receipt?: InspectionReceipt;
  /** 就地复检记录 */
  rechecks: InspectionRecheck[];
  events: InspectionEvent[];
  /** 正常归还触发的隔离异常单 */
  isolationIncidentId?: string;
  releasedAt?: number;
  clearance?: { at: number; actor: string; evidence: InspectionEvidence[] };
  retiredAt?: number;
}
export interface Inspection {
  id: string;
  marketId: string;
  /** 被发现记录有误的洗消批，是本次抽检的证据来源与范围锚点 */
  batchId: string;
  stationId: string;
  conditions: string[];
  reason: string;
  actor: string;
  status: 'open' | 'closed';
  createdAt: number;
  closedAt?: number;
  revision: number;
  items: InspectionItem[];
}
export interface Closing {
  id: string;
  stationId: string;
  marketId: string;
  from: number;
  until: number;
  deposits: number;
  refunds: number;
  forfeits: number;
  counted: number;
  variance: number;
  payments: string[];
  signedAt: number;
}
export interface State {
  markets: Record<string,Market>;
  stations: Record<string,Station>;
  plans: Record<string,Plan>;
  cups: Record<string,Cup>;
  loans: Record<string,Loan>;
  payments: Record<string,Payment>;
  transfers: Record<string,Transfer>;
  washes: Record<string,WashBatch>;
  incidents: Record<string,Incident>;
  inspections: Record<string,Inspection>;
  closings: Record<string,Closing>;
  products: Record<string,Product>;
  lots: Record<string,Lot>;
  orders: Record<string,Order>;
  merchantBills: Record<string,MerchantBill>;
  marketRates: Record<string,number>;
  recalls: Record<string,Recall>;
  clock: number;
}
export function empty(): State {
  return {
    markets: {},
    stations: {},
    plans: {},
    cups: {},
    loans: {},
    payments: {},
    transfers: {},
    washes: {},
    incidents: {},
    inspections: {},
    closings: {},
    products: {},
    lots: {},
    orders: {},
    merchantBills: {},
    marketRates: {},
    recalls: {},
    clock: 0
  };
}
export interface Command {
  id: string;
  actor: Actor;
  at: number;
  action: string;
  data: Record<string, unknown>;
}
export interface Result<T = unknown> {
  subject: string;
  value: T;
}
export function result<T>(subject: string, value: T): Result<T> {
  return { subject, value };
}
export interface Receipt {
  id: string;
  sequence: number;
  subject: string;
  action: string;
  actor: string;
  at: number;
  value: unknown;
}
