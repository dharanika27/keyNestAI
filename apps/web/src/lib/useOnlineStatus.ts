import { useEffect, useState } from 'react'

/**
 * A proactive, best-effort "does this browser think it has a network path" signal, used only
 * to disable network-dependent sync actions and show an "offline" state before even
 * attempting a call — never to claim a sync attempt will succeed. `navigator.onLine` can be
 * true while still unable to reach the server (captive portals, DNS failures); the sync
 * coordinator's own result reasons remain the authority on whether an attempt actually failed
 * for a network reason.
 */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))

  useEffect(() => {
    function update() {
      setOnline(navigator.onLine)
    }
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  return online
}
