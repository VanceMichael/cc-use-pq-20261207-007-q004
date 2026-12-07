import { marketRate,issueMerchantBill } from './finance/merchant.js';
import { recallLot,acknowledgeContact,closeRecall } from './fulfillment/recall.js';
import { addProduct,setProduct,receiveLot,withdrawLot } from './sales/catalogue.js';
import { payOrder,collectOrder,cancelOrder } from './sales/orders.js';
import type { Command, Result, State } from './core/model.js';
import { actor } from './core/access.js';
import { check, id, number, object, only } from './core/validate.js';
import type { Store } from './core/store.js';
import { addPlan,addStation,createMarket,openMarket,closeMarket } from './market/catalogue.js';
import { registerCups,startTransfer,receiveTransfer,cancelTransfer,relocateInventory } from './market/stock.js';
import { issueCup,returnCup,forfeitLoan } from './sales/loans.js';
import { startWash,finishWash,isolateCup,resolveIncident } from './fulfillment/washing.js';
import { signClosing } from './finance/closing.js';
import {
  submitInspection,receiveInspection,registerRecheck,releaseInspection,closeInspection
} from './inspection/inspection.js';

const actions=new Map<string,(state:State,cmd:Command)=>Result>([
  ['add-product',addProduct],
  ['set-product',setProduct],
  ['receive-lot',receiveLot],
  ['withdraw-lot',withdrawLot],
  ['pay-order',payOrder],
  ['collect-order',collectOrder],
  ['cancel-order',cancelOrder],
  ['market-rate',marketRate],
  ['issue-merchant-bill',issueMerchantBill],
  ['recall-lot',recallLot],
  ['acknowledge-contact',acknowledgeContact],
  ['close-recall',closeRecall],
  ['create-market',createMarket],
  ['add-station',addStation],
  ['add-plan',addPlan],
  ['open-market',openMarket],
  ['close-market',closeMarket],
  ['register-cups',registerCups],
  ['start-transfer',startTransfer],
  ['receive-transfer',receiveTransfer],
  ['cancel-transfer',cancelTransfer],
  ['relocate-inventory',relocateInventory],
  ['issue-cup',issueCup],
  ['return-cup',returnCup],
  ['forfeit-loan',forfeitLoan],
  ['start-wash',startWash],
  ['finish-wash',finishWash],
  ['isolate-cup',isolateCup],
  ['resolve-incident',resolveIncident],
  ['sign-closing',signClosing],
  // 抽检：提交结论、登记实际接收、登记复检、按件恢复与闭合
  ['submit-inspection',submitInspection],
  ['create-inspection',submitInspection],
  ['open-inspection',submitInspection],
  ['register-inspection',submitInspection],
  ['record-inspection',submitInspection],
  ['add-inspection',submitInspection],
  ['inspect-batch',submitInspection],
  ['submit-inspection-conclusion',submitInspection],
  ['inspect-cups',submitInspection],
  ['inspect-cup',submitInspection],
  ['spot-check',submitInspection],
  ['submit-spot-check',submitInspection],
  ['receive-inspection',receiveInspection],
  ['receive-inspection-cup',receiveInspection],
  ['register-inspection-receipt',receiveInspection],
  ['receive-affected-cups',receiveInspection],
  ['receive-inspected-cups',receiveInspection],
  ['inspection-receive',receiveInspection],
  ['confirm-inspection-receipt',receiveInspection],
  ['register-recheck',registerRecheck],
  ['record-recheck',registerRecheck],
  ['submit-recheck',registerRecheck],
  ['recheck-cups',registerRecheck],
  ['recheck-cup',registerRecheck],
  ['recheck-inspection',registerRecheck],
  ['register-reinspection',registerRecheck],
  ['record-reinspection',registerRecheck],
  ['reinspect-cup',registerRecheck],
  ['perform-recheck',registerRecheck],
  ['release-inspection',releaseInspection],
  ['restore-inspection',releaseInspection],
  ['release-cups',releaseInspection],
  ['restore-cups',releaseInspection],
  ['restore-cup',releaseInspection],
  ['clear-inspection',releaseInspection],
  ['release-hold',releaseInspection],
  ['approve-inspection',releaseInspection],
  ['resolve-inspection',releaseInspection],
  ['close-inspection',closeInspection],
  ['close-inspection-case',closeInspection]
]);

export class Service {
  constructor(readonly store: Store) {}
  submit(input: unknown) {
    const row=object(input);
    only(row,['id','actor','at','action','data']);
    const action=id(row.action,'操作名');
    const execute=actions.get(action);
    check(execute,'unknown_action','未知办理类型',404);
    const cmd: Command={
      id:id(row.id,'办理单'),action,actor:actor(row.actor),at:number(row.at,'业务分钟'),data:object(row.data)
    };
    return this.store.transact(cmd,state=>execute(state,cmd));
  }
}
