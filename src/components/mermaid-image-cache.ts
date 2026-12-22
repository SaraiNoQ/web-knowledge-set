// Keep rendered diagrams only in this page's memory. The byte budget accounts
// for both the encoded image and the source key as UTF-16 strings.
const MAX_ENTRIES = 24;
const MAX_BYTES = 4 * 1024 * 1024;
const entries = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
let bytes = 0;
const size = (source: string, image: string) => (source.length + image.length) * 2;

export function cachedMermaidImage(source: string) {
  const image = entries.get(source);
  if (image === undefined) return;
  entries.delete(source);
  entries.set(source, image);
  return image;
}

export function getMermaidImage(source: string, render: () => Promise<string>): Promise<string> {
  const cached = cachedMermaidImage(source);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = pending.get(source);
  if (existing) return existing;
  const work = Promise.resolve().then(render).then(image => {
    const weight = size(source, image);
    if (weight <= MAX_BYTES) {
      entries.set(source, image);
      bytes += weight;
      for (const [oldSource, oldImage] of entries) {
        if (entries.size <= MAX_ENTRIES && bytes <= MAX_BYTES) break;
        entries.delete(oldSource);
        bytes -= size(oldSource, oldImage);
      }
    }
    return image;
  }).finally(() => pending.delete(source));
  pending.set(source, work);
  return work;
}
