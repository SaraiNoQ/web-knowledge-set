import { semanticSimdBytes } from "./semantic-simd-bytes";

// Output is indexed by the original row number; every lane sums in scalar
// order and does not depend on the value in its adjacent lane.
export function createSemanticSimdScorer(enabled = true) {
  type Kernel = { memory: WebAssembly.Memory; batch: (a: number, b: number, out: number, dimensions: number, groups: number) => void };
  let exports: Kernel | undefined;
  let unavailable = !enabled;
  return (vectors: Float32Array[], pairs: number): ((left: number, right: number) => number) | undefined => {
    const n = vectors.length, dimension = vectors[0]?.length ?? 0;
    if (unavailable || n < 64 || pairs * dimension < 1_000_000) return;
    try {
      if (!exports) exports = new WebAssembly.Instance(new WebAssembly.Module(semanticSimdBytes())).exports as unknown as Kernel;
      if (!exports) return;
      const groups = Math.ceil(n / 2);
      const rhsOffset = dimension;
      const outOffset = rhsOffset + groups * 2 * dimension;
      const byteLength = (outOffset + groups * 2) * 8;
      const { memory, batch } = exports;
      if (byteLength > memory.buffer.byteLength) memory.grow(Math.ceil((byteLength - memory.buffer.byteLength) / 65536));
      const data = new Float64Array(memory.buffer);
      for (let row = 0; row < n; row++) {
        const start = rhsOffset + (row >> 1) * dimension * 2 + (row & 1);
        const vector = vectors[row]!;
        for (let axis = 0; axis < dimension; axis++) data[start + 2 * axis] = vector[axis]!;
      }
      let previous = -1;
      return (left, right) => {
        if (!unavailable && previous !== left) {
          data.set(vectors[left]!, 0);
          const group = (left + 1) >> 1;
          try {
            batch(0, (rhsOffset + group * 2 * dimension) * 8, (outOffset + group * 2) * 8, dimension, groups - group);
          } catch {
            unavailable = true;
            exports = undefined;
          }
          previous = left;
        }
        if (!unavailable) return Math.max(-1, Math.min(1, data[outOffset + right]!));
        let sum = 0;
        for (let axis = 0; axis < dimension; axis++) sum += vectors[left]![axis]! * vectors[right]![axis]!;
        return Math.max(-1, Math.min(1, sum));
      };
    } catch {
      // Missing SIMD, compile CSP, or memory exhaustion leave the JS graph path active.
      unavailable = true;
      exports = undefined;
      return;
    }
  };
}
