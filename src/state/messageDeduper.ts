const MESSAGE_TTL_MS = 10 * 60 * 1000;

const seenMessages = new Map<string, number>();

function sweepExpired(now = Date.now()): void {
  for (const [key, expiresAt] of seenMessages.entries()) {
    if (expiresAt <= now) {
      seenMessages.delete(key);
    }
  }
}

export function hasSeenMessage(messageId: string): boolean {
  const now = Date.now();
  sweepExpired(now);

  const expiresAt = seenMessages.get(messageId);
  if (!expiresAt) {
    return false;
  }

  if (expiresAt <= now) {
    seenMessages.delete(messageId);
    return false;
  }

  return true;
}

export function rememberMessage(messageId: string): void {
  sweepExpired();
  seenMessages.set(messageId, Date.now() + MESSAGE_TTL_MS);
}

export function clearSeenMessages(): void {
  seenMessages.clear();
}
