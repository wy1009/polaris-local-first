export function parseJsonObject(input: string | undefined, label: string): Record<string, unknown> {
  const trimmed = input?.trim();
  if (!trimmed) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} 必须是 JSON 对象`);
  }

  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(`${label} 必须是 JSON 对象`);
  }

  return parsed as Record<string, unknown>;
}

export function parseHeaderOverrides(input: string | undefined): Record<string, string> {
  const parsed = parseJsonObject(input, '自定义 Header');
  return Object.fromEntries(
    Object.entries(parsed).map(([key, value]) => [key, typeof value === 'string' ? value : String(value)]),
  );
}
