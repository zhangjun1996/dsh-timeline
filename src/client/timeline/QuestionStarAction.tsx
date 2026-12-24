import { useRef } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from '../locales.ts'
import { starEditModal } from './StarModal.tsx'
import { DEFAULT_FOLDER_ID } from '../starred/storage.ts'
import { dropdown, type DropdownItem } from '../ui/dropdown.tsx'
import type { TimelineItem } from './TimelineBar.tsx'
import type { StarRecord } from './store.ts'
import css from './timeline.module.css'

interface QuestionStarActionProps {
  readonly items: readonly TimelineItem[]
  readonly starred: Readonly<Record<string, StarRecord>>
  readonly onStar: (item: TimelineItem, title: string, folderId: string) => void
  readonly onUnstar: (item: TimelineItem) => void
  readonly t: TranslateNS<typeof NS>
}

/** Entry for saving a question while the timeline is turned off. */
export function QuestionStarAction({ items, starred, onStar, onUnstar, t }: QuestionStarActionProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const label = t('starred.starQuestion')

  const selectQuestion = (key: string): void => {
    const item = items.find(entry => entry.key === key)
    if (item === undefined) return
    trigger.current?.focus({ preventScroll: true })
    if (Object.hasOwn(starred, key)) {
      onUnstar(item)
      return
    }
    void starEditModal.show({ title: label, defaultValue: item.title, defaultFolderId: DEFAULT_FOLDER_ID }).then(result => {
      if (trigger.current === null) return
      if (result !== null) onStar(item, result.value, result.folderId)
      trigger.current.focus({ preventScroll: true })
    })
  }

  const menuItems: DropdownItem[] = items.map(item => ({
    label: item.title,
    icon: Object.hasOwn(starred, item.key)
      ? <span style={{ color: 'rgb(255, 125, 3)' }}>★</span>
      : undefined,
    onClick: () => { selectQuestion(item.key) },
  }))

  return (
    <button
      ref={trigger}
      type="button"
      className={css.headerBtn}
      aria-haspopup="menu"
      onClick={(event) => {
        // 同回复下拉：宿主 Menu 的 CSS anchor 定位在 Firefox 不完整，改用自带 JS 定位下拉。
        dropdown.show({ trigger: event.currentTarget, items: menuItems, position: 'bottom-left' })
      }}
    >
      {label}
    </button>
  )
}
