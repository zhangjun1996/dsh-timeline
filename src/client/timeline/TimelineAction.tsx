/**
 * 会话头部时间轴挂载点。时间轴开启时将时间轴根容器 portal 到 document.body，
 * 关闭时从会话头部打开提问收藏菜单。整会话收藏按钮已移到标签排「更多」菜单
 * （starred/SessionActionsMenu.tsx），此处不再渲染头部按钮。
 * 数据全部来自 useSession 的 Chat 快照（无 DOM 爬取），
 * 显隐/折叠偏好与收藏标记走会话级持久化 store。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime, PropsStore, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatNodeStore } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { NS } from '../locales.ts'
import { summarizeAssistantBlocks, summarizeBlocks } from '../shared/text.ts'
import { settingsStore } from '../shared/settings.ts'
import { useConversationDOM } from '../shared/conversationDom.ts'
import { useTurnCompletions, type TurnCompletionSources } from '../shared/turnCompletions.ts'
import { playAiCompleteSound, showAiCompleteToast } from '../shared/aiCompleteReminder.ts'
import { nodeStarKey, pendingNavigateStore, pinsStore, starredStore, type PendingNavigate } from '../starred/storage.ts'
import { toast } from '../ui/toast.tsx'
import type { createTimelineStore, StarRecord } from './store.ts'
import { TimelineRoot } from './TimelineRoot.tsx'
import { QuestionStarAction } from './QuestionStarAction.tsx'
import { questionListCache } from './questionListCache.ts'
import type { TimelineItem } from './TimelineBar.tsx'
import { findQuestionTarget, navigateToQuestion } from './navigation.ts'

/** 缓存写回防抖窗口（ms）：会话加载期间 live 清单持续变化，稳定后再写。 */
const CACHE_SAVE_DEBOUNCE_MS = 1000

/** 完整 props：会话头部动作槽位运行时 + 声明的 store + 词典。 */
export type TimelineActionProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsStore<ReturnType<typeof createTimelineStore>>
  & PropsLocale<typeof NS>
  & TurnCompletionSources
  & { readonly loadSavedQuestion: (sessionId: string, nodeKey: string, signal: AbortSignal) => Promise<boolean> }

/** 计入时间轴的用户输入节点类别（提问 + 轮中追问）。 */
const USER_KINDS = new Set(['user', 'steering'])

function useQuestionNavigation(
  sessionId: string, anchor: RefObject<HTMLElement>, chatViewPresent: boolean,
  loadSavedQuestion: TimelineActionProps['loadSavedQuestion'],
  t: TranslateNS<typeof NS>,
): (key: string) => Promise<boolean> {
  const current = useRef<{ controller: AbortController; saved?: PendingNavigate } | null>(null)

  useLayoutEffect(() => () => { current.current?.controller.abort() }, [sessionId])

  const start = useCallback(async (key: string, saved?: PendingNavigate): Promise<boolean> => {
    current.current?.controller.abort()
    const controller = new AbortController()
    current.current = { controller, saved }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    try {
      const ready = saved === undefined || findQuestionTarget(anchor.current, key) !== null
        || await loadSavedQuestion(sessionId, key, signal)
      const reached = ready && await navigateToQuestion(() => anchor.current, key, signal)
      if (saved !== undefined && !reached && !controller.signal.aborted) toast.warning(t('starred.questionUnavailable'))
      return reached
    } catch {
      if (saved !== undefined && !controller.signal.aborted) toast.warning(t('starred.questionUnavailable'))
      return false
    } finally {
      if (current.current?.controller === controller) current.current = null
      if (saved !== undefined && !controller.signal.aborted && pendingNavigateStore.get() === saved) pendingNavigateStore.set(null)
    }
  }, [anchor, sessionId, loadSavedQuestion, t])

  useEffect(() => {
    if (!chatViewPresent) return
    const navigateStored = (): void => {
      const target = pendingNavigateStore.get()
      if (target?.sessionId === sessionId && current.current?.saved !== target) void start(target.nodeKey, target)
    }
    const unsubscribe = pendingNavigateStore.subscribe(navigateStored)
    navigateStored()
    return unsubscribe
  }, [sessionId, chatViewPresent, start])

  return useCallback((key: string) => {
    if (pendingNavigateStore.get()?.sessionId === sessionId) pendingNavigateStore.set(null)
    return start(key)
  }, [sessionId, start])
}

/** 与 user/steering 节点 data 对齐的最小读取形态。 */
interface UserLikeData {
  readonly content?: readonly unknown[]
  readonly time?: number
}

interface AssistantLikeData {
  readonly blocks?: readonly unknown[]
}

function collectItems(
  order: readonly string[],
  nodes: ChatNodeStore,
  t: TranslateNS<typeof NS>,
): TimelineItem[] {
  const items: TimelineItem[] = []
  let pendingReplyIndex = -1
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || node.visibility === 'hidden') continue
    if (USER_KINDS.has(node.kind)) {
      const data = node.data as UserLikeData
      const title = summarizeBlocks(data.content ?? [])
      items.push({
        key,
        title: title !== '' ? title : t('placeholder.attachment'),
        time: data.time ?? 0,
        reply: '',
      })
      pendingReplyIndex = items.length - 1
      continue
    }
    // 宿主 Chat 视图节点 kind 是 Definition 名：助手为 assistant-step，不是 data.kind。
    if (node.kind !== 'assistant-step' || pendingReplyIndex < 0) continue
    const reply = summarizeAssistantBlocks((node.data as AssistantLikeData).blocks ?? [])
    if (reply === '') continue
    const pending = items[pendingReplyIndex]
    if (pending !== undefined) items[pendingReplyIndex] = { ...pending, reply }
    pendingReplyIndex = -1
  }
  return items
}

function sameTimelineItems(previous: readonly TimelineItem[], next: readonly TimelineItem[]): boolean {
  return previous.length === next.length && previous.every((item, index) => {
    const other = next[index]
    return item.key === other.key && item.title === other.title
      && item.time === other.time && item.reply === other.reply
  })
}

/**
 * 会话头部的时间轴入口。
 * @param props - 槽位运行时 + store + 词典。
 * @returns 时间轴挂载点；开启且有提问时渲染时间轴。
 */
export function TimelineAction({ sessionId, useChat, useSession, useStore, actions, loadSavedQuestion, completionEvents, completionChat, t }: TimelineActionProps) {
  const items = useChat(s => collectItems(s.order, s.nodes, t), sameTimelineItems)
  const running = useSession(s => s.running)
  const collapsed = useStore(s => s.collapsed)
  const scopeAnchor = useRef<HTMLSpanElement>(null)
  const scope = useConversationDOM(scopeAnchor)
  const navigateToItem = useQuestionNavigation(sessionId, scopeAnchor, scope !== null, loadSavedQuestion, t)

  // 问题清单缓存兜底：会话未加载（live 清单为空）时用缓存秒出整份清单；
  // live 一非空立即切回 live。跳转仍按需加载真实会话（navigateToItem →
  // loadSavedQuestion），缓存只做显示兜底，不替代会话加载。
  const cacheEntry = useSyncExternalStore(questionListCache.subscribe, () => questionListCache.get(sessionId))
  const effectiveItems = items.length > 0 ? items : cacheEntry?.items ?? []

  // 缓存写回：live 清单非空时防抖写入本地并同步服务端（其它设备可秒出）；
  // 卸载或切换会话时把最后快照立即写入，避免丢最后一次更新。
  const pendingSave = useRef<{ sessionId: string; items: TimelineItem[] } | null>(null)
  const flushSave = useCallback(() => {
    const pending = pendingSave.current
    if (pending === null) return
    pendingSave.current = null
    questionListCache.save(pending.sessionId, pending.items)
  }, [])
  useEffect(() => {
    if (items.length === 0) return
    // 切换会话：先冲掉上一会话的待保存快照，再登记本会话的。
    if (pendingSave.current !== null && pendingSave.current.sessionId !== sessionId) flushSave()
    pendingSave.current = { sessionId, items }
    const timer = setTimeout(flushSave, CACHE_SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [items, sessionId, flushSave])
  useEffect(() => () => { flushSave() }, [flushSave])

  const settings = useSyncExternalStore(settingsStore.subscribe, () => settingsStore.get())
  const remindersEnabled = settings.timelineEnabled && (settings.aiCompleteToastEnabled || settings.aiCompleteSoundEnabled)
  useTurnCompletions({ completionEvents, completionChat }, remindersEnabled, scopeAnchor, () => {
    const current = settingsStore.get()
    if (!current.timelineEnabled || (!current.aiCompleteToastEnabled && !current.aiCompleteSoundEnabled)) return
    if (current.aiCompleteToastEnabled) showAiCompleteToast(t('timeline.aiCompleteToast'))
    if (current.aiCompleteSoundEnabled) playAiCompleteSound()
  })

  // 收藏标记来自全局收藏存储（含文件夹归属），按会话过滤成节点映射。
  const starredState = useSyncExternalStore(starredStore.subscribe, () => starredStore.getState())
  const starred = useMemo(() => {
    const map: Record<string, StarRecord> = {}
    for (const item of starredState.items) {
      if (item.kind === 'node' && item.sessionId === sessionId) {
        map[item.nodeKey] = { title: item.title, time: item.timestamp }
      }
    }
    return map
  }, [starredState, sessionId])

  // 图钉标记（原 PinStorageManager.getByUrl 的会话过滤）。
  const pinsState = useSyncExternalStore(pinsStore.subscribe, () => pinsStore.getAll())
  const pinned = useMemo(() => {
    const set = new Set<string>()
    for (const pin of pinsState) {
      if (pin.sessionId === sessionId) set.add(pin.nodeKey)
    }
    return set
  }, [pinsState, sessionId])

  const saveQuestionStar = (item: TimelineItem, title: string, folderId: string | null): void => {
    starredStore.addStar({
      key: nodeStarKey(sessionId, item.key),
      kind: 'node',
      sessionId,
      nodeKey: item.key,
      title,
      timestamp: item.time,
      folderId,
    })
    toast.success(t('starred.starSuccess'))
  }
  const removeQuestionStar = (item: TimelineItem): void => {
    starredStore.removeStar(nodeStarKey(sessionId, item.key))
  }

  return (
    <>
      <span ref={scopeAnchor} hidden />
      {!settings.timelineEnabled && scope !== null && items.length > 0
        ? <QuestionStarAction key={sessionId} items={items} starred={starred} onStar={saveQuestionStar} onUnstar={removeQuestionStar} t={t} />
        : null}
      {settings.timelineEnabled && scope !== null && items.length > 0
        ? createPortal(
            <TimelineRoot
              key={sessionId}
              scope={scope}
              navigateToItem={navigateToItem}
              items={effectiveItems}
              starred={starred}
              pinned={pinned}
              running={running}
              collapsed={collapsed}
              onSetCollapsed={(next) => { actions.setCollapsed(next) }}
              onStar={saveQuestionStar}
              onUnstar={removeQuestionStar}
              onTogglePin={(item) => {
                pinsStore.toggle({
                  key: `${sessionId}:${item.key}`,
                  sessionId,
                  nodeKey: item.key,
                  title: item.title.slice(0, 100),
                  timestamp: Date.now(),
                })
              }}
              t={t}
            />,
            document.body,
          )
        : null}
    </>
  )
}
