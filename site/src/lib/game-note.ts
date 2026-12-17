export function fitGameNote(text: string, fits: (candidate: string) => boolean) {
  if (fits(text)) return text;
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length - 1;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    if (fits(chars.slice(0, middle).join(''))) start = middle;
    else end = middle - 1;
  }
  return chars.slice(0, start).join('').trimEnd();
}
