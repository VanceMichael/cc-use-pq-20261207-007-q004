# 冬日市集联营台

多家柜台共同参加市集，商品按进货批次售卖，饮品随单发放循环杯。顾客在原店取货，可以在本站活动内的其他归还站退杯。经营方、退杯点和洗消站各自记录实物和收退凭证，主管在闭场时检查未完成的订单、杯具、召回、押金和经营款。

## 启动

使用 Node.js 22.16 以上的 22.x 版本。依赖随锁定文件准备。执行 `npm run build` 编译，`npm test` 检查正常办理和失败回滚，`npm run acceptance` 演练从开市收款、重启、异站退杯到清算闭场的业务过程。

运行前设置 `MARKET_ACCOUNTS` 指向仓库外的账号设置文件，`MARKET_DATABASE` 指向独立的 SQLite 文件，执行 `node dist/src/main.js`。服务默认监听 `127.0.0.1:8080`，可设置 `HOST` 和 `PORT`。由部署环境的 HTTPS 入口提供远程访问。

账号设置为 JSON 数组。每项含 `key` 和 `actor`。键使用 32 至 128 位随机字母、数字、连字符或下划线，通过授权请求头 `Bearer` 提交。身份对象包括 `id`、`role` 和 `scope`。角色 `manager` 的范围为 `all`；`vendor`、`return-desk`、`wash-desk` 分别绑定本站与登记的经办人。所有金额以分为单位，时间使用 Unix 纪元分钟。

## 办理

向 `POST /v1/commands` 发送 `id`、`action` 和 `data`。办理单号在数据库内唯一。重送原身份、操作和参数时返回第一次成功的回执。因状态冲突而失败的操作不占用单号。回执内的版本可用于下次修改。请求身份和业务时刻由服务取得。系统记录商户提供的收退凭证，不向外部资金渠道发请求。

| 办理 | 参数 |
| --- | --- |
| `create-market` | `marketId, name, starts, ends` |
| `add-station` | `stationId, marketId, name, kind, operator`，种类为 `vendor`、`return`、`wash` |
| `add-plan` | `planId, marketId, kind, deposit, graceMinutes, washLimit` |
| `market-rate` | `marketId, commissionBps`，开市后费率冻结 |
| `open-market`、`close-market` | `marketId` |
| `register-cups` | `stationId, kind, cupIds` |
| `start-transfer` | `transferId, source, target, cupIds` |
| `receive-transfer` | `transferId, revision, cupIds`，实收清单必须吻合 |
| `cancel-transfer` | `transferId, revision, reason` |
| `relocate-inventory` | `cupId, stationId, revision, reason, verifiedCycles` |
| `issue-cup` | `loanId, stationId, cupId, customerRef, paymentId, paymentRef` |
| `return-cup` | `loanId, revision, cupId, stationId, customerRef, refundId, refundRef` |
| `forfeit-loan` | `loanId, revision, paymentId, reference, reason` |
| `start-wash` | `batchId, stationId, cupIds` |
| `finish-wash` | `batchId, revision, outcomes`，每项含 `cupId`、`result`，隔离时附 `reason`；可附 `checks` 字符串数组记录本批实际覆盖的清洗条件 |
| `isolate-cup` | `incidentId, cupId, revision, reason` |
| `resolve-incident` | `incidentId, revision, outcome`，选择 `repair` 或 `retire` |
| `submit-inspection` | `inspectionId, batchId, conditions, cupIds, reason`，主管提交抽检结论；`batchId` 是被发现记录有误的洗消批，`conditions` 是抽检关注的清洗条件，`cupIds` 是明确受影响范围且必须属于该批 |
| `receive-inspection` | `inspectionId, stationId, cupIds`，登记追回受影响杯的实际接收；已装车在途杯仍走 `receive-transfer`，签收时自动回写抽检接收事实 |
| `register-recheck` | `inspectionId, results`，每项含 `cupId, result`（`pass`/`fail`）、`conditions`（本次复检覆盖的条件）；也接受 `cupIds + conditions + result` 简写 |
| `release-inspection` | `inspectionId, cupIds`，主管按单杯累计证据（被质疑批之后的独立洗消 `checks` 与通过的复检）核对全部关注条件，齐备才恢复该杯资格；任一缺项整单拒绝 |
| `close-inspection` | `inspectionId, revision`，所有单件均已恢复或报废后闭合 |
| `add-product` | `productId, stationId, name, cents, cupKind`，无配套杯时用 `null` |
| `set-product` | `productId, revision, cents, active` |
| `receive-lot` | `lotId, productId, quantity, expiresAt` |
| `withdraw-lot` | `lotId, revision, quantity, reason` |
| `pay-order` | `orderId, stationId, customerRef, saleRef, paidCents, lines, cups`。商品行含 `productId, revision, quantity`，杯具行含 `cupId, loanId, paymentId, paymentRef` |
| `collect-order` | `orderId, revision, customerRef` |
| `cancel-order` | `orderId, revision, refundRef, reason` |
| `recall-lot`、`acknowledge-contact`、`close-recall` | 分别需要 `recallId, lotId, revision, reason`，`recallId, revision, orderId, note` 及 `recallId, revision` |
| `sign-closing` | `closingId, stationId, from, until, counted, expectedPayments` |
| `issue-merchant-bill` | `billId, stationId, from, until, references, expectedPayable` |

已有库存优先分配最早到期的批次。售卖时冻结成交价格与来源批次，随单出杯和押金与商品一同成功或回滚。尚未取货的订单只有在所有批次有效、配套杯仍在借时才可交货。取消订单前先结清杯具押金。退回过期或召回来源的商品数量留在撤下账中。已取货的召回单需要登记联络，未取货的受影响订单须先取消。

归还时核对顾客凭证和杯号，退款归现场办理站。逾期由主管凭依据结清，押金没收计入责任完结但不重复记现金。杯具归还后需完成调拨、洗消和实物验收才回到可售库存。通过洗消却达到循环上限的杯具也进入隔离。

合格杯发出后发现洗消记录有误时，主管用 `submit-inspection` 引用原洗消批并列出明确范围与关注条件：范围内每只杯挂上抽检暂停，`issue-cup`/随单出杯都会被拒绝，库存的 `available` 不含暂停杯。同一个洗消批只影响列明的受影响杯，其他站点正在洗的杯照常办理。已装车的杯仍用 `receive-transfer` 按原清单如实签收，签收后暂停关联保留，不会进入可用库存；在借杯不改动原借用和押金退款凭证，正常 `return-cup` 退款后自动建隔离异常单并把杯置为 `quarantine`。每只杯的放行依据按单件累计：被质疑批之后的独立洗消记录若在 outcome 带 `checks` 且覆盖全部关注条件，或 `register-recheck` 登记了覆盖条件，查询会把该件判为 `evidence-ready`；只补无关检查的仍为 `recheck-here`（杯在洗消/归还站可就地复检）或 `recover`（在经营站、在途或在借，需追回、签收或等归还）。`release-inspection` 只对证据齐备的指定杯逐件解除暂停，证据不足整笔回滚，不按整个调拨或旧批状态代替单件判断；杯报废或借用没收时对应单件终结，全部终结后抽检单自动闭合，未闭合的抽检单会挡住闭场。

押金按实际收退站结账，商品款按经营方结算。签发前确认流水清单和区间。计算佣金时按结算区间内商品款净额取整，退款可以形成负数。查询时间窗口使用左闭右开。

## 查询

`GET /health` 检查服务连通性，业务接口需要有效身份。

- `/v1/stations/{id}/inventory`、`/products`、`/pickup` 查看本站实物、商品批次与取货。
- 同一站点下的 `/transfers?pending=true`、`/wash` 和 `/recalls` 查询调拨、洗消和召回。
- 同一站点下的 `/closing?from=0&until=120`、`/preview-bill?from=0&until=120` 和 `/bills` 查询收退对账与经营方账单。
- `/v1/orders/{id}/receipt?customer=编号` 和 `/v1/loans/{id}/status?customer=编号` 查看成交及押金。
- `/v1/markets/{id}/overview`、`/handover`、`/overdue`、`/cash`、`/check-sales`、`/reconcile` 查看主管工作台。
- 同一市集下的 `/sales?from=0&until=120` 和 `/flows?from=0&until=120&width=30` 可按期间统计。
- `/v1/cups/{id}/timeline?from=0&until=120`、`/v1/lots/{id}/timeline` 及 `/v1/journal?after=0&limit=50` 提供原实物路径、交易和办理记录。
- `/v1/inspections/{id}` 查看抽检单与逐件判定（覆盖/缺失条件、证据链、接收与复检记录、处置分类）；`/v1/inspections?marketId={id}`、`/v1/markets/{id}/inspections` 列市集抽检单，`/v1/cups/{id}/inspection` 回读单杯全部抽检停用与恢复依据，`/v1/stations/{id}/inspections` 列本站待复检任务。杯具 timeline 同时包含 `inspection-hold`、`inspection-receipt`、`inspection-recheck`、`inspection-release`、`inspection-isolate` 事件，原洗消、借用与退款凭证保持当时事实。

服务层将业务处理放在同一写事务中。商品目录、库存、销售、履约和收退签账各自对业务状态拥有独立的判断。
