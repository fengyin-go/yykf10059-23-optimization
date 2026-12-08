import { ref } from 'vue'
import type { NetworkStatus } from '@/data/types'

// ── 网络状态监听 ──
const currentStatus = ref<NetworkStatus>('online')
const lastOnlineTime = ref(Date.now())
const isOnline = ref(navigator.onLine)

let listeners: Array<(status: NetworkStatus) => void> = []

export function useNetworkStatus() {
  return {
    status: currentStatus,
    isOnline,
    lastOnlineTime,
  }
}

export function onNetworkChange(callback: (status: NetworkStatus) => void): () => void {
  listeners.push(callback)
  return () => {
    listeners = listeners.filter(fn => fn !== callback)
  }
}

function updateStatus() {
  if (navigator.onLine) {
    currentStatus.value = 'online'
    isOnline.value = true
    lastOnlineTime.value = Date.now()
  } else {
    currentStatus.value = 'offline'
    isOnline.value = false
  }
  listeners.forEach(fn => fn(currentStatus.value))
}

// 初始化监听
if (typeof window !== 'undefined') {
  window.addEventListener('online', updateStatus)
  window.addEventListener('offline', updateStatus)

  // 定期心跳检测（每30秒）
  setInterval(() => {
    if (currentStatus.value === 'offline' && navigator.onLine) {
      // 状态可能已恢复但事件未触发
      updateStatus()
    }
  }, 30000)
}

// ── 离线队列同步 ──
import {
  getPendingQueue,
  removeQueueItem,
  updateQueueItem,
} from '@/data/local-store'
import { moduleMeta, createEntrySync, runActionSync } from '@/api/local-service'
import { reconcileReadingItem } from '@/api/reading-recovery'

let syncInProgress = false
let syncTimer: ReturnType<typeof setTimeout> | null = null

export async function triggerSync(): Promise<{ synced: number; failed: number }> {
  if (syncInProgress) return { synced: 0, failed: 0 }
  syncInProgress = true

  try {
    const queue = await getPendingQueue()
    if (queue.length === 0) {
      syncInProgress = false
      return { synced: 0, failed: 0 }
    }

    currentStatus.value = 'reconnecting'
    let synced = 0
    let failed = 0

    for (const item of queue) {
      try {
        switch (item.action) {
          case 'create': {
            // 读数抄表走幂等恢复通道：先核对台账是否已落单，
            // 已落单只采纳原编号，未落盘才首次登记，杜绝重传重复计数。
            if (item.moduleKey === 'reading') {
              const result = await reconcileReadingItem(item, { channel: 'auto' })
              if (result.ok) {
                synced++
              } else {
                throw new Error(result.message)
              }
              break
            }
            const result = createEntrySync(
              item.moduleKey,
              item.payload as Record<string, string>,
            )
            if (result.ok) {
              await removeQueueItem(item.id)
              synced++
            } else {
              throw new Error(result.message)
            }
            break
          }
          case 'action': {
            const result = runActionSync(
              item.moduleKey,
              item.payload.rowId as number,
              item.payload.action as string,
            )
            if (result.ok) {
              await removeQueueItem(item.id)
              synced++
            } else {
              throw new Error(result.message)
            }
            break
          }
          default:
            await removeQueueItem(item.id)
            synced++
        }
      } catch (err) {
        failed++
        await updateQueueItem(item.id, {
          retryCount: item.retryCount + 1,
          lastError: err instanceof Error ? err.message : '同步失败',
        })
      }
    }

    if (navigator.onLine) {
      currentStatus.value = 'online'
      isOnline.value = true
    }

    return { synced, failed }
  } finally {
    syncInProgress = false
  }
}

export function startAutoSync(intervalMs: number = 15000): () => void {
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      void triggerSync()
    })
  }
  syncTimer = setInterval(() => {
    if (navigator.onLine) {
      void triggerSync()
    }
  }, intervalMs)
  return () => {
    if (syncTimer) clearInterval(syncTimer)
  }
}