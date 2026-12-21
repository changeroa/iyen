export const validText = (value, limit = 1024) =>
  typeof value === 'string' && value.length <= limit && value.trim().length > 0;

export function readTask(value) {
  const { goal, rules, done, files } = value ?? {};
  if (!validText(goal, 2000) || !validText(rules, 2000) || !validText(done, 2000) ||
      !Array.isArray(files) || files.length < 1 || files.length > 8 ||
      !files.every((file) => typeof file === 'string' && file.length <= 240 &&
        file.split('/').every((part) => /^[A-Za-z0-9_.-]+$/.test(part) &&
          !['.', '..', '.git'].includes(part.toLowerCase()))) || new Set(files).size !== files.length) {
    throw new Error('Expected goal, rules, done (up to 2000 characters each), and 1-8 distinct checkout-relative files');
  }
  return { goal, rules, done, files };
}

export function readCompletion(value, files) {
  if (!validText(value?.summary, 3000) || !Array.isArray(value.evidence) ||
      value.evidence.length < 1 || value.evidence.length > 8) throw new Error('Invalid completion');
  const seen = new Set();
  const evidence = value.evidence.map((item) => {
    const { file, line, text } = item ?? {};
    if (!files.includes(file) || !Number.isSafeInteger(line) || line < 1 ||
        !validText(text) || /[\r\n]/.test(text)) throw new Error('Invalid citation');
    const key = `${file}:${line}`;
    if (seen.has(key)) throw new Error('Duplicate citation');
    seen.add(key);
    return { file, line, text };
  });
  return { summary: value.summary, evidence };
}
