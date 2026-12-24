// Reproducibly generate the WebAssembly binary; no compiler dependency.
// The two SIMD lanes are two independent dot products. Each product sums
// axes in original order with f64 multiply/add, matching JavaScript exactly.
// Memory: [lhs f64 rows][interleaved rhs f64 pairs][output pairs].
export function semanticSimdBytes() {
  const u = (n: number): number[] => n < 128 ? [n] : [(n & 127) | 128, ...u(n >>> 7)];
  const name = (x: string) => [x.length, ...Array.from(x, c => c.charCodeAt(0))];
  const section = (id: number, bytes: number[]) => [id, ...u(bytes.length), ...bytes];
  const get = (i: number) => [0x20, i];
  const set = (i: number) => [0x21, i];
  const simd = (op: number) => [0xfd, ...u(op)];
  // Function (lhs:i32, rhs:i32, out:i32, dimensions:i32, groups:i32)
  // locals: group i32, axis i32, accumulated v128.
  const body = [2, 2, 0x7f, 1, 0x7b,
    0x02, 0x40, 0x03, 0x40,              // block / outer loop
    ...get(5), ...get(4), 0x4f, 0x0d, 1, // if group >= groups exit
    0x41, 0, ...set(6), ...simd(12), ...Array(16).fill(0), ...set(7),
    0x02, 0x40, 0x03, 0x40,              // block / axis loop
    ...get(6), ...get(3), 0x4f, 0x0d, 1,
    ...get(7), ...get(0), ...simd(10), 3, 0, ...get(1), ...simd(0), 4, 0,
    ...simd(242), ...simd(240), ...set(7), // f64x2.mul and f64x2.add
    ...get(0), 0x41, 8, 0x6a, ...set(0),
    ...get(1), 0x41, 16, 0x6a, ...set(1),
    ...get(6), 0x41, 1, 0x6a, ...set(6),
    0x0c, 0, 0x0b, 0x0b,
    ...get(0), ...get(3), 0x41, 8, 0x6c, 0x6b, ...set(0),
    ...get(2), ...get(7), ...simd(11), 4, 0,
    ...get(2), 0x41, 16, 0x6a, ...set(2),
    ...get(5), 0x41, 1, 0x6a, ...set(5),
    0x0c, 0, 0x0b, 0x0b, 0x0b];
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 5, ...Array(5).fill(0x7f), 0]),
    ...section(3, [1, 0]), ...section(5, [1, 1, 1, 0x80, 0x10]),
    ...section(7, [2, ...name("memory"), 2, 0, ...name("batch"), 0, 0]),
    ...section(10, [1, ...u(body.length), ...body])]);
}
