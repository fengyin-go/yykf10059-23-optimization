/**
 * 读数抄表失败恢复 · 纯领域核心
 *
 * 这段逻辑不依赖 Vue / IndexedDB，只对「队列待办 + 读数台账行」做判定，
 * 便于在 Node 下直接做场景验证，也供 UI 与同步编排层共用同一套规则。
 *
 * 核心不变量：
 * 1. 一个原待办（todoId = 队列条目 id）在台账中至多对应一个有效登记号；
 * 2. 补传 / 自动同步 / 人工补传无论并发或迟到确认，都先按
 *    「原待办链接 → 登记编号 → 读数指纹」核对台账，已落单只认原编号，绝不重复登记；
 * 3. 是否成功以台账中是否真的存在对应行为准，不以网络恢复为准；
 * 4. 原始仪表点位与采集时间作为快照永久保留，重试不覆盖。
 */
import type {
  EntryRow,
  OfflineQueueItem,
  ReadingAttemptRecord,
  ReadingFieldEvidence,
  ReadingFieldSnapshot,
  ReadingSettlement,
  ReadingSyncClass,
  ReadingTodoView,
  RegistrationReceipt,
  ReadingTraceChain,
} from '@/data/types'

/** 台账行的结构化最小形状（EntryRow 兼容） */
export type LedgerRowLike = {
  id: number
  status?: string
  [field: string]: unknown
}

export const READING_MODULE_KEY = 'reading'
export const TODO_KIND = 'reading-recovery'

export const MATCH_LABELS: Record<ReadingSettlement['matchedBy'], string> = {
  'todo-id': '原待办链接',
  'registration-no': '登记编号',
  fingerprint: '读数指纹（仪表+采集时间+读数+单位）',
}

// ── 文本 / 数值规范化 ──

export function text(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

/** 多候选字段名取第一个非空值，兼容中文业务字段与少量英文别名 */
export function pickField(source: Record<string, unknown> | null | undefined, names: string[]): string {
  if (!source) return ''
  for (const name of names) {
    const v = source[name]
    if (v !== null && v !== undefined && String(v).trim() !== '') return String(v).trim()
  }
  return ''
}

/** 读数数值规范化：40 与 40.0 视为同一笔；无法解析时按去空白原文 */
export function canonicalValue(value: unknown): string {
  const raw = text(value)
  if (raw === '') return ''
  const n = Number(raw.replace(/,/g, ''))
  if (Number.isFinite(n)) return String(n)
  return raw
}

export function normalizeCode(value: unknown): string {
  return text(value).replace(/\s+/g, ' ').trim()
}

/** 读数指纹：同一现场读数的稳定身份（不含登记编号，编号可能由受理方分配） */
export function readingFingerprint(input: {
  meterCode?: unknown
  collectedAt?: unknown
  value?: unknown
  unit?: unknown
}): string {
  return [
    normalizeCode(input.meterCode),
    text(input.collectedAt),
    canonicalValue(input.value),
    normalizeCode(input.unit).toLowerCase(),
  ].join('|')
}

export function fingerprintOfRow(row: LedgerRowLike): string {
  return readingFingerprint({
    meterCode: row['仪表编号'] ?? row['meterCode'] ?? row['点位编号'],
    collectedAt: row['抄表时间'] ?? row['采集时间'] ?? row['collectedAt'],
    value: row['当前读数'] ?? row['读数'] ?? row['value'],
    unit: row['计量单位'] ?? row['单位'] ?? row['unit'],
  })
}

// ── 快照提取 ──

const SNAPSHOT_FIELD_MAP: Array<{ key: keyof ReadingFieldSnapshot; names: string[] }> = [
  { key: 'collectedAt', names: ['抄表时间', '采集时间', '采集时刻', 'collectedAt', 'collected_time'] },
  { key: 'meterCode', names: ['仪表编号', '仪表码', '点位编号', '测点编号', 'meterCode', 'meter'] },
  { key: 'value', names: ['当前读数', '读数', '测量值', 'value', 'reading'] },
  { key: 'unit', names: ['计量单位', '单位', 'unit'] },
  { key: 'registrationNo', names: ['登记编号', '受理编号', '回执编号', 'registrationNo', 'regNo'] },
  { key: 'operator', names: ['负责人', '采集人', '值班员', 'operator'] },
  { key: 'version', names: ['生效版本', '版本', 'version'] },
  { key: 'note', names: ['附注', '备注', 'note'] },
]

export function snapshotFromPayload(
  payload: Record<string, unknown> | null | undefined,
  fallback?: Partial<ReadingFieldSnapshot>,
): ReadingFieldSnapshot {
  const result: Record<string, string> = {}
  for (const { key, names } of SNAPSHOT_FIELD_MAP) {
    const fromPayload = pickField(payload, names)
    const fromFallback = fallback?.[key] ? String(fallback[key]).trim() : ''
    result[key] = fromPayload || fromFallback || ''
  }
  return result as unknown as ReadingFieldSnapshot
}

export function evidenceFromSources(
  recoveryEvidence?: ReadingFieldEvidence,
  payload?: Record<string, unknown> | null,
): ReadingFieldEvidence | undefined {
  const nested = (payload?.evidence && typeof payload.evidence === 'object'
    ? (payload.evidence as Record<string, unknown>)
    : undefined)
  const merged: ReadingFieldEvidence = {
    photoRef: recoveryEvidence?.photoRef || pickField(payload, ['编号照片', '现场照片', '照片编号', '照片索引', 'photoRef', 'photoId']) || pickField(nested, ['photoRef', 'photoId']),
    photoName: recoveryEvidence?.photoName || pickField(payload, ['照片名称', 'photoName']) || pickField(nested, ['photoName']),
    location: recoveryEvidence?.location || pickField(payload, ['现场位置', '点位名称', '现场点位', '位置', 'location']) || pickField(nested, ['location']),
    collectedBy: recoveryEvidence?.collectedBy || pickField(payload, ['现场采集人', '采集人', '负责人']) || pickField(nested, ['collectedBy']),
    credentialNo: recoveryEvidence?.credentialNo || pickField(payload, ['现场凭据编号', '凭据编号', '凭据号', 'credentialNo']) || pickField(nested, ['credentialNo']),
    source: recoveryEvidence?.source || pickField(payload, ['现场来源', '网络场景', 'source']) || pickField(nested, ['source']),
    capturedAt: recoveryEvidence?.capturedAt || pickField(payload, ['凭据时间', '拍摄时间', 'capturedAt']) || pickField(nested, ['capturedAt']),
  }
  const lat = recoveryEvidence?.latitude ?? (nested?.latitude as number | undefined)
  const lon = recoveryEvidence?.longitude ?? (nested?.longitude as number | undefined)
  const accuracy = recoveryEvidence?.accuracy ?? (nested?.accuracy as number | undefined)
  if (typeof lat === 'number' && Number.isFinite(lat)) merged.latitude = lat
  if (typeof lon === 'number' && Number.isFinite(lon)) merged.longitude = lon
  if (typeof accuracy === 'number' && Number.isFinite(accuracy)) merged.accuracy = accuracy
  const hasAny = Object.values(merged).some((v) => v !== undefined && v !== '' && !(typeof v === 'number' && Number.isNaN(v)))
  return hasAny ? merged : undefined
}

/** 把快照写回队列 payload 的中文业务字段（保留原有其它字段） */
export function snapshotToPayload(snapshot: ReadingFieldSnapshot): Record<string, string> {
  return {
    抄表时间: snapshot.collectedAt,
    仪表编号: snapshot.meterCode,
    当前读数: snapshot.value,
    计量单位: snapshot.unit,
    登记编号: snapshot.registrationNo,
    负责人: snapshot.operator ?? '',
    生效版本: snapshot.version ?? 'v1.0',
    附注: snapshot.note ?? '',
  }
}

// ── 编号分配 ──

const R_NO_RE = /^[Rr]\s*0*(\d+)$/

/** 从台账现有 R 系列编号推导下一个编号，例如已有 R17 → R18 */
export function nextRNumber(rows: LedgerRowLike[]): string {
  let max = 0
  for (const row of rows) {
    const no = text(row['登记编号'])
    const m = no.match(R_NO_RE)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `R${max + 1}`
}

export function isRNumber(no: string): boolean {
  return R_NO_RE.test(text(no))
}

/**
 * 解析这笔待办的首次受理编号：
 * 待办恢复元数据 → payload 登记编号 → 台账命中行已有编号 → 按台账序列分配。
 */
export function resolveRegistrationNo(
  item: OfflineQueueItem,
  snapshot: ReadingFieldSnapshot,
  match: LedgerMatch | null,
  rows: LedgerRowLike[],
): string {
  const metaNo = text(item.recovery?.registrationNo)
  if (metaNo) return metaNo
  if (snapshot.registrationNo) return snapshot.registrationNo
  if (match) return text(match.row['登记编号']) || `R${match.row.id}`
  return nextRNumber(rows)
}

// ── 台账匹配 / 去重 ──

export interface LedgerMatch {
  row: LedgerRowLike
  matchedBy: ReadingSettlement['matchedBy']
  /** 台账中与本笔相关的全部行（可能含历史重复） */
  duplicates: LedgerRowLike[]
}

function rowTodoId(row: LedgerRowLike): string {
  return text(row['syncTodoId'] ?? row['todoId'] ?? row['原待办'])
}

/**
 * 按三层身份核对台账：
 * 1) 台账行盖章的原待办 id（最强，防并发/重放）；
 * 2) 有效登记编号（R17 回执对账）；
 * 3) 读数指纹（迟到确认 / 队列条目被重建时的兜底）。
 */
export function findLedgerMatch(
  item: OfflineQueueItem,
  snapshot: ReadingFieldSnapshot,
  rows: LedgerRowLike[],
): LedgerMatch | null {
  const todoId = text(item.recovery?.todoId ?? item.id)
  const regNo = text(item.recovery?.registrationNo || snapshot.registrationNo)
  const fp = readingFingerprint(snapshot)

  const byTodo = rows.filter((r) => rowTodoId(r) === todoId && todoId !== '')
  if (byTodo.length > 0) {
    return { row: byTodo[0], matchedBy: 'todo-id', duplicates: unionMatches(rows, todoId, regNo, fp) }
  }

  if (regNo) {
    const byNo = rows.filter((r) => text(r['登记编号']) === regNo)
    if (byNo.length > 0) {
      return { row: byNo[0], matchedBy: 'registration-no', duplicates: unionMatches(rows, todoId, regNo, fp) }
    }
  }

  const byFp = rows.filter((r) => fingerprintOfRow(r) === fp && fp.split('|').every((part) => part !== ''))
  if (byFp.length > 0) {
    return { row: byFp[0], matchedBy: 'fingerprint', duplicates: byFp }
  }

  return null
}

function unionMatches(rows: LedgerRowLike[], todoId: string, regNo: string, fp: string): LedgerRowLike[] {
  const seen = new Set<number>()
  const out: LedgerRowLike[] = []
  for (const r of rows) {
    const hitTodo = todoId !== '' && rowTodoId(r) === todoId
    const hitNo = regNo !== '' && text(r['登记编号']) === regNo
    const hitFp = fingerprintOfRow(r) === fp && fp.split('|').every((p) => p !== '')
    if ((hitTodo || hitNo || hitFp) && !seen.has(Number(r.id))) {
      seen.add(Number(r.id))
      out.push(r)
    }
  }
  return out
}

/** 统计某有效登记号在台账中占了几行（不变量：一笔只占一个有效登记号） */
export function countRegistration(rows: LedgerRowLike[], registrationNo: string): number {
  const no = text(registrationNo)
  if (!no) return 0
  return rows.filter((r) => text(r['登记编号']) === no).length
}

// ── 分类与重试预案 ──

export interface Classification {
  syncClass: ReadingSyncClass
  plan: 'insert' | 'adopt'
  willRegister: boolean
  match: LedgerMatch | null
  registrationNo: string
  settlement: ReadingSettlement | null
  headline: string
  preview: string
}

/**
 * 把一条队列待办与当前台账对账，产出两类状态与「这次重试会不会再次登记」的明确结论。
 * 纯函数：不写任何存储。
 */
export function classifyTodo(item: OfflineQueueItem, rows: LedgerRowLike[]): Classification {
  const snapshot = item.recovery?.snapshot ?? snapshotFromPayload(item.payload)
  const match = findLedgerMatch(item, snapshot, rows)
  const registrationNo = resolveRegistrationNo(item, snapshot, match, rows)

  if (match) {
    const canonicalNo = text(match.row['登记编号']) || registrationNo
    const duplicateCount = match.duplicates.length
    const settlement: ReadingSettlement = {
      status: 'settled',
      registrationNo: canonicalNo,
      ledgerRowId: Number(match.row.id),
      matchedBy: match.matchedBy,
      settledAt: Number(match.row['syncedAt'] ?? match.row['settledAt'] ?? Date.now()),
      duplicateCount,
    }
    const dupWarn = duplicateCount > 1
      ? `台账中检出 ${duplicateCount} 条同笔记录，系统只认原待办对应的有效编号 ${canonicalNo}，其余为重复痕迹，不会再新增。`
      : `台账登记编号与回执一致（${canonicalNo}，台账行 #${Number(match.row.id)}，命中方式：${MATCH_LABELS[match.matchedBy]}）。`
    return {
      syncClass: 'settled',
      plan: 'adopt',
      willRegister: false,
      match,
      registrationNo: canonicalNo,
      settlement,
      headline: `已落单 · 有效编号 ${canonicalNo}`,
      preview: `该读数已真正落入读数台账。再次手工 / 自动补传只会按原待办与编号 ${canonicalNo} 核对回执，不会再次登记。${dupWarn}`,
    }
  }

  const location = snapshot.meterCode || '原始点位缺失'
  const readingText = `${snapshot.value || '?'}${snapshot.unit ? ` ${snapshot.unit}` : ''}`
  const timeText = snapshot.collectedAt || '原始采集时间缺失'
  return {
    syncClass: 'pending',
    plan: 'insert',
    willRegister: true,
    match: null,
    registrationNo,
    settlement: null,
    headline: `待投递 · 首次受理编号 ${registrationNo}`,
    preview: `该读数尚未真正落入台账（${location} / ${readingText} / 采集时间 ${timeText}）。现在补传将按首次受理编号 ${registrationNo} 登记一笔；仅网络恢复不会把它显示为成功，原始点位与读数会保留可继续办理。`,
  }
}

/** 批量分类，供同步清单视图使用 */
export function classifyTodos(items: OfflineQueueItem[], rows: LedgerRowLike[]): ReadingTodoView[] {
  return items
    .filter((item) => item.moduleKey === READING_MODULE_KEY)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((item) => toTodoView(item, rows))
}

export function toTodoView(item: OfflineQueueItem, rows: LedgerRowLike[], receipt?: RegistrationReceipt): ReadingTodoView {
  const classification = classifyTodo(item, rows)
  const snapshot = item.recovery?.snapshot ?? snapshotFromPayload(item.payload)
  const evidence = item.recovery?.evidence ?? evidenceFromSources(undefined, item.payload)
  const meta = item.recovery ?? buildDefaultMeta(item, snapshot, classification.registrationNo)
  return {
    id: item.id,
    createdAt: item.createdAt,
    retryCount: item.retryCount,
    lastError: item.lastError,
    item,
    meta: { ...meta, snapshot, evidence },
    snapshot,
    evidence,
    registrationNo: classification.registrationNo,
    syncClass: classification.syncClass,
    willRegister: classification.willRegister,
    plan: classification.plan,
    settlement: classification.settlement ?? meta.settlement ?? null,
    headline: classification.headline,
    preview: classification.preview,
    match: classification.match
      ? {
          rowId: Number(classification.match.row.id),
          registrationNo: text(classification.match.row['登记编号']) || classification.registrationNo,
          matchedBy: classification.match.matchedBy,
          duplicateCount: classification.match.duplicates.length,
        }
      : undefined,
    receipt,
  }
}

/** 为一个普通队列条目（例如外部脚本直接播种的条目）补出恢复元数据 */
export function buildDefaultMeta(
  item: OfflineQueueItem,
  snapshot: ReadingFieldSnapshot,
  registrationNo: string,
  now: number = Date.now(),
): ReadingRecoveryMetaShim {
  return {
    kind: TODO_KIND,
    todoId: item.id,
    registrationNo,
    firstAcceptedAt: item.createdAt || now,
    snapshot,
    attempts: [
      {
        at: item.createdAt || now,
        channel: 'first-accept',
        outcome: 'accepted',
        message: `首次受理，分配登记回执编号 ${registrationNo}`,
        registrationNo,
      },
    ],
    settlement: null,
  }
}

// 与 types.ReadingRecoveryMeta 同构，本地别名避免纯核心对类型模块的运行时依赖顾虑
type ReadingRecoveryMetaShim = import('@/data/types').ReadingRecoveryMeta

// ── 台账行构造 ──

/**
 * 构造即将写入读数台账的行。
 * 关键：抄表时间 / 仪表编号 / 读数全部取原始快照，绝不用同步时刻覆盖；
 * 并盖上原待办 id 与去重键，保证重放可被认出。
 */
export function buildReadingRow(
  todo: ReadingTodoView | { id: string; registrationNo: string; snapshot: ReadingFieldSnapshot; evidence?: ReadingFieldEvidence; item?: OfflineQueueItem },
  nextId: number,
  now: number = Date.now(),
): LedgerRowLike {
  const snapshot = todo.snapshot
  const evidence = todo.evidence
  const todoId = todo.id
  const regNo = todo.registrationNo
  const payloadNote = text(todo.item?.payload['附注'])
  const traceSuffix = `【同步回执 ${regNo}｜原待办 ${todoId}】`
  return {
    id: nextId,
    status: '已确认',
    pending: false,
    abnormal: false,
    抄表时间: snapshot.collectedAt,
    仪表编号: snapshot.meterCode,
    当前读数: snapshot.value,
    计量单位: snapshot.unit,
    登记编号: regNo,
    负责人: snapshot.operator || '值班员',
    生效版本: snapshot.version || 'v1.0',
    附注: [payloadNote, traceSuffix].filter(Boolean).join('｜'),
    // ── 恢复与凭据追溯盖章 ──
    syncTodoId: todoId,
    syncClientKey: `reading:${todoId}`,
    syncChannel: 'recovery',
    syncedAt: now,
    firstAcceptedNo: regNo,
    evidencePhoto: evidence?.photoRef ?? '',
    evidencePhotoName: evidence?.photoName ?? '',
    evidenceLocation: evidence?.location ?? '',
    evidenceCollectedBy: evidence?.collectedBy ?? snapshot.operator ?? '',
    credentialNo: evidence?.credentialNo ?? '',
    evidenceSource: evidence?.source ?? '',
    evidenceCapturedAt: evidence?.capturedAt ?? snapshot.collectedAt,
    evidenceLatitude: typeof evidence?.latitude === 'number' ? evidence.latitude : '',
    evidenceLongitude: typeof evidence?.longitude === 'number' ? evidence.longitude : '',
  }
}

/** 把核对结论回写到已存在的台账行（补链接与凭据，不覆盖业务原值） */
export function backfillLedgerLink(row: LedgerRowLike, view: ReadingTodoView, now: number): LedgerRowLike {
  const next: LedgerRowLike = { ...row }
  next.syncTodoId = view.id
  next.syncClientKey = `reading:${view.id}`
  next.firstAcceptedNo = view.registrationNo
  next.reconciledAt = now
  if (!text(next['登记编号'])) next['登记编号'] = view.registrationNo
  const ev = view.evidence
  if (ev) {
    if (!text(next.evidencePhoto) && ev.photoRef) next.evidencePhoto = ev.photoRef
    if (!text(next.evidenceLocation) && ev.location) next.evidenceLocation = ev.location
    if (!text(next.evidenceCollectedBy) && ev.collectedBy) next.evidenceCollectedBy = ev.collectedBy
    if (!text(next.credentialNo) && ev.credentialNo) next.credentialNo = ev.credentialNo
    if (!text(next.evidenceSource) && ev.source) next.evidenceSource = ev.source
  }
  return next
}

// ── 回执 ──

export function buildReceiptFromView(
  view: ReadingTodoView,
  state: 'accepted' | 'settled',
  attempt: ReadingAttemptRecord | null,
  message: string,
): RegistrationReceipt {
  const attempts = [...view.meta.attempts]
  if (attempt) attempts.push(attempt)
  const settled = state === 'settled' ? view.settlement : view.meta.settlement
  const aliases = Array.from(new Set([view.meta.registrationNo, view.registrationNo].filter(Boolean)))
  return {
    key: `receipt:${view.registrationNo}`,
    registrationNo: view.registrationNo,
    acceptedNo: view.meta.registrationNo,
    todoId: view.id,
    moduleKey: READING_MODULE_KEY,
    state,
    firstAcceptedAt: view.meta.firstAcceptedAt || view.createdAt,
    settledAt: settled?.settledAt,
    ledgerRowId: settled?.ledgerRowId,
    matchedBy: settled?.matchedBy,
    duplicateCount: settled?.duplicateCount,
    channel: attempt?.channel ?? 'reconcile',
    snapshot: view.snapshot,
    evidence: view.evidence,
    attempts,
    message,
    aliases: aliases.length > 1 ? aliases : undefined,
  }
}

// ── 日报 → 读数 → 凭据 回查 ──

/** 找与一笔读数相关的日报：编号/仪表号被日报文本引用，或日报日期等于采集日期 */
export function findRelatedReports(reading: LedgerRowLike, reportRows: LedgerRowLike[]): LedgerRowLike[] {
  const no = text(reading['登记编号'])
  const meter = normalizeCode(reading['仪表编号'])
  const day = text(reading['抄表时间']).slice(0, 10)
  return reportRows.filter((report) => {
    const haystack = Object.values(report)
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .map((v) => String(v))
      .join(' ')
    if (no && haystack.includes(no)) return true
    if (meter && meter.length >= 4 && haystack.includes(meter)) return true
    const reportDay = text(report['日报日期']).slice(0, 10)
    if (day && reportDay && reportDay === day) return true
    return false
  })
}

export function credentialLinesFromRow(row: LedgerRowLike, evidence?: ReadingFieldEvidence): string[] {
  const lines: string[] = []
  const photo = text(row.evidencePhoto) || evidence?.photoRef || ''
  const credential = text(row.credentialNo) || evidence?.credentialNo || ''
  const location = text(row.evidenceLocation) || evidence?.location || ''
  const collector = text(row.evidenceCollectedBy) || evidence?.collectedBy || text(row['负责人'])
  const capturedAt = text(row.evidenceCapturedAt) || evidence?.capturedAt || text(row['抄表时间'])
  const lat = row.evidenceLatitude
  const lon = row.evidenceLongitude
  if (credential) lines.push(`现场凭据编号：${credential}`)
  if (photo) lines.push(`现场照片：${photo}`)
  if (location) lines.push(`现场点位：${location}`)
  if (collector) lines.push(`采集人：${collector}`)
  if (capturedAt) lines.push(`采集时间：${capturedAt}`)
  if (lat !== '' && lon !== '' && typeof lat === 'number' && typeof lon === 'number') {
    lines.push(`定位坐标：${lat}, ${lon}`)
  }
  if (lines.length === 0) lines.push('该读数未附加现场凭据（仅有台账登记信息）')
  return lines
}

/**
 * 领班日报回查：按登记编号 / 仪表编号 / 读数指纹 / 日期 追出现场凭据链。
 * 纯函数，存储数据由编排层传入。
 */
export function traceReading(
  query: string,
  readingRows: LedgerRowLike[],
  reportRows: LedgerRowLike[],
  receipts: RegistrationReceipt[] = [],
  queueItems: OfflineQueueItem[] = [],
): ReadingTraceChain {
  const q = text(query)
  const dateMatch = q.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/)
  const normalizedDate = dateMatch ? dateMatch[0].replace(/\//g, '-').padStart(10, '0') : ''

  // 日期回查：列出当日全部有效读数及其凭据链
  if (normalizedDate && (q.length <= 10 || q.includes('日报') || /^\d{4}-\d{2}-\d{2}$/.test(q))) {
    const dayReadings = readingRows.filter((r) => text(r['抄表时间']).slice(0, 10) === normalizedDate)
    const entries = dayReadings.map((r) => buildSingleTrace(text(r['登记编号']), readingRows, reportRows, receipts, queueItems))
    const reports = reportRows.filter((r) => text(r['日报日期']).slice(0, 10) === normalizedDate)
    return {
      query: q,
      found: entries.length > 0 || reports.length > 0,
      date: normalizedDate,
      reports: reports as unknown as EntryRow[],
      credentialLines: [],
      entries,
    }
  }

  return buildSingleTrace(q, readingRows, reportRows, receipts, queueItems)
}

function buildSingleTrace(
  q: string,
  readingRows: LedgerRowLike[],
  reportRows: LedgerRowLike[],
  receipts: RegistrationReceipt[],
  queueItems: OfflineQueueItem[],
): ReadingTraceChain {
  const needle = q.toLowerCase()
  let reading: LedgerRowLike | undefined
  if (q) {
    reading = readingRows.find((r) => text(r['登记编号']) === q)
      ?? readingRows.find((r) => text(r['登记编号']).toLowerCase() === needle)
      ?? readingRows.find((r) => text(r['仪表编号']).includes(q))
      ?? readingRows.find((r) => fingerprintOfRow(r) === q)
      ?? readingRows.find((r) => {
        const hay = [text(r['登记编号']), text(r['仪表编号']), text(r['当前读数']), text(r['附注'])].join(' ')
        return hay.toLowerCase().includes(needle)
      })
  }
  if (!reading && !q && readingRows.length > 0) {
    // 仅「无查询条件」的回查面板默认取最近一笔带凭据的读数；
    // 显式查询的编号查不到时必须如实返回 found=false，不能编造链条。
    reading = [...readingRows].sort((a, b) => Number(b.id) - Number(a.id)).find((r) => text(r.credentialNo) || text(r.evidencePhoto))
  }

  if (!reading) {
    return { query: q, found: false, reports: [], credentialLines: [] }
  }

  const no = text(reading['登记编号'])
  const snapshot = snapshotFromPayload(reading as unknown as Record<string, unknown>)
  const evidence = evidenceFromSources(undefined, reading as unknown as Record<string, unknown>)
  const receipt = receipts.find((r) => r.registrationNo === no || r.acceptedNo === no || r.aliases?.includes(no))
  const todoId = text(reading.syncTodoId) ?? receipt?.todoId
  const queueItem = queueItems.find((i) => i.id === todoId)
  const reports = findRelatedReports(reading, reportRows)
  const credentialLines = credentialLinesFromRow(reading, evidence ?? receipt?.evidence)

  return {
    query: q || no,
    found: true,
    registrationNo: no,
    todoId: todoId || queueItem?.id,
    reading: reading as unknown as EntryRow,
    snapshot,
    evidence: evidence ?? receipt?.evidence,
    receipt,
    reports: reports as unknown as EntryRow[],
    credentialLines,
  }
}

// ── R17 / 40kPa 电梯口弱网演练场景夹具（纯数据，供「载入场景」与测试共用） ──

export const R17_SCENARIO = {
  todoId: 'reading-todo-R17',
  regNo: 'R17',
  meterCode: 'ELV-PR-017',
  collectedAt: '2026-12-08 08:42:10',
  value: '40',
  unit: 'kPa',
  operator: '夜班值班员',
  location: '1号电梯口',
  photoRef: 'PHOTO-R17-017',
  credentialNo: 'CRED-R17-040',
  source: '电梯口弱网区（信号中断后恢复）',
  firstAcceptedAt: new Date('2026-12-08T08:42:10+08:00').getTime(),
} as const

export const R18_SCENARIO = {
  todoId: 'reading-todo-R18',
  regNo: 'R18',
  meterCode: 'ELV-PR-018',
  collectedAt: '2026-12-08 08:51:33',
  value: '36',
  unit: 'kPa',
  operator: '夜班值班员',
  location: '2号电梯口',
  photoRef: 'PHOTO-R18-018',
  credentialNo: 'CRED-R18-036',
  source: '电梯口弱网区（仍在等待投递）',
  firstAcceptedAt: new Date('2026-12-08T08:51:33+08:00').getTime(),
} as const

/** 构造 R17「已落单但原待办未清理 / 首次落盘确认迟到」的队列条目 */
export function buildR17QueueItem(now: number = Date.now()): OfflineQueueItem {
  const s = R17_SCENARIO
  const snapshot: ReadingFieldSnapshot = {
    collectedAt: s.collectedAt,
    meterCode: s.meterCode,
    value: s.value,
    unit: s.unit,
    registrationNo: s.regNo,
    operator: s.operator,
    version: 'v1.0',
    note: '电梯口压力表抄表',
  }
  const evidence: ReadingFieldEvidence = {
    photoRef: s.photoRef,
    location: s.location,
    credentialNo: s.credentialNo,
    source: s.source,
    collectedBy: s.operator,
    capturedAt: s.collectedAt,
    latitude: 31.2304,
    longitude: 121.4737,
    accuracy: 12,
  }
  return {
    id: s.todoId,
    action: 'create',
    moduleKey: READING_MODULE_KEY,
    payload: snapshotToPayload(snapshot),
    createdAt: s.firstAcceptedAt,
    retryCount: 2,
    lastError: '弱网中断：台账落盘确认迟到，未能确认队列清理',
    recovery: {
      kind: TODO_KIND,
      todoId: s.todoId,
      registrationNo: s.regNo,
      firstAcceptedAt: s.firstAcceptedAt,
      snapshot,
      evidence,
      attempts: [
        { at: s.firstAcceptedAt, channel: 'first-accept', outcome: 'accepted', message: `首次受理，登记回执编号 ${s.regNo}`, registrationNo: s.regNo },
        { at: s.firstAcceptedAt + 42000, channel: 'auto', outcome: 'failed', message: '弱网区信号丢失，落盘确认迟到；队列保留原待办', registrationNo: s.regNo },
      ],
      settlement: null,
      updatedAt: now,
    },
  }
}

/** 构造 R18「尚未真正落入台账、仍等待投递」的队列条目 */
export function buildR18QueueItem(now: number = Date.now()): OfflineQueueItem {
  const s = R18_SCENARIO
  const snapshot: ReadingFieldSnapshot = {
    collectedAt: s.collectedAt,
    meterCode: s.meterCode,
    value: s.value,
    unit: s.unit,
    registrationNo: s.regNo,
    operator: s.operator,
    version: 'v1.0',
    note: '电梯口压力表抄表（待投递）',
  }
  const evidence: ReadingFieldEvidence = {
    photoRef: s.photoRef,
    location: s.location,
    credentialNo: s.credentialNo,
    source: s.source,
    collectedBy: s.operator,
    capturedAt: s.collectedAt,
    latitude: 31.2305,
    longitude: 121.4741,
    accuracy: 15,
  }
  return {
    id: s.todoId,
    action: 'create',
    moduleKey: READING_MODULE_KEY,
    payload: snapshotToPayload(snapshot),
    createdAt: s.firstAcceptedAt,
    retryCount: 1,
    lastError: '网络恢复但投递未完成，台账中尚无此笔',
    recovery: {
      kind: TODO_KIND,
      todoId: s.todoId,
      registrationNo: s.regNo,
      firstAcceptedAt: s.firstAcceptedAt,
      snapshot,
      evidence,
      attempts: [
        { at: s.firstAcceptedAt, channel: 'first-accept', outcome: 'accepted', message: `首次受理，登记回执编号 ${s.regNo}（仅本机待办）`, registrationNo: s.regNo },
        { at: s.firstAcceptedAt + 30000, channel: 'auto', outcome: 'failed', message: '投递失败：连接中断，记录保留原点位与读数', registrationNo: s.regNo },
      ],
      settlement: null,
      updatedAt: now,
    },
  }
}

/** 构造 R17 在台账中的那一行（首次落盘已成功，只是确认迟到、待办未清理） */
export function buildR17LedgerRow(id: number, now: number = Date.now()): LedgerRowLike {
  const viewLike = {
    id: R17_SCENARIO.todoId,
    registrationNo: R17_SCENARIO.regNo,
    snapshot: snapshotFromPayload(snapshotToPayload({
      collectedAt: R17_SCENARIO.collectedAt,
      meterCode: R17_SCENARIO.meterCode,
      value: R17_SCENARIO.value,
      unit: R17_SCENARIO.unit,
      registrationNo: R17_SCENARIO.regNo,
      operator: R17_SCENARIO.operator,
      version: 'v1.0',
      note: '电梯口压力表抄表',
    })),
    evidence: {
      photoRef: R17_SCENARIO.photoRef,
      location: R17_SCENARIO.location,
      credentialNo: R17_SCENARIO.credentialNo,
      source: R17_SCENARIO.source,
      collectedBy: R17_SCENARIO.operator,
      capturedAt: R17_SCENARIO.collectedAt,
      latitude: 31.2304,
      longitude: 121.4737,
      accuracy: 12,
    } satisfies ReadingFieldEvidence,
    item: { payload: { 附注: '电梯口压力表抄表' } } as unknown as OfflineQueueItem,
  }
  const row = buildReadingRow(viewLike, id, R17_SCENARIO.firstAcceptedAt + 1500)
  row.drillFixture = 'r17-scenario'
  row.syncedAt = R17_SCENARIO.firstAcceptedAt + 1500
  void now
  return row
}
