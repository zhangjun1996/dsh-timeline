/**
 * 收藏夹浮层面板（命令式）：标签排「更多」菜单第一行打开文件夹树。
 * 菜单组件随菜单关闭被卸载，自己持有浮层状态会随卸载丢失（Chrome 实测点
 * 收藏夹无反应），故照 starEditModal 的模式做：单例总线 + UiHost 常挂载
 * 的 Host 组件渲染浮层。
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { NS } from '../locales.ts'
import { Bus } from '../ui/bus.ts'
import { detectDarkTheme, observeTheme } from '../shared/theme.ts'
import { DEFAULT_FOLDER_ID, starredUiStore } from './storage.ts'
import { StarredView } from './StarredView.tsx'
import css from './starred.module.css'

const openBus = new Bus<boolean>(false)

/** 命令式收藏夹浮层 API（菜单行 open，浮层自身 close）。 */
export const starredPanel = {
  open(): void {
    openBus.set(true)
  },
  close(): void {
    openBus.set(false)
  },
}

export interface StarredPanelModalHostProps {
  readonly useSessions: PropsRuntime<'shell.overlay'>['useSessions']
  readonly openSession: (sessionId: string) => void
  readonly t: TranslateNS<typeof NS>
}

/** 收藏夹浮层宿主（挂 UiHost；样式随 starred 主题容器与 fem 浮层类）。 */
export function StarredPanelModalHost({ useSessions, openSession, t }: StarredPanelModalHostProps) {
  const open = useSyncExternalStore(openBus.subscribe, () => openBus.get())
  const [dark, setDark] = useState(() => detectDarkTheme())
  useEffect(() => observeTheme(() => { setDark(detectDarkTheme()) }), [])
  // 打开时把默认收藏夹展开，用户一进来就能看见收藏去向。
  useEffect(() => {
    if (open) starredUiStore.setFolderState(DEFAULT_FOLDER_ID, true)
  }, [open])
  if (!open) return null
  return (
    <div
      className={`${css.femOverlay} ${css.femVisible}`}
      onMouseDown={() => { starredPanel.close() }}
    >
      <div
        className={css.fem}
        data-theme={dark ? 'dark' : 'light'}
        data-dsh-starred-root
        data-dsh-starred-boundary
        style={{ maxHeight: '70vh', overflow: 'auto' }}
        onMouseDown={(event) => { event.stopPropagation() }}
      >
        <div className={css.femHeader}>
          <h3>{t('view.starred')}</h3>
          <button
            type="button"
            className={css.headerBtn}
            aria-label={t('starred.closePanel')}
            onClick={() => { starredPanel.close() }}
          >
            ✕
          </button>
        </div>
        <StarredView useSessions={useSessions} openSession={openSession} t={t} />
      </div>
    </div>
  )
}
