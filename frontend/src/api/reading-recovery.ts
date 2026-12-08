/**
 * 读数抄表失败恢复编排层。
 *
 * 把纯领域规则（@/domain/reading-recovery）接到本地数据层：
 * - 原待办（offline-queue 条目）是稳定锚点，携带首次受理编号 R17 与原始快照；
 * - 手工补传与自动同步走同一个 reconcile 入口，按待办 id 合并在途调用，
 *   并通过写串行链保证「核对台账 → 落盘」临界区不会插入两笔；
 * - 已落单的读数只采纳既有编号、回写回执，绝不重复登记；
 * - 尚未落盘的记录保留原点位 / 读数 / 采集时间，补传才首次登记；
 * - 登记回执写入 sync-blobs，待办清理后夜班仍可凭 R17 查账；
 * - 日报回查沿「日报 → 有效读数 → 现场凭据」返回完整链条。
 */
import {
  listRows,
  saveRows,
  getPendingQueue,
  saveQueueItem,
  updateQueueItem,
  removeQueueItem,
  putSyncBlob,
  listSyncBlobs,
} from '@/data/local-store'
import type {
  OfflineQueueItem,
  RegistrationReceipt,
  ReadingAttemptChannel,
  ReadingFieldSnapshot,
  ReadingTodoView,
  ReadingTraceChain,
} from '@/data/types'
import {
  READING_MODULE_KEY,
  TODO_KIND,
  R17_SCENARIO,
  R18_SCENARIO,
  buildR17QueueItem,
  buildR18QueueItem,
  buildR17LedgerRow,
  classifyTodos,
  toTodoView,
  classifyTodo,
  buildReadingRow,
  backfillLedgerLink,
  buildReceiptFromView,
  snapshotFromPayload,
  snapshotToPayload,
  evidenceFromSources,
  nextRNumber,
  traceReading as pureTraceReading,
  text,
  type LedgerRowLike,
} from '@/domain/reading-recovery'

export interface ReconcileOptions {
  channel?: ReadingAttemptChannel
  /** 兼容旧调用；默认不在此处删除待办——清理是独立、可中断的一步 */
  removeAfterSettle?: boolean
}

export interface ReadingReconcileResult {
  ok: boolean
  /** inserted=本次首次落盘；adopted=台账已存在，只核对采纳；noop=已核对过的自动重跑 */
  outcome: 'inserted' | 'adopted' | 'noop' | 'failed'
  todoId: string
  registrationNo: string
  ledgerRowId?: number
  syncClass: 'settled' | 'pending'
  willRegister: boolean
  message: string
  duplicateCount?: number
  view?: ReadingTodoView
}

// ── 并发控制：同一待办的在途调用合并 + 台账写串行化 ──
const inflight = new Map<string, Promise<ReadingReconcileResult>>()
let writeChain: Promise<unknown> = Promise.resolve()

function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const run = writeChain.then(task, task)
  writeChain = run.catch(() => undefined)
  return run
}

function nowMs(): number {
  return Date.now()
}

// ── 读取视图 ──

export async function getReadingTodoViews(): Promise<ReadingTodoView[]> {
  const [queue, readingRows, receiptBlobs] = await Promise.all([
    getPendingQueue(),
    listRows(READING_MODULE_KEY) as Promise<LedgerRowLike[]>,
    listSyncBlobs<RegistrationReceipt>('receipt:'),
  ])
  const receipts = Object.values(receiptBlobs)
  return classifyTodos(queue, readingRows).map((view) => {
    const receipt = receipts.find(
      (r) => r.registrationNo === view.registrationNo
        || r.acceptedNo === view.meta.registrationNo
        || r.todoId === view.id
        || r.aliases?.includes(view.registrationNo),
    )
    return { ...view, receipt }
  })
}

export async function listRegistrationReceipts(): Promise<RegistrationReceipt[]> {
  const [blobs, views] = await Promise.all([
    listSyncBlobs<RegistrationReceipt>('receipt:'),
    getReadingTodoViews(),
  ])
  const byNo = new Map<string, RegistrationReceipt>()
  for (const receipt of Object.values(blobs)) {
    if (receipt?.registrationNo) byNo.set(receipt.registrationNo, receipt)
    for (const alias of receipt.aliases ?? []) {
      if (!byNo.has(alias)) byNo.set(alias, receipt)
    }
  }
  // 队列里仍存在、但回执 blob 缺失的条目（例如外部直接播种的场景），现场推导回执
  for (const view of views) {
    if (!byNo.has(view.registrationNo) && !byNo.has(view.meta.registrationNo)) {
      const derived = buildReceiptFromView(
        view,
        view.syncClass === 'settled' ? 'settled' : 'accepted',
        null,
        view.syncClass === 'settled'
          ? `台账已存在编号 ${view.registrationNo}，按原待办对账确认`
          : `首次受理编号 ${view.registrationNo}，仍等待投递`,
      )
      byNo.set(view.registrationNo, derived)
    }
  }
  return Array.from(byNo.values())
    .filter((r, i, arr) => arr.findIndex((x) => x.todoId === r.todoId || x.registrationNo === r.registrationNo) === i)
    .sort((a, b) => b.firstAcceptedAt - a.firstAcceptedAt)
}

// ── 现场弱网登记：创建原待办 + 首次受理编号（不直接写台账） ──

export interface AcceptReadingInput {
  collectedAt: string
  meterCode: string
  value: string
  unit?: string
  registrationNo?: string
  operator?: string
  version?: string
  note?: string
  location?: string
  photoRef?: string
  credentialNo?: string
  source?: string
  collectedBy?: string
  capturedAt?: string
  latitude?: number
  longitude?: number
  accuracy?: number
}

export async function acceptReading(input: AcceptReadingInput): Promise<{ todoId: string; registrationNo: string; queueItem: OfflineQueueItem }> {
  const rows = await listRows(READING_MODULE_KEY) as LedgerRowLike[]
  const todoId = `reading-todo-${nowMs()}-${Math.random().toString(36).slice(2, 8)}`
  const registrationNo = input.registrationNo?.trim() || nextRNumber(rows)
  const snapshot: ReadingFieldSnapshot = {
    collectedAt: input.collectedAt.trim(),
    meterCode: input.meterCode.trim(),
    value: input.value.trim(),
    unit: (input.unit || '').trim() || 'kPa',
    registrationNo,
    operator: input.operator?.trim() || '值班员',
    version: input.version?.trim() || 'v1.0',
    note: input.note?.trim() || '',
  }
  const evidence = {
    photoRef: input.photoRef?.trim() || '',
    location: input.location?.trim() || '',
    credentialNo: input.credentialNo?.trim() || '',
    source: input.source?.trim() || '现场弱网登记',
    collectedBy: input.collectedBy?.trim() || snapshot.operator,
    capturedAt: input.capturedAt?.trim() || snapshot.collectedAt,
    ...(typeof input.latitude === 'number' ? { latitude: input.latitude } : {}),
    ...(typeof input.longitude === 'number' ? { longitude: input.longitude } : {}),
    ...(typeof input.accuracy === 'number' ? { accuracy: input.accuracy } : {}),
  }
  const at = nowMs()
  const queueItem: OfflineQueueItem = {
    id: todoId,
    action: 'create',
    moduleKey: READING_MODULE_KEY,
    payload: snapshotToPayload(snapshot),
    createdAt: at,
    retryCount: 0,
    recovery: {
      kind: TODO_KIND,
      todoId,
      registrationNo,
      firstAcceptedAt: at,
      snapshot,
      evidence: evidence && Object.values(evidence).some(Boolean) ? evidence : undefined,
      attempts: [
        { at, channel: 'first-accept', outcome: 'accepted', message: `首次受理，登记回执编号 ${registrationNo}；原始仪表与采集时间已固定`, registrationNo },
      ],
      settlement: null,
      updatedAt: at,
    },
  }
  await saveQueueItem(queueItem)
  await putSyncBlob(`receipt:${registrationNo}`, {
    key: `receipt:${registrationNo}`,
    registrationNo,
    acceptedNo: registrationNo,
    todoId,
    moduleKey: READING_MODULE_KEY,
    state: 'accepted',
    firstAcceptedAt: at,
    snapshot,
    evidence: queueItem.recovery!.evidence,
    attempts: queueItem.recovery!.attempts,
    message: `已首次受理 R 编号 ${registrationNo}，等待投递到读数台账`,
  } satisfies RegistrationReceipt)
  return { todoId, registrationNo, queueItem }
}

// ── 核心：单笔对账补传（手工 / 自动共用） ──

export function reconcileReadingTodo(todoId: string, options: ReconcileOptions = {}): Promise<ReadingReconcileResult> {
  const existing = inflight.get(todoId)
  if (existing) return existing
  const promise = reconcileReadingById(todoId, options).finally(() => inflight.delete(todoId))
  inflight.set(todoId, promise)
  return promise
}

/** 直接对账一个队列条目（triggerSync 遍历队列时使用，按 item.id 合并） */
export function reconcileReadingItem(item: OfflineQueueItem, options: ReconcileOptions = {}): Promise<ReadingReconcileResult> {
  return reconcileReadingTodo(item.id, { ...options, /* itemHint */ } as ReconcileOptions).catch((err) => ({
    ok: false,
    outcome: 'failed' as const,
    todoId: item.id,
    registrationNo: item.recovery?.registrationNo ?? String(item.payload['登记编号'] ?? ''),
    syncClass: 'pending' as const,
    willRegister: true,
    message: err instanceof Error ? err.message : '补传对账失败',
  }))
}

async function reconcileReadingById(todoId: string, options: ReconcileOptions): Promise<ReadingReconcileResult> {
  const channel: ReadingAttemptChannel = options.channel ?? 'manual'
  return withWriteLock(async () => {
    const queue = await getPendingQueue()
    let item = queue.find((q) => q.id === todoId)
    if (!item) {
      // 待办可能已被清理：从回执档案仍可给出结论
      const blobs = await listSyncBlobs<RegistrationReceipt>('receipt:')
      const receipt = Object.values(blobs).find((r) => r.todoId === todoId)
      if (receipt) {
        return {
          ok: true,
          outcome: 'noop',
          todoId,
          registrationNo: receipt.registrationNo,
          ledgerRowId: receipt.ledgerRowId,
          syncClass: 'settled',
          willRegister: false,
          message: `原待办已清理；回执 ${receipt.registrationNo} 对应读数已在台账，不会重复登记`,
        }
      }
      return {
        ok: false,
        outcome: 'failed',
        todoId,
        registrationNo: '',
        syncClass: 'pending',
        willRegister: true,
        message: '原待办不存在或已被移除，无法办理该读数',
      }
    }

    const rows = await listRows(READING_MODULE_KEY) as LedgerRowLike[]
    const view = toTodoView(item, rows)

    // 自动重跑且「本恢复流程」此前已核对落单（meta.settlement 已盖章）：幂等空转，
    // 不刷时间线、不写存储。注意不能只看台账命中——那正是「首次落盘确认迟到」
    // 的孤儿待办，首次自动核对仍需把回执升级为已交账并留下轨迹。
    const alreadyReconciled = !!item.recovery?.settlement
    if (channel === 'auto' && alreadyReconciled && view.plan === 'adopt') {
      const prior = item.recovery!.settlement!
      return {
        ok: true,
        outcome: 'noop',
        todoId,
        registrationNo: view.registrationNo,
        ledgerRowId: prior.ledgerRowId,
        syncClass: 'settled',
        willRegister: false,
        duplicateCount: prior.duplicateCount,
        message: `自动核对：${view.registrationNo} 已落单，跳过重复登记`,
        view,
      }
    }

    const at = nowMs()

    if (view.plan === 'adopt' && view.match) {
      // ── 已落单（含「首次落盘确认迟到 / 清理待办中断」）：只采纳既有编号 ──
      const matchRowId = view.match.rowId
      const matchedRow = rows.find((r) => Number(r.id) === matchRowId)
        ?? rows.find((r) => text(r['登记编号']) === view.match!.registrationNo)
      let nextRows = rows
      let ledgerRowId = matchRowId
      if (matchedRow) {
        const linked = backfillLedgerLink(matchedRow, view, at)
        if (JSON.stringify(linked) !== JSON.stringify(matchedRow)) {
          nextRows = rows.map((r) => (Number(r.id) === Number(matchedRow.id) ? linked : r))
          await saveRows(READING_MODULE_KEY, nextRows as unknown as import('@/data/types').EntryRow[])
        }
        ledgerRowId = Number(linked.id)
      }

      const attempt = {
        at,
        channel,
        outcome: 'adopted' as const,
        registrationNo: view.registrationNo,
        ledgerRowId,
        message: channel === 'manual'
          ? `人工补传核对：台账已有 ${view.registrationNo}（${view.headline.replace('已落单 · ', '')}），沿用原编号，未重复登记`
          : `自动补传核对：台账已有 ${view.registrationNo}，沿用原待办编号，未重复登记`,
      }
      const meta = {
        ...view.meta,
        registrationNo: view.meta.registrationNo || view.registrationNo,
        attempts: [...view.meta.attempts, attempt],
        settlement: {
          status: 'settled' as const,
          registrationNo: view.registrationNo,
          ledgerRowId,
          matchedBy: view.match.matchedBy,
          settledAt: view.settlement?.settledAt ?? at,
          duplicateCount: view.match.duplicateCount,
        },
        updatedAt: at,
      }
      await updateQueueItem(todoId, { recovery: meta, lastError: undefined })

      const updatedView = toTodoView({ ...item, recovery: meta }, nextRows)
      const receipt = buildReceiptFromView(updatedView, 'settled', attempt, attempt.message)
      await putSyncBlob(receipt.key, receipt)
      if (meta.registrationNo && meta.registrationNo !== receipt.registrationNo) {
        await putSyncBlob(`receipt:${meta.registrationNo}`, { ...receipt, key: `receipt:${meta.registrationNo}`, registrationNo: meta.registrationNo, aliases: Array.from(new Set([...(receipt.aliases ?? []), receipt.registrationNo])) })
      }

      if (options.removeAfterSettle) await removeQueueItem(todoId)

      return {
        ok: true,
        outcome: 'adopted',
        todoId,
        registrationNo: view.registrationNo,
        ledgerRowId,
        syncClass: 'settled',
        willRegister: false,
        duplicateCount: view.match.duplicateCount,
        message: attempt.message,
        view: updatedView,
      }
    }

    // ── 尚未真正落盘：执行唯一一次登记 ──
    const nextId = Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1
    const row = buildReadingRow(view, nextId, at)
    const nextRows = [...rows, row]
    await saveRows(READING_MODULE_KEY, nextRows as unknown as import('@/data/types').EntryRow[])

    const attempt = {
      at,
      channel,
      outcome: 'inserted' as const,
      registrationNo: view.registrationNo,
      ledgerRowId: nextId,
      message: `${channel === 'manual' ? '人工补传' : '自动同步'}首次落盘：登记有效编号 ${view.registrationNo}（台账行 #${nextId}），原仪表与采集时间保持不变`,
    }
    const settlement = {
      status: 'settled' as const,
      registrationNo: view.registrationNo,
      ledgerRowId: nextId,
      matchedBy: 'todo-id' as const,
      settledAt: at,
      duplicateCount: 1,
    }
    const meta = {
      ...view.meta,
      attempts: [...view.meta.attempts, attempt],
      settlement,
      updatedAt: at,
    }
    await updateQueueItem(todoId, { recovery: meta, retryCount: 0, lastError: undefined })

    const updatedView = toTodoView({ ...item, recovery: meta }, nextRows)
    const receipt = buildReceiptFromView(updatedView, 'settled', attempt, attempt.message)
    await putSyncBlob(receipt.key, receipt)

    if (options.removeAfterSettle) await removeQueueItem(todoId)

    return {
      ok: true,
      outcome: 'inserted',
      todoId,
      registrationNo: view.registrationNo,
      ledgerRowId: nextId,
      syncClass: 'settled',
      willRegister: false,
      duplicateCount: 1,
      message: attempt.message,
      view: updatedView,
    }
  })
}

/** 人工补传单笔（UI 按钮） */
export function manualRetryReadingTodo(todoId: string): Promise<ReadingReconcileResult> {
  return reconcileReadingTodo(todoId, { channel: 'manual' })
}

/** 人工「全部补传」：逐笔串行对账，共享同一把写锁与在途合并 */
export async function retryAllReadingTodos(): Promise<ReadingReconcileResult[]> {
  const views = await getReadingTodoViews()
  const results: ReadingReconcileResult[] = []
  for (const view of views) {
    results.push(await manualRetryReadingTodo(view.id))
  }
  return results
}

/** 自动同步入口：处理队列中全部读数待办 */
export async function syncAllReadingTodos(channel: ReadingAttemptChannel = 'auto'): Promise<ReadingReconcileResult[]> {
  const queue = await getPendingQueue()
  const readingItems = queue.filter((q) => q.moduleKey === READING_MODULE_KEY)
  const results: ReadingReconcileResult[] = []
  for (const item of readingItems) {
    results.push(await reconcileReadingItem(item, { channel }))
  }
  return results
}

// ── 待办清理 / 编辑 ──

export async function removeReadingTodo(todoId: string): Promise<void> {
  await removeQueueItem(todoId)
}

/** 清理所有「已落单」待办；返回清理条数。回执档案保留，查账不受影响 */
export async function clearSettledReadingTodos(): Promise<number> {
  const views = await getReadingTodoViews()
  const settled = views.filter((v) => v.syncClass === 'settled')
  for (const view of settled) {
    await removeQueueItem(view.id)
  }
  return settled.length
}

/**
 * 编辑尚未落盘的原记录：只改快照内容，todoId / 首次受理编号 / 首次受理时间不变。
 * 已落单的记录不允许通过待办改写（要改走台账动作），避免对账错位。
 */
export async function updateReadingTodoSnapshot(
  todoId: string,
  patch: Partial<Pick<ReadingFieldSnapshot, 'collectedAt' | 'meterCode' | 'value' | 'unit' | 'operator' | 'note'>>,
): Promise<ReadingTodoView> {
  const queue = await getPendingQueue()
  const item = queue.find((q) => q.id === todoId)
  if (!item) throw new Error('原待办不存在，无法修改')
  const rows = await listRows(READING_MODULE_KEY) as LedgerRowLike[]
  const current = toTodoView(item, rows)
  if (current.syncClass === 'settled') {
    throw new Error(`该读数已落单（编号 ${current.registrationNo}），原待办不可改写；如需更正请在读数台账中办理`)
  }
  const snapshot: ReadingFieldSnapshot = { ...current.snapshot, ...patch }
  const payload = { ...item.payload, ...snapshotToPayload(snapshot) }
  const meta = {
    ...current.meta,
    snapshot,
    evidence: current.evidence ?? evidenceFromSources(undefined, payload),
    attempts: [
      ...current.meta.attempts,
      { at: nowMs(), channel: 'manual' as const, outcome: 'accepted' as const, message: '接班人在原待办上更正了原始点位 / 读数，首次受理编号保持不变', registrationNo: current.registrationNo },
    ],
    updatedAt: nowMs(),
  }
  await updateQueueItem(todoId, { payload, recovery: meta })
  const refreshed = await getReadingTodoViews()
  const view = refreshed.find((v) => v.id === todoId)
  if (!view) throw new Error('修改后原待办丢失')
  return view
}

// ── 日报回查链 ──

export async function traceReading(query: string): Promise<ReadingTraceChain> {
  const [readingRows, reportRows, receipts, queue] = await Promise.all([
    listRows(READING_MODULE_KEY) as Promise<LedgerRowLike[]>,
    listRows('report') as Promise<LedgerRowLike[]>,
    listSyncBlobs<RegistrationReceipt>('receipt:').then((m) => Object.values(m)),
    getPendingQueue(),
  ])
  return pureTraceReading(query, readingRows, reportRows, receipts, queue)
}

// ── R17 / 40kPa 电梯口弱网演练场景 ──

  const SCENARIO_TODO_IDS = [R17_SCENARIO.todoId, R18_SCENARIO.todoId]

/**
 * 载入完整叙事场景：
 * - R17（40 kPa）：台账已落一行（带现场凭据），原待办仍在队列、确认迟到 → 已落单类；
 * - R18（36 kPa）：只有原待办、台账无行 → 待投递类。
 * 重复调用会先清掉旧演练数据再重建，保证可反复演练。
 */
export async function loadR17DrillScenario(): Promise<{ r17No: string; r18No: string; r17LedgerId: number; reportNo: string }> {
  const readingRows = await listRows(READING_MODULE_KEY) as LedgerRowLike[]
  const reportRows = await listRows('report') as LedgerRowLike[]

  // 清理旧演练痕迹：固定待办与台账演练行（回执随后按固定编号覆盖重建）
  for (const id of SCENARIO_TODO_IDS) {
    await removeQueueItem(id)
  }
  const keptReadings = readingRows.filter(
    (r) => r.drillFixture !== 'r17-scenario'
      && r.syncTodoId !== R17_SCENARIO.todoId
      && r.syncTodoId !== R18_SCENARIO.todoId,
  )
  const r17LedgerId = Math.max(0, ...keptReadings.map((r) => Number(r.id) || 0)) + 1
  const r17Row = buildR17LedgerRow(r17LedgerId)
  await saveRows(READING_MODULE_KEY, [...keptReadings, r17Row] as unknown as import('@/data/types').EntryRow[])

  // 领班日报：把当日 R17 / R18 有效数值写进日报附注，形成 日报 → 读数 → 凭据 回查链
  const keptReports = reportRows.filter((r) => r.drillFixture !== 'r17-scenario' && r['登记编号'] !== 'REPO-20261208-ELEV')
  const reportId = Math.max(0, ...keptReports.map((r) => Number(r.id) || 0)) + 1
  const reportRow: LedgerRowLike = {
    id: reportId,
    status: '已确认',
    pending: false,
    abnormal: false,
    日报日期: '2026-12-08',
    巡检区域: '电梯口片区',
    异常项数: '0',
    处理状态: '正常',
    登记编号: 'REPO-20261208-ELEV',
    负责人: '领班',
    生效版本: 'v1.0',
    附注: `电梯口弱网区班次日报：R17 压力读数 40 kPa（现场凭据 ${R17_SCENARIO.credentialNo} / 照片 ${R17_SCENARIO.photoRef}）、R18 36 kPa（凭据 ${R18_SCENARIO.credentialNo}），编号与读数台账一致`,
    drillFixture: 'r17-scenario',
  }
  await saveRows('report', [...keptReports, reportRow] as unknown as import('@/data/types').EntryRow[])

  const r17Item = buildR17QueueItem()
  const r18Item = buildR18QueueItem()
  await saveQueueItem(r17Item)
  await saveQueueItem(r18Item)

  await putSyncBlob(`receipt:${R17_SCENARIO.regNo}`, {
    key: `receipt:${R17_SCENARIO.regNo}`,
    registrationNo: R17_SCENARIO.regNo,
    acceptedNo: R17_SCENARIO.regNo,
    todoId: R17_SCENARIO.todoId,
    moduleKey: READING_MODULE_KEY,
    state: 'accepted',
    firstAcceptedAt: R17_SCENARIO.firstAcceptedAt,
    snapshot: r17Item.recovery!.snapshot,
    evidence: r17Item.recovery!.evidence,
    attempts: r17Item.recovery!.attempts,
    message: 'R17 首次受理回执已生成；台账落盘确认迟到，待办尚未清理',
  } satisfies RegistrationReceipt)
  await putSyncBlob(`receipt:${R18_SCENARIO.regNo}`, {
    key: `receipt:${R18_SCENARIO.regNo}`,
    registrationNo: R18_SCENARIO.regNo,
    acceptedNo: R18_SCENARIO.regNo,
    todoId: R18_SCENARIO.todoId,
    moduleKey: READING_MODULE_KEY,
    state: 'accepted',
    firstAcceptedAt: R18_SCENARIO.firstAcceptedAt,
    snapshot: r18Item.recovery!.snapshot,
    evidence: r18Item.recovery!.evidence,
    attempts: r18Item.recovery!.attempts,
    message: `R18 首次受理回执已生成；尚未落入台账，仍等待投递`,
  } satisfies RegistrationReceipt)

  return { r17No: R17_SCENARIO.regNo, r18No: R18_SCENARIO.regNo, r17LedgerId, reportNo: 'REPO-20261208-ELEV' }
}

/** 校验不变量：每个 R 编号在台账中只占一行（供 UI 角标 / 自检使用） */
export async function getRegistrationInvariant(): Promise<Array<{ registrationNo: string; count: number }>> {
  const rows = await listRows(READING_MODULE_KEY) as LedgerRowLike[]
  const counts = new Map<string, number>()
  for (const row of rows) {
    const no = String(row['登记编号'] ?? '').trim()
    if (!no) continue
    counts.set(no, (counts.get(no) ?? 0) + 1)
  }
  return Array.from(counts.entries()).map(([registrationNo, count]) => ({ registrationNo, count }))
}

// ── 浏览器控制台 / 外部 E2E 可调用的稳定钩子（不影响应用内流程） ──
if (typeof globalThis !== 'undefined') {
  const hook = {
    getReadingTodoViews,
    listRegistrationReceipts,
    acceptReading,
    reconcileReadingTodo,
    manualRetryReadingTodo,
    retryAllReadingTodos,
    syncAllReadingTodos,
    removeReadingTodo,
    clearSettledReadingTodos,
    updateReadingTodoSnapshot,
    traceReading,
    loadR17DrillScenario,
    getRegistrationInvariant,
  }
  ;(globalThis as unknown as { __readingRecovery?: typeof hook }).__readingRecovery = hook
}

export { classifyTodo, snapshotFromPayload }
