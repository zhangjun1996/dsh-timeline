/**
 * dsh-timeline，Node 半：为五类用户数据（收藏 / 图钉 / 闪记正文 / 提示词库 /
 * 问题清单缓存）
 * 注册服务端共享同步路由 /dsh-timeline/sync，多客户端经同源 fetch（带登录
 * cookie 过默认鉴权）共享同一份服务器数据。
 * - 落盘：<homedir>/.dsh/state/dsh-timeline-sync/<key>.json，每键一个文件，
 *   内容 {version 递增整数, updatedAt ISO 字符串, data JSON}；Config 的
 *   syncDir 可覆盖默认目录。
 * - 原子写（临时文件 + rename）；进程内缓存按文件 mtime 校验外部改动
 *   （用户手动换文件也能感知）；同键写入进程内串行（防乐观锁并发穿透）。
 * - 路由注册包 try/catch：旧版 DSH 无 webServer 或注册失败只 console.warn，
 *   浏览器半自动降级为纯 localStorage，插件其余功能不受影响。
 * 浏览器半见 src/client/（由 package.json 的 dsh.client manifest 声明）。
 */
import { Buffer } from 'node:buffer'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'dsh-timeline'

// 声明依赖 webServer 服务：cordis 要求先 inject 才能访问 ctx.webServer，
// 否则路由注册时抛 "cannot get property webServer without inject"。
export const inject = ['webServer']

/** 同步键白名单：与浏览器半 src/client/shared/serverSync.ts 的 SYNC_KEYS 一致。 */
const SYNC_KEYS = ['starred', 'pins', 'notepad.notes', 'prompts', 'questionLists'] as const

/** 同步键。 */
type SyncKey = (typeof SYNC_KEYS)[number]

/** 路由路径（浏览器半同源 fetch 用；GET 读 / PUT 写，按 method 分支）。 */
const SYNC_ROUTE_PATH = '/dsh-timeline/sync'

/** 请求体上限：四类数据都是小体量用户 JSON，2MB 足够。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024

/** 落盘记录。 */
interface SyncRecord {
  /** 递增版本号（乐观锁：PUT 的 version 必须等于服务端当前 version）。 */
  version: number
  /** 落盘时间（ISO 字符串，服务器时钟）；空记录（尚未落盘）为 null。 */
  updatedAt: string | null
  /** 用户数据（浏览器半 store 的原始 JSON）。 */
  data: unknown
}

/** 无数据时的空记录（GET 一个尚未落盘的键）。 */
function emptyRecord(): SyncRecord {
  return { version: 0, updatedAt: null, data: null }
}

/** 请求体错误：status 为应回的 HTTP 状态码（413 过大 / 400 非法 JSON）。 */
class BodyError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** 插件 Config：syncDir 覆盖默认落盘目录（patch 行 config: { syncDir: ... }）。 */
export interface SyncConfig {
  /** 落盘目录；默认 <homedir>/.dsh/state/dsh-timeline-sync。 */
  syncDir?: string
}

/** 宿主 web 服务的最小形状（避免硬依赖 dsh-host-webserver 的类型扩展）。 */
interface WebRouteLike {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

/** 宿主 web 服务的最小形状。 */
interface WebServerLike {
  register(route: WebRouteLike): () => void
}

/** 进程内同步存储：mtime 缓存 + 每键串行写 + 原子落盘。 */
function createSyncStore(dir: string): {
  readRecord(key: SyncKey): Promise<SyncRecord | null>
  writeRecord(key: SyncKey, data: unknown): Promise<SyncRecord>
  serializeWrite<T>(key: SyncKey, task: () => Promise<T>): Promise<T>
} {
  /** key → 缓存记录与缓存时的文件 mtime（校验外部改动）。 */
  const cache = new Map<SyncKey, { mtimeMs: number; record: SyncRecord }>()
  /** key → 写入队列尾：同键并发 PUT 串行，防两个请求同时通过乐观锁检查。 */
  const writeTails = new Map<SyncKey, Promise<void>>()
  let tmpSeq = 0

  const filePath = (key: SyncKey): string => join(dir, `${key}.json`)

  /** 读当前记录；文件不存在返回 null。mtime 命中走缓存，外部手动换文件也能感知。 */
  async function readRecord(key: SyncKey): Promise<SyncRecord | null> {
    const file = filePath(key)
    try {
      const st = await stat(file)
      const hit = cache.get(key)
      if (hit !== undefined && hit.mtimeMs === st.mtimeMs) return hit.record
      const record = JSON.parse(await readFile(file, 'utf8')) as SyncRecord
      if (typeof record?.version !== 'number' || typeof record?.updatedAt !== 'string') {
        throw new Error(`corrupt sync record: ${file}`)
      }
      cache.set(key, { mtimeMs: st.mtimeMs, record })
      return record
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        cache.delete(key)
        return null
      }
      throw error
    }
  }

  /** 原子写：version+1 落盘，先写临时文件再 rename 到目标路径。 */
  async function writeRecord(key: SyncKey, data: unknown): Promise<SyncRecord> {
    const previous = await readRecord(key)
    const record: SyncRecord = {
      version: (previous?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      data,
    }
    await mkdir(dir, { recursive: true })
    const file = filePath(key)
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`
    await writeFile(tmp, JSON.stringify(record), 'utf8')
    await rename(tmp, file)
    const st = await stat(file)
    cache.set(key, { mtimeMs: st.mtimeMs, record })
    return record
  }

  /** 同键写入串行：排队任务基于最新落盘状态执行（前序失败也继续）。 */
  function serializeWrite<T>(key: SyncKey, task: () => Promise<T>): Promise<T> {
    const tail = writeTails.get(key) ?? Promise.resolve()
    const run = tail.then(task, task)
    writeTails.set(key, run.then(() => undefined, () => undefined))
    return run
  }

  return { readRecord, writeRecord, serializeWrite }
}

/** 发送 JSON 响应（no-store，避免浏览器缓存同步读）。 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** 读取并解析 PUT 请求体（带大小上限）。 */
async function readBodyJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > MAX_BODY_BYTES) throw new BodyError(413, 'request body too large')
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BodyError(400, 'request body is not valid JSON')
  }
}

/** 创建同步路由处理器：GET 读当前记录，PUT 乐观锁写，其余 405。 */
function createSyncHandler(store: ReturnType<typeof createSyncStore>): WebRouteLike['handler'] {
  return async (req, res): Promise<void> => {
    try {
      const url = new URL(req.url ?? '', 'http://dsh-timeline-sync.invalid')
      const key = url.searchParams.get('key')
      if (key === null || !SYNC_KEYS.includes(key as SyncKey)) {
        sendJson(res, 400, { error: `invalid sync key (allowed: ${SYNC_KEYS.join(', ')})` })
        return
      }
      const syncKey = key as SyncKey
      if (req.method === 'GET' || req.method === 'HEAD') {
        const record = await store.readRecord(syncKey)
        sendJson(res, 200, record ?? emptyRecord())
        return
      }
      if (req.method !== 'PUT') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const body = await readBodyJson(req)
      if (typeof body !== 'object' || body === null || !('data' in body)) {
        sendJson(res, 400, { error: 'body must be a JSON object with a data field' })
        return
      }
      const claimed = (body as { version?: unknown }).version
      const data = (body as { data?: unknown }).data
      // 同键串行：version 检查与写入在同一队列步内完成，防并发穿透乐观锁。
      await store.serializeWrite(syncKey, async () => {
        const current = await store.readRecord(syncKey)
        const currentVersion = current?.version ?? 0
        if (typeof claimed !== 'number' || claimed !== currentVersion) {
          // 乐观锁冲突：返回服务端当前记录，客户端据此合并重试（整份覆盖、后写赢）。
          sendJson(res, 409, current ?? emptyRecord())
          return
        }
        sendJson(res, 200, await store.writeRecord(syncKey, data))
      })
    } catch (error) {
      if (error instanceof BodyError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      const reason = error instanceof Error ? error.message : String(error)
      sendJson(res, 500, { error: reason })
    }
  }
}

/**
 * Host plugin body：注册服务端共享同步路由。
 * @param ctx - 宿主上下文。
 * @param config - 插件配置（patch 行 config），syncDir 可覆盖落盘目录。
 */
export function apply(ctx: Context, config?: SyncConfig): void {
  const dir = config?.syncDir ?? join(homedir(), '.dsh', 'state', 'dsh-timeline-sync')
  const store = createSyncStore(dir)
  try {
    const lookup = ctx as { get?: (name: string) => unknown; webServer?: WebServerLike }
    const viaGet = typeof lookup.get === 'function' ? lookup.get('webServer') : undefined
    const webServer = (viaGet ?? lookup.webServer) as WebServerLike | undefined
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
      console.warn('dsh-timeline: 未检测到 webServer 服务，服务端同步路由未注册；数据仍走浏览器 localStorage（插件其余功能不受影响）')
      return
    }
    webServer.register({ kind: 'exact', path: SYNC_ROUTE_PATH, handler: createSyncHandler(store) })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`dsh-timeline: 服务端同步路由注册失败（${reason}）；数据仍走浏览器 localStorage（插件其余功能不受影响）`)
  }
}
