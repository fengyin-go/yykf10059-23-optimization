import { SEED_ROWS } from './seed'
import type { EntryRow, OfflineQueueItem, CrossModuleLink } from './types'
// ── IndexedDB 离线持久化层 ──
const DB_NAME = 'patrol-notes-db'
const DB_VERSION = 2
const ENTRIES_STORE = 'entries'
const QUEUE_STORE = 'offline-queue'
const LINKS_STORE = 'cross-links'
const SYNC_STORE = 'sync-meta'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

// ── IndexedDB 连接 ──
let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.reject(new Error('IndexedDB 不可用'))
  }
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result
      if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
        db.createObjectStore(ENTRIES_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const queueStore = db.createObjectStore(QUEUE_STORE, { keyPath: 'id' })
        queueStore.createIndex('createdAt', 'createdAt')
      }
      if (!db.objectStoreNames.contains(LINKS_STORE)) {
        const linksStore = db.createObjectStore(LINKS_STORE, { keyPath: 'id' })
        linksStore.createIndex('sourceModule', 'sourceModule')
        linksStore.createIndex('targetModule', 'targetModule')
      }
      if (!db.objectStoreNames.contains(SYNC_STORE)) {
        db.createObjectStore(SYNC_STORE, { keyPath: 'key' })
      }
    }
    request.onsuccess = (event) => {
      resolve((event.target as IDBOpenDBRequest).result)
    }
    request.onerror = () => void reject(request.error || new Error('IndexedDB 打开失败'))
    request.onblocked = () => {
      console.warn('IndexedDB 被阻塞，关闭旧连接后重试')
      setTimeout(() => { dbPromise = null; void openDB() }, 1000)
    }
  })
  return dbPromise
}

async function idbGet(storeName: string, key: string): Promise<unknown> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const request = store.get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function idbPut(storeName: string, value: unknown): Promise<void> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    const request = store.put(value)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    const request = store.delete(key)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function idbGetAll(storeName: string): Promise<unknown[]> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const request = store.getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// ── localStorage 回退 ──
const STORAGE_KEY = 'patrol-notes:entries'

/** 只保留「模块 key → 行数组」，滤掉历史上可能混入的 {key,value} 包装字段 */
function sanitizeRowsMap(raw: unknown): Record<string, EntryRow[]> | null {
  if (!raw || typeof raw !== 'object') return null
  const map: Record<string, EntryRow[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(value)) map[key] = value as EntryRow[]
  }
  return Object.keys(map).length > 0 ? map : null
}

function readStorage(): Record<string, EntryRow[]> {
  const fallback = clone(SEED_ROWS)
  if (typeof window === 'undefined' || !window.localStorage) return fallback
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = sanitizeRowsMap(JSON.parse(raw))
    return { ...fallback, ...(parsed ?? {}) }
  } catch {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
}

/** 直接读取 localStorage 中的台账副本（不触发播种写入） */
function readStorageMap(): Record<string, EntryRow[]> | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) return null
  try {
    return sanitizeRowsMap(JSON.parse(raw))
  } catch {
    return null
  }
}

/** 解开 IndexedDB entries 存储里的 { key:'entries', value:<rows> } 包装 */
function unwrapEntriesRecord(stored: unknown): Record<string, EntryRow[]> | null {
  if (!stored || typeof stored !== 'object') return null
  const record = stored as { key?: string; value?: unknown }
  if (record.key === 'entries' && record.value) {
    return sanitizeRowsMap(record.value)
  }
  // 兼容直接存放 rows map 的形态
  return sanitizeRowsMap(stored)
}

// ── 内存缓存 ──
let cache: Record<string, EntryRow[]> | null = null

async function ensureCache(): Promise<Record<string, EntryRow[]>> {
  if (cache) return cache
  const lsMap = readStorageMap()
  let idbMap: Record<string, EntryRow[]> | null = null
  try {
    idbMap = unwrapEntriesRecord(await idbGet(ENTRIES_STORE, 'entries'))
  } catch {
    idbMap = null
  }
  // localStorage 是 README 约定的业务持久化主副本（外部播种也写这里），
  // IndexedDB 为镜像；两者与示例数据合并，刷新 / 重开后 R17 等已落单状态不丢。
  cache = { ...clone(SEED_ROWS), ...(idbMap ?? {}), ...(lsMap ?? {}) }
  if (!lsMap && !idbMap) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache))
      }
      await idbPut(ENTRIES_STORE, { key: 'entries', value: cache })
    } catch {
      // 存储不可用时仅保留内存缓存
    }
  } else {
    await persistCache().catch(() => undefined)
  }
  return cache
}

async function persistCache(): Promise<void> {
  if (!cache) return
  try {
    await idbPut(ENTRIES_STORE, { key: 'entries', value: cache })
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache))
    }
  } catch {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache))
    }
  }
}

export async function allRows(): Promise<Record<string, EntryRow[]>> {
  return ensureCache()
}

export function allRowsSync(): Record<string, EntryRow[]> {
  if (cache) return cache
  return readStorage()
}

export async function listRows(key: string): Promise<EntryRow[]> {
  const all = await ensureCache()
  return all[key] ?? []
}

export async function saveRows(key: string, rows: EntryRow[]): Promise<void> {
  const all = await ensureCache()
  const next = { ...all, [key]: rows }
  cache = next
  await persistCache()
}

export async function resetRows(key: string): Promise<EntryRow[]> {
  const rows = clone(SEED_ROWS[key] ?? [])
  await saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}

// ── 离线队列管理 ──
const QUEUE_LS_KEY = 'patrol-notes:offline-queue'
const SYNC_BLOB_LS_KEY = 'patrol-notes:sync-blobs'

function readQueueFromLS(): OfflineQueueItem[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(QUEUE_LS_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? (parsed as OfflineQueueItem[]) : []
  } catch {
    return []
  }
}

function writeQueueToLS(items: OfflineQueueItem[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(QUEUE_LS_KEY, JSON.stringify(items))
  } catch {
    // 配额或隐私模式下忽略镜像失败，IndexedDB 仍是主存储
  }
}

function readSyncBlobsFromLS(): Record<string, unknown> {
  if (typeof window === 'undefined' || !window.localStorage) return {}
  try {
    const raw = window.localStorage.getItem(SYNC_BLOB_LS_KEY)
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function writeSyncBlobsToLS(blobs: Record<string, unknown>): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(SYNC_BLOB_LS_KEY, JSON.stringify(blobs))
  } catch {
    // ignore
  }
}

/** 直接写入一条完整队列条目（原待办身份固定，用于恢复编排与场景播种） */
export async function saveQueueItem(item: OfflineQueueItem): Promise<void> {
  try {
    await idbPut(QUEUE_STORE, item)
  } catch {
    // IndexedDB 不可用时走 localStorage 镜像
  }
  const mirror = readQueueFromLS()
  const idx = mirror.findIndex((q) => q.id === item.id)
  if (idx >= 0) mirror[idx] = item
  else mirror.push(item)
  writeQueueToLS(mirror)
}

export async function enqueueOffline(item: Omit<OfflineQueueItem, 'id' | 'createdAt' | 'retryCount'>): Promise<string> {
  const id = `offline-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  const queueItem: OfflineQueueItem = { ...item, id, createdAt: Date.now(), retryCount: 0 }
  await saveQueueItem(queueItem)
  return id
}

export async function getPendingQueue(): Promise<OfflineQueueItem[]> {
  try {
    const items = await idbGetAll(QUEUE_STORE) as OfflineQueueItem[]
    if (Array.isArray(items) && items.length > 0) {
      const sorted = items.sort((a, b) => a.createdAt - b.createdAt)
      // 用 IndexedDB 结果校正 localStorage 镜像
      writeQueueToLS(sorted)
      return sorted
    }
  } catch {
    // 落到 localStorage 回退
  }
  return readQueueFromLS().sort((a, b) => a.createdAt - b.createdAt)
}

export async function updateQueueItem(id: string, updates: Partial<OfflineQueueItem>): Promise<void> {
  let existing: OfflineQueueItem | undefined
  try {
    existing = await idbGet(QUEUE_STORE, id) as OfflineQueueItem | undefined
  } catch {
    existing = undefined
  }
  if (!existing) {
    existing = readQueueFromLS().find((q) => q.id === id)
  }
  if (!existing) return
  const merged: OfflineQueueItem = { ...existing, ...updates, id }
  await saveQueueItem(merged)
}

export async function removeQueueItem(id: string): Promise<void> {
  try {
    await idbDelete(QUEUE_STORE, id)
  } catch {
    // ignore
  }
  writeQueueToLS(readQueueFromLS().filter((q) => q.id !== id))
}

export async function clearQueue(): Promise<void> {
  // clearing not needed currently
}

// ── 同步元数据 / 登记回执 Blob（sync-meta store + localStorage 镜像） ──

export async function putSyncBlob(key: string, blob: unknown): Promise<void> {
  try {
    await idbPut(SYNC_STORE, { key, blob })
  } catch {
    // 镜像兜底
  }
  const blobs = readSyncBlobsFromLS()
  blobs[key] = blob
  writeSyncBlobsToLS(blobs)
}

export async function getSyncBlob<T>(key: string): Promise<T | undefined> {
  try {
    const record = await idbGet(SYNC_STORE, key) as { key: string; blob?: T } | undefined
    if (record && 'blob' in record) return record.blob
  } catch {
    // fall through
  }
  return readSyncBlobsFromLS()[key] as T | undefined
}

/** 列出指定前缀的全部 blob，返回 key → blob */
export async function listSyncBlobs<T = unknown>(prefix?: string): Promise<Record<string, T>> {
  const out: Record<string, T> = {}
  try {
    const records = await idbGetAll(SYNC_STORE) as Array<{ key: string; blob?: T; lastSynced?: number }>
    for (const record of records) {
      if (!record || typeof record.key !== 'string' || !('blob' in record)) continue
      if (prefix && !record.key.startsWith(prefix)) continue
      out[record.key] = record.blob as T
    }
  } catch {
    // fall through to mirror
  }
  if (Object.keys(out).length === 0) {
    const mirror = readSyncBlobsFromLS()
    for (const [key, blob] of Object.entries(mirror)) {
      if (!prefix || key.startsWith(prefix)) out[key] = blob as T
    }
  }
  return out
}

// ── 跨模块关联 ──
export async function createLink(link: Omit<CrossModuleLink, 'id' | 'createdAt'>): Promise<string> {
  const id = `link-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  const fullLink: CrossModuleLink = { ...link, id, createdAt: Date.now() }
  try {
    await idbPut(LINKS_STORE, fullLink)
  } catch {
    // ignore
  }
  return id
}

export async function getLinksBySource(sourceModule: string, sourceId: number): Promise<CrossModuleLink[]> {
  try {
    const all = await idbGetAll(LINKS_STORE) as CrossModuleLink[]
    return all.filter(l => l.sourceModule === sourceModule && l.sourceId === sourceId)
  } catch {
    return []
  }
}

export async function getLinksByTarget(targetModule: string, targetId: number): Promise<CrossModuleLink[]> {
  try {
    const all = await idbGetAll(LINKS_STORE) as CrossModuleLink[]
    return all.filter(l => l.targetModule === targetModule && l.targetId === targetId)
  } catch {
    return []
  }
}

// ── 同步元数据 ──
export async function getSyncMeta(key: string): Promise<number> {
  try {
    const meta = await idbGet(SYNC_STORE, key) as { key: string; lastSynced: number } | undefined
    return meta?.lastSynced ?? 0
  } catch {
    return 0
  }
}

export async function setSyncMeta(key: string, lastSynced: number): Promise<void> {
  try {
    await idbPut(SYNC_STORE, { key, lastSynced })
  } catch {
    // ignore
  }
}