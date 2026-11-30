function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function logFirestoreWriteFailure(
  operation: string,
  error: unknown,
  context: Record<string, unknown> = {}
): void {
  const code = isRecord(error) && typeof error.code === "string"
    ? error.code
    : "unknown";
  const message = error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === "string"
      ? error.message
      : String(error);

  console.error(
    `[firestore] ${operation} failed\n${JSON.stringify({ ...context, code, message }, null, 2)}`
  );
}

export function getFirestoreWriteErrorMessage(
  error: unknown,
  fallback: string
): string {
  if (isRecord(error) && error.code === "permission-denied") {
    return `${fallback} Permission denied — ensure the latest firestore.rules are deployed, then refresh.`;
  }
  if (isRecord(error) && error.code === "unauthenticated") {
    return `${fallback} Your session may have expired; sign in again and retry.`;
  }
  return fallback;
}
