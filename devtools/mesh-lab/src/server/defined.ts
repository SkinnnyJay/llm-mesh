/** Narrows a value the surrounding logic guarantees, failing loudly if that guarantee breaks. */
export function defined<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error("mesh-lab: expected a value, got none");
  }
  return value;
}
