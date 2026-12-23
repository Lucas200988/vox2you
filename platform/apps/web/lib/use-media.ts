'use client'

import { useSyncExternalStore } from 'react'

/** True while the CSS media query matches. False on the server and on the first client render. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(query)
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    },
    () => window.matchMedia(query).matches,
    () => false,
  )
}

/** Phones and tablets: the Enter key of an on-screen keyboard breaks the line instead of sending. */
export const TOUCH_QUERY = '(pointer: coarse)'
