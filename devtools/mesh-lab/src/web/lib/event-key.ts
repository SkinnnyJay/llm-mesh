const keys = new WeakMap<object, number>();
let issued = 0;

/** A render key that stays with one event object however the list is ordered or trimmed. */
export function eventKey(event: object): number {
  let key = keys.get(event);
  if (key === undefined) {
    issued += 1;
    key = issued;
    keys.set(event, key);
  }
  return key;
}
