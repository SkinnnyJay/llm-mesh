/** Narrows a value a test relies on, failing the test when it is absent. */
export function defined<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error("expected a value, got none");
  }
  return value;
}
