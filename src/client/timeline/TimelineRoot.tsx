/**
 * 时间轴根容器：还原原扩展的 wrapper 布局（fixed 右侧，顶部问题列表按钮 +
 * 轴条），以及三项全局交互——右缘折叠按钮（hover 时浮现）、问题列表与
 * 轴条互斥切换、上下方向键导航到上/下一个提问。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from '../locales.ts'
import { findMessageElement, type ConversationDOM } from '../shared/conversationDom.ts'
import { detectDarkTheme, observeTheme } from '../shared/theme.ts'
import { settingsStore } from '../shared/settings.ts'
import { tooltip } from '../ui/tooltip.tsx'
import { ACTIVE_COLOR_PALETTE, paletteEntryToCss } from '../shared/palette.ts'
import { removeAiCompleteAnchor, stopAiCompleteSound } from '../shared/aiCompleteReminder.ts'
import { LAYOUT } from './engine.ts'
import type { StarRecord } from './store.ts'
import { TimelineBar, type TimelineItem } from './TimelineBar.tsx'
import { QuestionListPanel } from './QuestionListPanel.tsx'
import { StarModal } from './StarModal.tsx'
import { NotepadButton, notepad } from '../notepad/NotepadPanel.tsx'
import css from './timeline.module.css'

/** 根容器 props（由 TimelineAction 传入，纯数据 + 回调）。 */
export interface TimelineRootProps {
  readonly scope: ConversationDOM
  readonly items: readonly TimelineItem[]
  readonly starred: Record<string, StarRecord>
  /** 已标记图钉的节点 key 集合。 */
  readonly pinned: ReadonlySet<string>
  /** AI 是否正在生成，用于时间轴节点的显示。 */
  readonly running: boolean
  readonly collapsed: boolean
  readonly navigateToItem: (key: string) => Promise<boolean>
  readonly onSetCollapsed: (collapsed: boolean) => void
  /** 添加收藏（弹窗确认后携带自定义标题与所属文件夹）。 */
  readonly onStar: (item: TimelineItem, title: string, folderId: string | null) => void
  /** 取消收藏。 */
  readonly onUnstar: (item: TimelineItem) => void
  /** 切换图钉标记。 */
  readonly onTogglePin: (item: TimelineItem) => void
  readonly t: TranslateNS<typeof NS>
}

/** 判断当前焦点是否落在可编辑元素上（方向键导航需要让位）。 */
function isEditableFocused(): boolean {
  const el = document.activeElement
  if (!(el instanceof HTMLElement)) return false
  return el.isContentEditable
    || el.tagName === 'INPUT'
    || el.tagName === 'TEXTAREA'
    || el.tagName === 'SELECT'
    || el.tagName === 'IFRAME'
}

/**
 * 时间轴根容器。
 * @param props - 提问节点、收藏集、折叠状态与回调。
 * @returns wrapper + 折叠按钮（portal 到 body 的 fixed 布局由外层完成）。
 */
export function TimelineRoot({ scope, items, starred, pinned, running, collapsed, navigateToItem, onSetCollapsed, onStar, onUnstar, onTogglePin, t }: TimelineRootProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [dark, setDark] = useState(() => detectDarkTheme())
  const [listOpen, setListOpen] = useState(false)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [toggleVisible, setToggleVisible] = useState(false)
  /** 折叠按钮 3s 自动隐藏定时器（原 _autoHideTimer）。 */
  const autoHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const btnHoveredRef = useRef(false)
  const wrapperHoveredRef = useRef(false)
  /** 待收藏节点（非空时显示收藏弹窗，对应原版 starInputModal.show）。 */
  const [starTarget, setStarTarget] = useState<TimelineItem | null>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey
  const pendingJump = useRef<{ key: string } | null>(null)
  const settings = useSyncExternalStore(settingsStore.subscribe, () => settingsStore.get())
  const arrowNavEnabledRef = useRef(settings.arrowKeysNavEnabled)
  arrowNavEnabledRef.current = settings.arrowKeysNavEnabled

  // 宿主展开、收起或拖动右侧栏时会调整会话视口宽度；同时测量视口底边
  // 到输入区（composer）顶边的距离，写入 --tl-rail-bottom，让时间轴列
  // 底边停在输入区上方，不再侵入输入区。
  useLayoutEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const scroll = scope.scroll
    /** 当前被观察的 composer 元素：相位切换或首次找到后变化时才重新 observe。 */
    let observedComposer: Element | null = null
    /**
     * 找输入区顶边：首选 DSH 输入条根节点的 [data-composer-overlay] 锚点——它
     * 高度为 0 但顶边就是输入区顶边（真机上 composer 槽节点是零尺寸空壳，量不
     * 到）；槽节点仅作补充候选（须尺寸有效且顶边在视口下半区）。取所有候选中
     * 顶边最靠上者；输入条下方的工具排不在候选内，底边不会沉进输入框。
     */
    const findComposer = (): Element | null => {
      const clientHeight = document.documentElement.clientHeight
      const floor = clientHeight * 0.4
      const panel = scroll.closest('[data-phase]')
      let best: Element | null = null
      let bestTop = Number.POSITIVE_INFINITY
      const consider = (el: Element | null, allowZeroSize: boolean): void => {
        if (el === null || !el.isConnected) return
        const rect = el.getBoundingClientRect()
        if (allowZeroSize
          ? rect.top <= 0 || rect.top >= clientHeight
          : rect.height <= 0 || rect.width <= 0 || rect.top < floor || rect.top >= clientHeight) return
        if (rect.top < bestTop) {
          bestTop = rect.top
          best = el
        }
      }
      consider(panel?.querySelector('[data-composer-overlay]') ?? document.querySelector('[data-composer-overlay]'), true)
      for (const scopeRoot of [panel, document] as const) {
        if (scopeRoot === null) continue
        for (const el of scopeRoot.querySelectorAll(
          '[data-slot="conversation.composer.bar"], [data-slot="conversation.composer"]',
        )) consider(el, false)
        if (best !== null) break
      }
      return best
    }
    const updateInset = (): void => {
      const rect = scroll.getBoundingClientRect()
      const { right, width } = rect
      const composer = findComposer()
      if (composer !== observedComposer) {
        observedComposer = composer
        // 锚点高度为 0 量不到变化，改观察它的父节点（输入条根，有尺寸）。
        const watch = composer?.parentElement ?? composer
        if (watch !== null) observer.observe(watch, { box: 'border-box' })
      }
      // 轴条下边界：优先按输入区顶边量（composer 变高时跟着缩）；
      // 找不到 composer 时退用滚动容器底边；都没有就不设置。
      let railBottom: number | null = null
      if (composer !== null) {
        railBottom = Math.max(0, document.documentElement.clientHeight - composer.getBoundingClientRect().top)
      } else if (width > 0) {
        railBottom = Math.max(0, document.documentElement.clientHeight - rect.bottom)
      }
      if (railBottom !== null) {
        // 保险：即使测量异常（候选缺失或宿主结构变化），也保证轴条列至少
        // 200px 可见高度，不会被负可用高度塌缩成一小截。
        railBottom = Math.min(railBottom, Math.max(0, document.documentElement.clientHeight - 332))
        root.style.setProperty('--tl-rail-bottom', `${railBottom}px`)
      }
      // 轴条列顶边：贴消息滚动容器顶边（天然在视图标签排正下方）加 8px，
      // 整列上移到不遮标签排的最高位；测量前退回 CSS 默认 120px。
      if (rect.top > 0 && rect.top < document.documentElement.clientHeight) {
        root.style.setProperty('--tl-rail-top', `${rect.top + 8}px`)
      }
      if (width === 0) return
      const inset = Math.max(0, document.documentElement.clientWidth - right)
      root.style.setProperty('--tl-conversation-inset', `${inset}px`)
    }
    const observer = new ResizeObserver(updateInset)
    observer.observe(scroll, { box: 'border-box' })
    updateInset()
    window.addEventListener('resize', updateInset)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateInset)
      root.style.removeProperty('--tl-conversation-inset')
      root.style.removeProperty('--tl-rail-bottom')
      root.style.removeProperty('--tl-rail-top')
    }
  }, [scope.scroll])

  // 主题跟随宿主（原版 syncDarkModeClass 的等价物）。
  useEffect(() => observeTheme(() => { setDark(detectDarkTheme()) }), [])

  // 点外部自动折叠：展开状态下按在根节点（轴条、≡ 问题列表与闪记按钮、收藏弹窗、
  // 右缘折叠箭头都在其内）与悬浮气泡之外时收起，避免打字或浏览别处时轴条常驻。
  useEffect(() => {
    if (collapsed) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootRef.current?.contains(target)) return
      if (target.closest('[role="tooltip"]') !== null) return
      onSetCollapsed(true)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown) }
  }, [collapsed, onSetCollapsed])

  const scrollToItem = useCallback((key: string) => {
    // Let repeated arrow presses address the intended item as the scroll runs.
    const jump = { key }
    pendingJump.current = jump
    void navigateToItem(key).then(reached => {
      if (pendingJump.current !== jump) return
      pendingJump.current = null
      if (reached) setActiveKey(key)
    })
  }, [navigateToItem])

  // 星标点击：已收藏直接取消；未收藏先弹窗输入主题（原版 toggleStarByDotId）。
  const handleToggleStar = useCallback((item: TimelineItem) => {
    if (starred[item.key] !== undefined) {
      onUnstar(item)
    } else {
      setStarTarget(item)
    }
  }, [starred, onUnstar])

  // 上下方向键导航（移植原版 onKeyDown：可编辑元素让位；无激活节点时
  // ↑ 从最后一个开始、↓ 从第一个开始；边界处保持不动）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      // 设置面板的 ↑/↓ 导航开关（原 arrowKeysNavigationEnabled）。
      if (!arrowNavEnabledRef.current) return
      if (isEditableFocused()) return
      const list = itemsRef.current
      if (list.length === 0) return

      const currentKey = pendingJump.current?.key ?? activeKeyRef.current
      const currentIndex = list.findIndex(item => item.key === currentKey)
      let target: TimelineItem | undefined
      if (currentIndex === -1) {
        target = e.key === 'ArrowUp' ? list[list.length - 1] : list[0]
      } else if (e.key === 'ArrowUp') {
        if (currentIndex - 1 < 0) return
        target = list[currentIndex - 1]
      } else {
        if (currentIndex + 1 >= list.length) return
        target = list[currentIndex + 1]
      }
      if (target !== undefined) {
        e.preventDefault()
        scrollToItem(target.key)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [scrollToItem])

  // ==== 折叠按钮显隐（移植原 setupToggleButtonHover）====

  /** 仅当消息右缘距会话区右边 < 200px 时才在 hover 时显示收起按钮。 */
  const shouldShowCollapse = useCallback((): boolean => {
    const first = itemsRef.current[0]
    if (first === undefined) return true
    const el = findMessageElement(scope.flow, first.key)
    if (el === null) return true
    const rect = el.getBoundingClientRect()
    if (rect.width === 0) return true
    return scope.scroll.getBoundingClientRect().right - rect.right < 200
  }, [scope.flow, scope.scroll])

  const clearAutoHide = useCallback(() => {
    if (autoHideTimerRef.current !== null) {
      clearTimeout(autoHideTimerRef.current)
      autoHideTimerRef.current = null
    }
  }, [])

  /** 3s 后自动隐藏（若鼠标不在按钮上，原 _autoHideTimer）。 */
  const startAutoHide = useCallback(() => {
    clearAutoHide()
    autoHideTimerRef.current = setTimeout(() => {
      autoHideTimerRef.current = null
      if (!btnHoveredRef.current) setToggleVisible(false)
    }, 3000)
  }, [clearAutoHide])

  useEffect(() => clearAutoHide, [clearAutoHide])

  const onWrapperEnter = useCallback(() => {
    wrapperHoveredRef.current = true
    if (!collapsed && shouldShowCollapse()) {
      clearAutoHide()
      setToggleVisible(true)
      startAutoHide()
    }
  }, [collapsed, shouldShowCollapse, clearAutoHide, startAutoHide])

  const onWrapperLeave = useCallback(() => {
    wrapperHoveredRef.current = false
    // 延迟 50ms，避免鼠标移向按钮时闪烁（原 mouseleave 分支）。
    setTimeout(() => {
      if (!btnHoveredRef.current) setToggleVisible(false)
    }, 50)
  }, [])

  const onToggleBtnEnter = useCallback((el: HTMLElement) => {
    btnHoveredRef.current = true
    clearAutoHide()
    tooltip.show(
      'timeline-toggle',
      el,
      collapsed ? t('collapse.expand') : t('collapse.collapse'),
      { placement: 'left', showDelay: 200 },
    )
  }, [collapsed, clearAutoHide, t])

  const onToggleBtnLeave = useCallback(() => {
    btnHoveredRef.current = false
    tooltip.hide()
    if (wrapperHoveredRef.current) {
      startAutoHide()
    } else {
      setToggleVisible(false)
    }
  }, [startAutoHide])

  // 时间轴收起时关闭闪记面板（原 timeline-manager 折叠分支行为）。
  useEffect(() => {
    if (collapsed && notepad.isOpen()) notepad.close()
  }, [collapsed])

  // 闪记开关关闭时收起面板（原 notepad-toggle 关闭分支）。
  useEffect(() => {
    if (!settings.notepadEnabled && notepad.isOpen()) notepad.close()
  }, [settings.notepadEnabled])

  // 卸载时移除完成提醒锚点并停止提示音（原 destroy 分支：removeAnchor + aiCompleteAudio.pause）。
  useEffect(() => () => {
    removeAiCompleteAnchor()
    stopAiCompleteSound()
  }, [])

  const theme = dark ? 'dark' : 'light'

  // 激活色（原 timelineActiveColors[platform] → CSS 变量注入）。
  // 仅浅色主题生效：深色下用户选色（尤其黑色）容易沉进背景，
  // 不注入、统一走样式表深色档的固定激活色。
  const activeEntry = ACTIVE_COLOR_PALETTE.find(entry => entry.id === settings.activeColorId)
  const activeColorStyle = !dark && activeEntry !== undefined
    ? { '--tl-dot-active-color': paletteEntryToCss(activeEntry) } as React.CSSProperties
    : undefined

  return (
    <div ref={rootRef} className={css.root} data-dsh-tl-theme={theme} style={activeColorStyle}>
      <div
        className={collapsed ? `${css.wrapper} ${css.wrapperCollapsed}` : css.wrapper}
        data-dsh-tl-wrapper
        data-dsh-tl-rail-visible={!collapsed && !listOpen ? '' : undefined}
        onPointerEnter={onWrapperEnter}
        onPointerLeave={onWrapperLeave}
      >
        {listOpen
          ? (
            <QuestionListPanel
              items={items}
              starred={starred}
              pinned={pinned}
              activeKey={activeKey}
              onJump={scrollToItem}
              onToggleStar={handleToggleStar}
              onTogglePin={onTogglePin}
              onClose={() => { setListOpen(false) }}
              t={t}
            />
          )
          : (
            <TimelineBar
              scope={scope}
              items={items}
              starred={starred}
              pinned={pinned}
              activeKey={activeKey}
              running={running}
              onActiveChange={setActiveKey}
              onJump={scrollToItem}
              onToggleStar={handleToggleStar}
              onTogglePin={onTogglePin}
              t={t}
            />
          )}
        {/* 问题列表按钮（原 ait-question-list-btn：位于轴条下方、闪记按钮之上） */}
        <button
          type="button"
          className={listOpen ? `${css.questionListBtn} ${css.questionListBtnActive}` : css.questionListBtn}
          title={t('list.open')}
          aria-label={t('list.open')}
          aria-pressed={listOpen}
          onPointerDown={(event) => { event.stopPropagation() }}
          onClick={() => { setListOpen(open => !open) }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
            <line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" />
          </svg>
        </button>
        {/* 闪记入口按钮（原 ait-notepad-btn：位于轴条下方，开关控制显隐） */}
        {settings.notepadEnabled ? <NotepadButton t={t} /> : null}
      </div>
      {starTarget !== null
        ? (
          <StarModal
            defaultValue={starTarget.title}
            onConfirm={({ value, folderId }) => {
              onStar(starTarget, value, folderId)
              setStarTarget(null)
            }}
            onCancel={() => { setStarTarget(null) }}
            t={t}
          />
        )
        : null}
      <button
        type="button"
        className={[
          css.toggleBtn,
          collapsed ? css.toggleBtnCollapsed : '',
          toggleVisible ? css.toggleBtnVisible : '',
        ].filter(Boolean).join(' ')}
        aria-label={collapsed ? t('collapse.expand') : t('collapse.collapse')}
        onPointerEnter={(e) => { onToggleBtnEnter(e.currentTarget) }}
        onPointerLeave={onToggleBtnLeave}
        onClick={() => {
          tooltip.hide(true)
          onSetCollapsed(!collapsed)
        }}
      >
        {collapsed
          ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          )
          : (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          )}
      </button>
    </div>
  )
}
