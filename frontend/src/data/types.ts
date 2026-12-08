/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  [field: string]: string | number | boolean
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: { action: string; source: string; match_field: string; source_status: string; message: string } | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}

/** 离线队列条目 */
export type OfflineQueueItem = {
  id: string
  action: 'create' | 'update' | 'action'
  moduleKey: string
  payload: Record<string, unknown>
  createdAt: number
  retryCount: number
  lastError?: string
  /** 读数抄表失败恢复：原待办的稳定身份、首次受理编号与回执轨迹 */
  recovery?: ReadingRecoveryMeta
}

// ── 读数同步失败恢复（电梯口弱网 / 重复登记防护） ──

/** 队列与台账对账后的两类状态：已落单 / 仍等待投递 */
export type ReadingSyncClass = 'settled' | 'pending'

/** 一笔读数的原始现场快照：点位（仪表）与采集时间永远保留首次值 */
export interface ReadingFieldSnapshot {
  /** 抄表时间（原始采集时间） */
  collectedAt: string
  /** 仪表编号 / 现场点位 */
  meterCode: string
  /** 当前读数 */
  value: string
  /** 计量单位，如 kPa */
  unit: string
  /** 首次受理编号（登记回执编号），如 R17 */
  registrationNo: string
  /** 负责人 / 采集人 */
  operator?: string
  /** 生效版本 */
  version?: string
  /** 附注 */
  note?: string
}

/** 现场凭据：照片索引、定位、凭据编号等，供领班按日报回查 */
export interface ReadingFieldEvidence {
  /** 现场照片编号（对应 photo 模块的编号照片 / 登记编号） */
  photoRef?: string
  /** 照片说明 / 文件名 */
  photoName?: string
  /** 现场点位名称，如 1号电梯口 */
  location?: string
  latitude?: number
  longitude?: number
  accuracy?: number
  /** 采集人 */
  collectedBy?: string
  /** 现场凭据编号 */
  credentialNo?: string
  /** 现场来源场景，如 电梯口弱网区 */
  source?: string
  /** 凭据采集时间 */
  capturedAt?: string
}

export type ReadingAttemptChannel = 'first-accept' | 'manual' | 'auto' | 'reconcile'
export type ReadingAttemptOutcome = 'accepted' | 'inserted' | 'adopted' | 'failed'

/** 一次受理 / 补传 / 对账尝试的留痕 */
export interface ReadingAttemptRecord {
  at: number
  channel: ReadingAttemptChannel
  outcome: ReadingAttemptOutcome
  message: string
  ledgerRowId?: number
  registrationNo?: string
}

/** 读数落单结论（以台账实际行为准，而不是网络状态） */
export interface ReadingSettlement {
  status: 'settled'
  /** 台账中实际有效的登记编号（对账沿用已有编号） */
  registrationNo: string
  ledgerRowId: number
  /** 命中方式：原待办链接 / 登记编号 / 读数指纹 */
  matchedBy: 'todo-id' | 'registration-no' | 'fingerprint'
  settledAt: number
  /** 台账中同笔记录条数（>1 说明历史重复，只认一个有效编号） */
  duplicateCount: number
}

/** 挂在原待办上的恢复元数据；刷新、切后台、迟到确认后都以此为准 */
export interface ReadingRecoveryMeta {
  kind: 'reading-recovery'
  /** 原待办 id，恒等于 OfflineQueueItem.id，是并发补传的唯一锚点 */
  todoId: string
  /** 首次受理编号，一经分配不可变 */
  registrationNo: string
  firstAcceptedAt: number
  /** 原始读数快照，重试不得用当前时间或新读数覆盖 */
  snapshot: ReadingFieldSnapshot
  evidence?: ReadingFieldEvidence
  /** 受理与历次补传 / 对账轨迹（登记回执的时间线） */
  attempts: ReadingAttemptRecord[]
  /** 已与台账核对出的落单结论；未核对前为 null */
  settlement: ReadingSettlement | null
  updatedAt?: number
}

/** 登记回执档案（待办被清理后仍可凭编号查账） */
export interface RegistrationReceipt {
  /** 存储键：receipt:<有效登记编号> */
  key: string
  /** 有效登记编号，如 R17 */
  registrationNo: string
  /** 首次受理编号（可能与台账编号别名并存） */
  acceptedNo: string
  todoId: string
  moduleKey: 'reading'
  /** accepted=已首次受理待投递；settled=已落入读数台账（已交账） */
  state: 'accepted' | 'settled'
  firstAcceptedAt: number
  settledAt?: number
  ledgerRowId?: number
  matchedBy?: ReadingSettlement['matchedBy']
  duplicateCount?: number
  channel?: ReadingAttemptChannel
  snapshot: ReadingFieldSnapshot
  evidence?: ReadingFieldEvidence
  attempts: ReadingAttemptRecord[]
  message: string
  /** 同一笔的别名编号（首次受理号与台账号不一致时） */
  aliases?: string[]
}

/** 同步清单中一条读数待办的对账视图模型 */
export interface ReadingTodoView {
  id: string
  createdAt: number
  retryCount: number
  lastError?: string
  item: OfflineQueueItem
  meta: ReadingRecoveryMeta
  snapshot: ReadingFieldSnapshot
  evidence?: ReadingFieldEvidence
  registrationNo: string
  /** 台账核对后的分类 */
  syncClass: ReadingSyncClass
  /** 本次重试是否会新登记一笔 */
  willRegister: boolean
  /** 对账计划：insert=尚未落盘将首次登记；adopt=已落单只核对 */
  plan: 'insert' | 'adopt'
  settlement: ReadingSettlement | null
  /** 给值班员 / 接班人看的结论句 */
  headline: string
  /** 重试前的明确提示：会不会再次登记 */
  preview: string
  match?: {
    rowId: number
    registrationNo: string
    matchedBy: ReadingSettlement['matchedBy']
    duplicateCount: number
  }
  receipt?: RegistrationReceipt
}

/** 日报 → 读数 → 现场凭据的回查链 */
export interface ReadingTraceChain {
  query: string
  found: boolean
  /** 按编号 / 指纹命中的单笔链 */
  registrationNo?: string
  todoId?: string
  reading?: EntryRow
  snapshot?: ReadingFieldSnapshot
  evidence?: ReadingFieldEvidence
  receipt?: RegistrationReceipt
  /** 关联到的巡检日报行 */
  reports: EntryRow[]
  /** 可读的现场凭据条目 */
  credentialLines: string[]
  /** 按日期回查时命中的多笔读数链 */
  date?: string
  entries?: ReadingTraceChain[]
}

/** 跨模块关联 */
export type CrossModuleLink = {
  id: string
  sourceModule: string
  sourceId: number
  targetModule: string
  targetId: number
  linkType: string
  createdAt: number
}

/** 巡检进度摘要 */
export type PatrolProgress = {
  routeKey: string
  routeName: string
  totalCheckpoints: number
  completedCheckpoints: number
  totalReadings: number
  abnormalReadings: number
  defectsFound: number
  photosTaken: number
  completionPercent: number
}

/** 网络状态 */
export type NetworkStatus = 'online' | 'offline' | 'reconnecting'