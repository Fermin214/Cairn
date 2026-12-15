export const artalkBaseUrl = (server: string) => server.replace(/\/(?:api\/?)?$/, '');

export function signalParts(text: string) {
  return text.split(/(《[^》\n]+》|\*\*[^*\n]+\*\*)/g).map((part, index) => ({
    text: index % 2 && part.startsWith('**') ? part.slice(2, -2) : part,
    emphasis: index % 2 === 1,
  }));
}
