/**
 * 服务端共享同步：五类用户数据（收藏 dsh.timeline.starred、图钉
 * dsh.timeline.pins、闪记正文 dsh.timeline.notepad.notes、提示词库
 * dsh.timeline.prompts、问题清单缓存 dsh.timeline.qlcache）经宿主路由
 * /dsh-timeline/sync 在多客户端间共享。
 * 同源 fetch 带登录 cookie 过默认鉴权（与 dsh-better-sidebar 宿主路由同款）。
 *
 * 任何失败（旧版 DSH 无路由 404、hub 未重启、网络断开）一律静默降级为纯
 * localStorage，插件行为与升级前完全一致。
 *
 * - registerSyncKey(key, adapter)：各 store 模块加载时登记本地读写适配；
 * - push(key, data)：save() 路径调用，防抖 300ms 后 PUT（乐观锁 version）；
 *   409 时取服务端当前记录合并重试一次（整份覆盖、后写赢）；
 * - pull(key)：GET 当前 {version, updatedAt, data}；
 * - bootstrapServerSync(ctx)：客户端插件 apply 时调一次——五键引导对账
 *   （服务端有而本地无 → 采用；两边都有 → 比 updatedAt，后写赢），并启动
 *   轮询（每 10s + visibilitychange 回前台）；服务端有更新 → applyExternal
 *   采用（写 store + localStorage + bus 广播刷 UI），采用时作废挂起推送防回环。
 *
 * 合并策略：整份覆盖、后写赢（updatedAt 比较），不做字段级合并。
 * 本地写入时间标记存 dsh.timeline.serverSync.localAt（仅本地元数据，
 * 不参与同步；用于引导对账时判断"本地最后写入"何时）。
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'

/** 同步键白名单（与宿主半 src/index.ts 的 SYNC_KEYS 一致）。 */
export type SyncKey = 'starred' | 'pins' | 'notepad.notes' | 'prompts' | 'questionLists'

/** 全部同步键。 */
export const SYNC_KEYS: readonly SyncKey[] = ['starred', 'pins', 'notepad.notes', 'prompts', 'questionLists']

const SYNC_ROUTE = '/dsh-timeline/sync'
/** 推送防抖窗口。 */
const PUSH_DEBOUNCE_MS = 300
/** 轮询间隔。 */
const POLL_INTERVAL_MS = 10_000
/** 本地写入时间标记键（仅本地元数据，不参与同步）。 */
const LOCAL_AT_KEY = 'dsh.timeline.serverSync.localAt'

/** 服务端记录（GET 响应 / PUT 200 响应 / 409 响应体）。 */
export interface SyncRecord {
  version: number
  updatedAt: string | null
  data: unknown
}

/** 各 store 登记的本地适配。 */
interface SyncAdapter {
  /** 读本地当前数据；无数据或损坏返回 null。 */
  loadLocal(): unknown
  /** 采用服务端数据：写 localStorage 并 bus 广播（不回推服务端）。 */
  applyExternal(data: unknown): void
}

const adapters = new Map<SyncKey, SyncAdapter>()
/** 防抖定时器与待推送的最新数据。 */
const timers = new Map<SyncKey, ReturnType<typeof setTimeout>>()
const pending = new Map<SyncKey, unknown>()
/** 最近一次已知的服务端 version / updatedAt（pull 不更新，仅 adopt/PUT/409 更新）。 */
const knownVersions = new Map<SyncKey, number>()
const knownUpdatedAt = new Map<SyncKey, string | null>()
/** 有本地未成功推送改动的键（轮询时对账重推）。 */
const dirty = new Set<SyncKey>()
/** 正在推送的键（推送在飞时不采用服务端数据，防覆盖在飞推送）。 */
const flushing = new Set<SyncKey>()

/** 读本地写入时间标记。 */
function loadLocalAt(): Partial<Record<SyncKey, number>> {
  try {
    const raw = localStorage.getItem(LOCAL_AT_KEY)
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as Partial<Record<SyncKey, number>>
      }
    }
  } catch { /* 损坏回退为空 */ }
  return {}
}

const localAt = loadLocalAt()

/** 记录某键的本地最后写入时间（持久化，引导对账用）。 */
function rememberLocalAt(key: SyncKey): void {
  localAt[key] = Date.now()
  try { localStorage.setItem(LOCAL_AT_KEY, JSON.stringify(localAt)) } catch { /* 存储满时忽略 */ }
}

/** 登记 store 的本地适配（各 store 模块加载时调用）。 */
export function registerSyncKey(key: SyncKey, adapter: SyncAdapter): void {
  adapters.set(key, adapter)
}

/** 同源 fetch：网络层异常（断网/DNS）返回 null，静默降级。 */
async function fetchJson(url: string, init?: RequestInit): Promise<Response | null> {
  try {
    return await fetch(url, init)
  } catch {
    return null
  }
}

/** GET 服务端当前记录；路由不可用/网络失败/响应损坏返回 null（静默降级）。 */
export async function pull(key: SyncKey): Promise<SyncRecord | null> {
  const res = await fetchJson(`${SYNC_ROUTE}?key=${encodeURIComponent(key)}`)
  if (res === null || !res.ok) return null
  try {
    const record = await res.json() as SyncRecord
    if (typeof record?.version !== 'number') return null
    return record
  } catch {
    return null
  }
}

/** 采用服务端记录：写 store + localStorage 并 bus 广播；作废挂起推送（防回环）。 */
function adopt(key: SyncKey, record: SyncRecord): void {
  const adapter = adapters.get(key)
  if (adapter === undefined) return
  // 防回环：采用服务端数据后，本键挂起的本地推送作废。
  const timer = timers.get(key)
  if (timer !== undefined) { clearTimeout(timer); timers.delete(key) }
  pending.delete(key)
  adapter.applyExternal(record.data)
  knownVersions.set(key, record.version)
  knownUpdatedAt.set(key, record.updatedAt ?? null)
}

/** PUT 一条记录。@returns 'ok' 成功 | 'conflict' 409（已知版本已更新）| 'failed' 其它失败 */
async function put(key: SyncKey, version: number, data: unknown): Promise<'ok' | 'conflict' | 'failed'> {
  const res = await fetchJson(`${SYNC_ROUTE}?key=${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version, data }),
  })
  if (res === null) return 'failed'
  if (res.status === 409) {
    // 乐观锁冲突：读服务端当前记录更新已知版本，供合并重试使用。
    try {
      const current = await res.json() as SyncRecord
      if (typeof current?.version === 'number') {
        knownVersions.set(key, current.version)
        knownUpdatedAt.set(key, current.updatedAt ?? null)
      }
    } catch { /* 响应体损坏：按旧已知版本重试（再 409 则放弃，轮询兜底） */ }
    return 'conflict'
  }
  if (!res.ok) return 'failed'
  try {
    const record = await res.json() as SyncRecord
    if (typeof record?.version === 'number') {
      knownVersions.set(key, record.version)
      knownUpdatedAt.set(key, record.updatedAt ?? null)
      dirty.delete(key)
    }
  } catch { /* 响应体损坏：视为成功，轮询兜底对账 */ }
  return 'ok'
}

/**
 * 执行某键的待推送数据：循环吃掉防抖窗口内积累的最新数据；
 * 409 合并重试一次（服务端当前 version + 本地数据，整份覆盖、后写赢）；
 * 仍失败保留 dirty，由轮询对账。
 */
async function flush(key: SyncKey): Promise<void> {
  if (flushing.has(key)) return // 在飞：循环收尾时会再捡 pending
  flushing.add(key)
  try {
    while (pending.has(key)) {
      const data = pending.get(key)
      pending.delete(key)
      const first = await put(key, knownVersions.get(key) ?? 0, data)
      if (first === 'ok') continue
      if (first !== 'conflict') break // 网络/其它失败：保留 dirty，轮询兜底
      // 409：合并重试一次（knownVersions 已被 409 响应更新为服务端当前版本）。
      const retry = await put(key, knownVersions.get(key) ?? 0, data)
      if (retry !== 'ok') break // 仍冲突/失败：保留 dirty，轮询兜底
    }
  } finally {
    flushing.delete(key)
    // 收尾期间又有新数据进来：再刷一轮，防丢更新。
    if (pending.has(key)) void flush(key)
  }
}

/**
 * 推送本地数据到服务端（save() 路径调用）：防抖 300ms 后 PUT；
 * 失败静默降级（仅本地），dirty 标记由轮询对账重推。
 */
export function push(key: SyncKey, data: unknown): void {
  rememberLocalAt(key)
  dirty.add(key)
  pending.set(key, data)
  const existing = timers.get(key)
  if (existing !== undefined) clearTimeout(existing)
  timers.set(key, setTimeout(() => { timers.delete(key); void flush(key) }, PUSH_DEBOUNCE_MS))
}

/** 服务端记录是否有实际数据（空记录 data 为 null）。 */
function hasData(record: SyncRecord | null): boolean {
  return record !== null && record.data !== null && record.data !== undefined
}

/**
 * 引导对账一个键：服务端有而本地无 → 直接采用；两边都有 → 比 updatedAt
 * （服务端新 → 采用；服务端旧/相等 → 本地推上去，后写赢）；路由不可用 → 静默纯本地。
 */
async function bootstrapKey(key: SyncKey): Promise<void> {
  const adapter = adapters.get(key)
  if (adapter === undefined) return
  const record = await pull(key)
  if (record === null) return // 路由不可用（旧版 DSH/hub 未重启）：纯本地模式
  const localData = adapter.loadLocal()
  if (!hasData(record)) {
    // 服务端无数据而本地有：把本地推上去（首次播种）。
    if (localData !== null) { pending.set(key, localData); void flush(key) }
    return
  }
  if (localData === null) {
    adopt(key, record)
    return
  }
  // 两边都有：后写赢——服务端 updatedAt 比本地最后写入新 → 采用服务端，否则推本地。
  const serverAt = record.updatedAt === null ? 0 : Date.parse(record.updatedAt)
  if (serverAt > (localAt[key] ?? 0)) adopt(key, record)
  else { pending.set(key, localData); void flush(key) }
}

/**
 * 轮询对账一个键：本地有未推改动 → 重推；服务端无数据而本地有 → 播种；
 * 服务端记录较已知有变（version/updatedAt 不同）→ 采用服务端（推送在飞时跳过）。
 */
async function pollKey(key: SyncKey): Promise<void> {
  const adapter = adapters.get(key)
  if (adapter === undefined) return
  // 1. 本地有未成功推送的改动：直接重推（后写赢）。
  if (dirty.has(key)) {
    const localData = adapter.loadLocal()
    if (localData === null) {
      // 本地数据损坏读不出：清 dirty 不再重推，等引导/轮询采用服务端恢复。
      dirty.delete(key)
      return
    }
    pending.set(key, localData)
    void flush(key)
    return
  }
  const startedAt = Date.now()
  const record = await pull(key)
  if (record === null) return // 网络/路由不可用：静默降级
  const localData = adapter.loadLocal()
  if (!hasData(record)) {
    // 2. 服务端无数据而本地有：播种推上去。
    if (localData !== null) { pending.set(key, localData); void flush(key) }
    return
  }
  // 3. 首次见到该键，或服务端记录较已知有变：采用服务端。
  const knownVersion = knownVersions.get(key)
  const knownUpdated = knownUpdatedAt.get(key)
  if (knownVersion === undefined || record.version !== knownVersion || record.updatedAt !== knownUpdated) {
    // 本地推送在飞：不采用服务端数据覆盖在飞推送（下一轮轮询再对账）。
    if (flushing.has(key)) return
    // 轮询期间本地又有写入：本地更新，不采用，改推本地（后写赢）。
    if ((localAt[key] ?? 0) > startedAt) {
      if (localData !== null) { pending.set(key, localData); void flush(key) }
      else adopt(key, record)
      return
    }
    adopt(key, record)
  }
}

/** 轮询全部同步键（静默降级，任何失败不影响本地）。 */
function pollAll(): void {
  for (const key of SYNC_KEYS) void pollKey(key)
}

/**
 * 立即拉取指定键并走与轮询相同的对账路径（pollKey）：本地有未推改动 → 重推；
 * 服务端有较已知更新且本地无在飞推送/写入 → 采用服务端（applyExternal 写
 * localStorage + bus 广播刷 UI）。任何失败（旧宿主无路由 404、断网）静默降级，
 * Promise 不会 reject，便于调用方 `void pullNow(...)` 即发即忘或 await。
 */
export async function pullNow(keys: readonly SyncKey[]): Promise<void> {
  await Promise.all(keys.map(key => pollKey(key)))
}

/**
 * 启动服务端共享同步：引导四键对账 + 启动轮询（每 10s + 回前台）。
 * 在客户端插件 apply 里调一次；ctx.effect 保证卸载时清理定时器与监听。
 */
export function bootstrapServerSync(ctx: ClientContext): void {
  ctx.effect(() => {
    for (const key of SYNC_KEYS) void bootstrapKey(key)
    const timer = setInterval(pollAll, POLL_INTERVAL_MS)
    const onVisibility = (): void => { if (document.visibilityState === 'visible') pollAll() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, 'dsh-timeline: server sync bootstrap and polling')
}
