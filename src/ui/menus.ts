import { useEffect } from 'react'

const GAP = 4, EDGE = 8

/**
 * Where an open menu goes in the window: below its button, or above when it doesn't fit below and there is more room
 * there; never taller than that room (it scrolls instead), never off the sides. `list.left` is where it was laid out.
 */
export function menuPlace(anchor: { top: number; bottom: number }, list: { left: number; height: number; width?: number }, view: { width: number; height: number }) {
  const below = view.height - anchor.bottom - GAP - EDGE
  const above = anchor.top - GAP - EDGE
  const up = list.height > below && above > below
  const room = Math.max(0, up ? above : below)
  const top = up ? Math.max(EDGE, anchor.top - GAP - Math.min(list.height, room)) : anchor.bottom + GAP
  const left = Math.max(EDGE, Math.min(list.left, view.width - EDGE - (list.width ?? 0)))
  return { top, left, maxHeight: room }
}

/** Puts an open menu's list in the window (fixed), so the scrolling panel it sits in can't clip or stretch it. */
function place(d: HTMLDetailsElement) {
  const list = d.querySelector<HTMLElement>(':scope > .menuList')
  const button = d.querySelector('summary')
  if (!list || !button) return
  if (!d.open) { for (const k of ['position', 'top', 'left', 'right', 'bottom', 'maxHeight', 'overflowY'] as const) list.style[k] = ''; return }
  const a = button.getBoundingClientRect(), l = list.getBoundingClientRect()
  const own = parseFloat(getComputedStyle(list).maxHeight) // a cap from the stylesheet, if any ('none' gives NaN)
  const p = menuPlace(a, { left: l.left, height: list.scrollHeight || l.height, width: l.width }, { width: window.innerWidth, height: window.innerHeight })
  const maxHeight = Number.isFinite(own) && own > 0 ? Math.min(own, p.maxHeight) : p.maxHeight
  Object.assign(list.style, { position: 'fixed', top: `${p.top}px`, left: `${p.left}px`, right: 'auto', bottom: 'auto', maxHeight: `${maxHeight}px`, overflowY: 'auto' })
}

/**
 * The dropdowns built on <details class="menu"> (the ☰ menu, a sidebar row's ⋯, variables help, request as code)
 * only close from their own button. This closes them the way people expect: a click anywhere outside, Escape
 * (focus goes back to the menu's button), the window losing focus, a scroll or a resize. Opening one menu closes any
 * other. An open menu is placed in the window (`place`).
 */
export function useMenuDismiss() {
  useEffect(() => {
    const open = () => [...document.querySelectorAll<HTMLDetailsElement>('details.menu[open]')]
    const outside = (e: Event) => {
      const t = e.target as Node | null
      open().forEach((d) => { if (!t || !d.contains(t)) d.open = false })
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const list = open(); if (!list.length) return
      const focusIn = list.find((d) => d.contains(document.activeElement))
      list.forEach((d) => { d.open = false })
      e.preventDefault()
      ;(focusIn ?? list[list.length - 1]).querySelector('summary')?.focus()
    }
    const blur = () => open().forEach((d) => { d.open = false })
    // 'toggle' doesn't bubble, so listen while capturing.
    const toggled = (e: Event) => { const d = e.target; if (d instanceof HTMLDetailsElement && d.classList.contains('menu')) place(d) }
    // A placed menu would float away from its row, so scrolling (anywhere but inside a menu) or resizing closes it.
    const scrolled = (e: Event) => {
      const t = e.target
      if (t instanceof Element && t.closest('.menuList')) return
      open().forEach((d) => { if (t === document || (t instanceof Node && t.contains(d))) d.open = false })
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', key)
    document.addEventListener('toggle', toggled, true)
    document.addEventListener('scroll', scrolled, true)
    window.addEventListener('blur', blur)
    window.addEventListener('resize', blur)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', key)
      document.removeEventListener('toggle', toggled, true)
      document.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('blur', blur)
      window.removeEventListener('resize', blur)
    }
  }, [])
}
