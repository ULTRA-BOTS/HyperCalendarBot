/** Observe the real early rejection/return instead of hanging forever at a boundary it never reached. */
export async function awaitOperationBoundary<T>(entered: Promise<void>, operation: Promise<T>): Promise<void> {
  await Promise.race([
    entered,
    operation.then(() => {
      throw new Error('Operation settled before reaching its expected held boundary');
    }),
  ]);
}
