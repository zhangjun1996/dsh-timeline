/**
 * 收藏夹文件夹视图：注册为 conversation.view 标签（与「对话 / 编队」同一排），
 * 点击后在主视图区展示文件夹树；侧栏内联列表（SidebarFolderSection）保持原样。
 * 显隐随 starredPanelEnabled 总开关——标签注册本身也由 index.ts 按开关装卸。
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { NS } from '../locales.ts'
import { selectCurrentSessionId } from '../shared/currentSession.ts'
import { detectDarkTheme, observeTheme } from '../shared/theme.ts'
import { settingsStore } from '../shared/settings.ts'
import { StarredFolderHeader } from './StarredFolderHeader.tsx'
import { StarredTree } from './StarredTree.tsx'
import { IS_MAC } from './platform.ts'
import css from './starred.module.css'

/** 注入面（activate 时由 ctx 提供）。 */
export interface StarredViewInject {
  /** 在主视图中打开指定会话。 */
  readonly openSession: (sessionId: string) => void
}

/** 完整 props：会话视图槽位运行时 + 注入面 + 词典。 */
/** 可复用 props：不再绑定视图槽运行时，菜单浮层面板也能直接渲染。 */
export type StarredViewProps = {
  readonly useSessions: PropsRuntime<'conversation.view'>['useSessions']
  readonly openSession: (sessionId: string) => void
  readonly t: TranslateNS<typeof NS>
}

/**
 * 主视图区的收藏夹文件夹面板。
 * @param props - 视图槽位运行时 + openSession + 词典。
 * @returns 文件夹标题栏 + 收藏树；总开关关闭时 null。
 */
export function StarredView({ useSessions, openSession, t }: StarredViewProps) {
  const [dark, setDark] = useState(() => detectDarkTheme())
  const [collapsed, setCollapsed] = useState(false)
  const currentSessionId = useSessions(selectCurrentSessionId)
  const sessionById = useSessions(s => s.byId)
  const settings = useSyncExternalStore(settingsStore.subscribe, settingsStore.get)

  useEffect(() => observeTheme(() => { setDark(detectDarkTheme()) }), [])

  const resolveSessionTitle = (sessionId: string): string | null => {
    const row = (sessionById as Record<string, { displayTitle?: string; title?: string } | undefined>)[sessionId]
    if (row === undefined) return null
    const title = (row.displayTitle ?? row.title ?? '').trim()
    return title !== '' ? title : sessionId
  }

  if (!settings.starredPanelEnabled) return null

  return (
    <div
      className={`${css.root} ${css.viewSection}`}
      data-theme={dark ? 'dark' : 'light'}
      data-folder-variant={IS_MAC ? 'mac' : 'default'}
      data-dsh-starred-root
      data-dsh-starred-boundary
    >
      <StarredFolderHeader t={t} onToggleCollapse={() => { setCollapsed(value => !value) }} />
      {collapsed
        ? null
        : (
          <StarredTree
            currentSessionId={currentSessionId}
            openSession={openSession}
            onAfterNavigate={() => { /* 视图内导航后保持展开 */ }}
            resolveSessionTitle={resolveSessionTitle}
            t={t}
          />
        )}
    </div>
  )
}
