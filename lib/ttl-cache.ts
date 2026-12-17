const store = new Map<string, { at: number; value: unknown }>()

export async function ttlCached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T
  const value = await load()
  store.set(key, { at: Date.now(), value })
  return value
}

export function clearTtlCache(prefix?: string) {
  store.forEach((_, k) => { if (!prefix || k.startsWith(prefix)) store.delete(k) })
}
