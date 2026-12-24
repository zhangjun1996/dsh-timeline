/**
 * 标签排「更多」菜单（conversation.session.header.views.actions）：
 * 会话头部原「收藏 / 导出」两个按钮移除后，整会话收藏与整段对话导出
 * 搬到此处（标签排收藏入口旁的下拉）。
 * 折进「更多」的其它视图行（entries）由 dsh-client-ui-entry-customization
 * 的同槽位注册负责渲染（它是 dsh-web-app 的硬依赖，恒在场），这里不重复渲染。
 * 逐功能开关（starredPanelEnabled / conversationExportEnabled）继续约束各项。
 */
import { useSyncExternalStore } from 'react'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { NS } from '../locales.ts'
import { selectCurrentSessionId } from '../shared/currentSession.ts'
import { settingsStore } from '../shared/settings.ts'
import { toast } from '../ui/toast.tsx'
import { starEditModal } from '../timeline/StarModal.tsx'
import { starredPanel } from './StarredPanelModal.tsx'
import { DEFAULT_FOLDER_ID, sessionStarKey, starredStore } from './storage.ts'

/** 注入面（activate 时由 ctx 提供）。 */
export interface SessionActionsMenuInject {
  /** 整段对话导出（ExportAction 承载选择流）。 */
  readonly exportConversation: (sessionId: string) => void
}

/** 完整 props：标签排更多菜单槽位运行时 + 注入面 + 词典。 */
export type SessionActionsMenuProps =
  PropsRuntime<'conversation.session.header.views.actions'>
  & SessionActionsMenuInject
  & PropsLocale<typeof NS>

/**
 * 标签排「更多」菜单里的会话级操作行。
 * @param props - 槽位运行时（onDismiss）+ 注入面 + 词典。
 * @returns 整会话收藏 + 整段对话导出；全部不可见时 null。
 */
export function SessionActionsMenu({ onDismiss, useSessions, exportConversation, t }:
  SessionActionsMenuProps) {
  const currentSessionId = useSessions(selectCurrentSessionId)
  const sessionById = useSessions(s => s.byId)
  const starredState = useSyncExternalStore(starredStore.subscribe, starredStore.getState)
  const settings = useSyncExternalStore(settingsStore.subscribe, settingsStore.get)

  const sessionId = currentSessionId
  const chatStarred = sessionId !== undefined && starredState.items.some(item => item.key === sessionStarKey(sessionId))
  const starVisible = settings.starredPanelEnabled && sessionId !== undefined
  const exportVisible = settings.conversationExportEnabled && sessionId !== undefined
  const viewVisible = settings.starredPanelEnabled
  if (!starVisible && !exportVisible && !viewVisible) return null

  const toggleChatStar = (): void => {
    if (sessionId === undefined) return
    const key = sessionStarKey(sessionId)
    if (chatStarred) {
      starredStore.removeStar(key)
      toast.success(t('starred.unstarred'))
      return
    }
    const row = (sessionById as Record<string, { displayTitle?: string; title?: string } | undefined>)[sessionId]
    const title = (row?.displayTitle ?? row?.title ?? '').trim()
    void starEditModal.show({
      title: t('starred.starChat'),
      defaultValue: title,
      defaultFolderId: DEFAULT_FOLDER_ID,
    }).then((result) => {
      if (result === null) return
      starredStore.addStar({
        key,
        kind: 'session',
        sessionId,
        nodeKey: '',
        title: result.value.slice(0, 100),
        timestamp: Date.now(),
        folderId: result.folderId,
      })
      toast.success(t('starred.starSuccess'))
    })
  }

  return (
    <>
      {viewVisible
        ? (
          <MenuItemButton
            onSelect={() => { onDismiss(); starredPanel.open() }}
          >
            {t('view.starred')}
          </MenuItemButton>
        )
        : null}
      {starVisible
        ? (
          <MenuItemButton
            onSelect={() => { onDismiss(); toggleChatStar() }}
          >
            {chatStarred ? t('starred.unstar') : t('starred.starChat')}
          </MenuItemButton>
        )
        : null}
      {exportVisible
        ? (
          <MenuItemButton
            onSelect={() => {
              if (sessionId !== undefined) exportConversation(sessionId)
              onDismiss()
            }}
          >
            {t('export.buttonTooltip')}
          </MenuItemButton>
        )
        : null}
    </>
  )
}
