import type { MigrationUndo } from "@agentcontext/ports";

export function writeMigrationEntry<K,V>(register: MigrationUndo, map: Map<K,V>, key: K, value: V) {
  const previous = map.get(key);
  register(() => { if (previous === undefined) map.delete(key); else map.set(key,previous); });
  map.set(key,value);
}
