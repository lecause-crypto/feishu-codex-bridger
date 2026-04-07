export interface ParsedCommand {
  rawText: string;
  name: string;
  args: string[];
}

export function extractTextContent(content: string): string {
  try {
    const payload = JSON.parse(content) as { text?: string };
    return payload.text ?? '';
  } catch {
    return content;
  }
}

export function parseCommandText(text: string): ParsedCommand | null {
  const trimmed = text.trim();

  if (!trimmed.startsWith('/')) {
    return null;
  }

  const parts = trimmed.split(/\s+/);
  const name = parts[0].slice(1).toLowerCase();

  if (!name) {
    return null;
  }

  return {
    rawText: trimmed,
    name,
    args: parts.slice(1),
  };
}
