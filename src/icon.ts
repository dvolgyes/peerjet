import { crc32, deflateSync } from "node:zlib";

type Rgba = readonly [number, number, number, number];

interface Shape {
  color: Rgba;
  hit(x: number, y: number): boolean;
}

const box =
  (x0: number, y0: number, x1: number, y1: number, r = 0) =>
  (x: number, y: number) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const dx = Math.max(x0 + r - x, 0, x - (x1 - r));
    const dy = Math.max(y0 + r - y, 0, y - (y1 - r));
    return dx * dx + dy * dy <= r * r;
  };

const ink: Rgba = [59, 74, 90, 255];
const paper: Rgba = [255, 255, 255, 255];
const line: Rgba = [150, 160, 170, 255];

/** A printer with a sheet in its input and a printed sheet in its output, top shape first, in unit coordinates. */
const glyph: Shape[] = [
  ...[0.72, 0.78, 0.84].map((y) => ({
    color: line,
    hit: box(0.34, y, 0.66, y + 0.025),
  })),
  { color: paper, hit: box(0.28, 0.64, 0.72, 0.94, 0.015) },
  { color: ink, hit: box(0.26, 0.62, 0.74, 0.96, 0.025) },
  { color: [29, 37, 46, 255], hit: box(0.2, 0.58, 0.8, 0.65, 0.02) },
  {
    color: [76, 175, 80, 255],
    hit: (x, y) => (x - 0.8) ** 2 + (y - 0.46) ** 2 <= 0.035 ** 2,
  },
  { color: ink, hit: box(0.06, 0.34, 0.94, 0.76, 0.08) },
  { color: paper, hit: box(0.28, 0.06, 0.72, 0.4, 0.015) },
  { color: ink, hit: box(0.26, 0.04, 0.74, 0.42, 0.025) },
];

const samples = 4;

/** Render the printer glyph as straight-alpha RGBA rows. */
function render(size: number): Buffer {
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let sy = 0; sy < samples; sy++)
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          const c = glyph.find((s) => s.hit(u, v))?.color;
          if (!c) continue;
          for (let i = 0; i < 3; i++) sum[i]! += c[i]! * c[3];
          sum[3]! += c[3];
        }
      const o = (y * size + x) * 4;
      const a = sum[3]!;
      for (let i = 0; i < 3; i++) px[o + i] = a ? Math.round(sum[i]! / a) : 0;
      px[o + 3] = Math.round(a / (samples * samples));
    }
  return px;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Return a square RGBA PNG image of the printer icon with edge length `size`. */
export function iconPng(size: number): Buffer {
  const px = render(size);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++)
    px.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
