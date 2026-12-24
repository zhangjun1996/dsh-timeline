/**
 * 问题清单缓存：第一台设备把会话的问题清单（每条含回复预览）缓存到本地并
 * 同步到服务端；第二台设备打开同一会话时，先用缓存秒出整份清单，不必等
 * 会话逐页加载。跳转（navigateToItem）仍按需加载真实会话定位，缓存只做
 * 显示兜底——live 清单非空时立即以 live 为准。
 * - 形状 { [sessionId]: { items: TimelineItem[], updatedAt } }；
 * - localStorage 键 dsh.timeline.qlcache，storage 事件跨标签同步；
 * - save() 防抖推服务端（serverSync.push('questionLists', 整份 map)）；
 * - 容量控制：最多保留最近 20 个会话（按 updatedAt 淘汰最旧），reply 截断
 *   200 字符、title 截断 160 字符；整份 map 超 1.9MB 字节预算时继续从最旧
 *   会话淘汰，单个超长会话超 1.4MB 时按预算截断其清单前缀——保证整份
 *   map 稳在服务端单键 2MB 上限内。
 */
import { registerStorageSync } from '../shared/storageSync.ts'
import { push as pushServerSync, registerSyncKey } from '../shared/serverSync.ts'
import { Bus } from '../ui/bus.ts'
import type { TimelineItem } from './TimelineBar.tsx'

/** 单会话缓存条目：清单（已截断）与写入时间。 */
export interface QuestionListEntry {
  readonly items: readonly TimelineItem[]
  readonly updatedAt: number
}

/** 整份缓存：sessionId → 条目。 */
export type QuestionListCache = Readonly<Record<string, QuestionListEntry>>

const STORAGE_KEY = 'dsh.timeline.qlcache'
/** 最多保留的会话数（按 updatedAt 淘汰最旧）。 */
const MAX_SESSIONS = 20
/** 单条回复预览最大字符数。 */
const REPLY_MAX = 200
/** 单条提问标题最大字符数。 */
const TITLE_MAX = 160
/** 整份缓存 JSON 字节预算（服务端单键上限 2MB，留 100KB 余量）。 */
const MAX_CACHE_BYTES = 1_900_000
/** 单个会话清单字节预算（超长会话单独截断，保证至少能存下部分清单）。 */
const MAX_SESSION_BYTES = 1_400_000

/** 读本地缓存（损坏/空回退空 map）。 */
function loadCache(): QuestionListCache {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as QuestionListCache
    }
  } catch { /* 损坏数据回退为空 */ }
  return {}
}

const bus = new Bus<QuestionListCache>(loadCache())

/** 估算缓存 JSON 的 UTF-8 字节数（TextEncoder 不可用时按无限大，触发淘汰）。 */
function cacheBytes(cache: QuestionListCache): number {
  try {
    return new TextEncoder().encode(JSON.stringify(cache)).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** 截断单条清单为缓存形态（reply/title 限长，防超限）。 */
function trimItems(items: readonly TimelineItem[]): TimelineItem[] {
  return items.map(item => ({
    key: item.key,
    title: item.title.slice(0, TITLE_MAX),
    time: item.time,
    reply: item.reply.slice(0, REPLY_MAX),
  }))
}

/**
 * 单会话条目：截断后超 1.4MB 预算时二分截断清单前缀（保留清单开头，跳转
 * 未命中的部分 live 加载后可见），保证单个超长会话也能存下、且整份 map
 * 不会因一个会话直接超 2MB。
 */
function trimSessionEntry(sessionId: string, items: readonly TimelineItem[]): QuestionListEntry {
  const trimmed = trimItems(items)
  const fits = (length: number): boolean => cacheBytes({
    [sessionId]: { items: trimmed.slice(0, length), updatedAt: 0 },
  }) <= MAX_SESSION_BYTES
  let low = 0
  let high = trimmed.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return { items: trimmed.slice(0, low), updatedAt: Date.now() }
}

/** 校验服务端数据形状：只保留合法条目（清单数组 + updatedAt 数字）。 */
function sanitizeCache(data: unknown): QuestionListCache {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {}
  const next: Record<string, QuestionListEntry> = {}
  for (const [sessionId, entry] of Object.entries(data as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const e = entry as { items?: unknown; updatedAt?: unknown }
    if (!Array.isArray(e.items) || typeof e.updatedAt !== 'number') continue
    const items = (e.items as readonly unknown[]).filter(item =>
      typeof item === 'object' && item !== null
      && typeof (item as TimelineItem).key === 'string'
      && typeof (item as TimelineItem).title === 'string'
      && typeof (item as TimelineItem).time === 'number'
      && typeof (item as TimelineItem).reply === 'string') as readonly TimelineItem[]
    next[sessionId] = { items, updatedAt: e.updatedAt }
  }
  return next
}

/** 写入某会话清单：截断 → 容量淘汰（会话数上限 + 字节预算）→ 本地持久化 → 防抖推服务端。 */
function save(sessionId: string, items: readonly TimelineItem[]): void {
  const merged: QuestionListCache = {
    ...bus.get(),
    [sessionId]: trimSessionEntry(sessionId, items),
  }
  // 按 updatedAt 从新到旧保留：先砍到会话数上限，再按字节预算从最旧会话淘汰。
  const entries = Object.entries(merged).sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  let kept = entries.slice(0, MAX_SESSIONS)
  let next: QuestionListCache = Object.fromEntries(kept)
  while (kept.length > 0 && cacheBytes(next) > MAX_CACHE_BYTES) {
    kept = kept.slice(0, -1)
    next = Object.fromEntries(kept)
  }
  bus.set(next)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch { /* 存储满时忽略（本地少存一层，推送与广播仍进行） */ }
  // 服务端共享同步：防抖 PUT；失败静默降级纯本地。
  pushServerSync('questionLists', next)
}

// 跨标签页同步（等价原 chrome.storage.onChanged）。
registerStorageSync(STORAGE_KEY, () => { bus.set(loadCache()) })

// 服务端共享同步的本地适配：采用服务端数据时校验形状后写 localStorage +
// bus 广播（不回推；防回环由 serverSync.adopt 作废挂起推送保证）。
registerSyncKey('questionLists', {
  loadLocal: () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw === null) return null
      const parsed: unknown = JSON.parse(raw)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
    } catch { return null }
  },
  applyExternal: (data) => {
    const next = sanitizeCache(data)
    bus.set(next)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch { /* 存储满时忽略 */ }
  },
})

/** 问题清单缓存 API（Bus 订阅 + localStorage 持久化 + 服务端同步）。 */
export const questionListCache = {
  subscribe: bus.subscribe,
  getAll: (): QuestionListCache => bus.get(),
  /** 读某会话的缓存条目；无缓存返回 undefined。 */
  get(sessionId: string): QuestionListEntry | undefined {
    return bus.get()[sessionId]
  },
  /** 写入某会话清单（截断 + 容量淘汰 + 防抖推服务端）。 */
  save,
}