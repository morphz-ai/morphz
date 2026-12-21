type Point = readonly [number, number];
type Curve = readonly [Point, Point, Point, Point];

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (t: number) => Math.max(0, Math.min(1, t));
const smooth = (t: number) => { const x = clamp(t); return x * x * (3 - 2 * x); };
const mix = (a: Point, b: Point, t: number): Point => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];

function split([a, b, c, d]: Curve): [Curve, Curve] {
  const ab = mix(a, b, 0.5), bc = mix(b, c, 0.5), cd = mix(c, d, 0.5);
  const abc = mix(ab, bc, 0.5), bcd = mix(bc, cd, 0.5), middle = mix(abc, bcd, 0.5);
  return [[a, ab, abc, middle], [middle, bcd, cd, d]];
}

// The approved v1 upper wing, split without changing its shape. Matching cubic
// segments let it become the exact existing M, independently of CSS path support.
const originalCurves: Curve[] = [
  [[26, 26], [22, 73], [28, 115], [56, 138]],
  [[56, 138], [75, 153], [99, 153], [119, 140]],
  [[119, 140], [103, 105], [68, 56], [26, 26]],
];
const [c0a, c0bc] = split(originalCurves[0]);
const [c0b, c0c] = split(c0bc);
const [c1a, c1bc] = split(originalCurves[1]);
const [c1b, c1c] = split(c1bc);
const [c2a, c2b] = split(originalCurves[2]);
const butterfly: Curve[] = [c0a, c0b, c0c, c1a, c1b, c1c, c2a, c2b];

// Direction A curved fluid butterfly-M left wing in the butterfly's 256-unit coordinate system.
const scalePoint = ([x, y]: Point): Point => [x * 8 / 3, y * 8 / 3];
const lineCurve = (a: Point, b: Point): Curve => [a, mix(a, b, 1 / 3), mix(a, b, 2 / 3), b];
const rawMarkCurves: Curve[] = [
  lineCurve([13, 18], [13, 34]),
  [[13, 34], [13, 43.2], [14.2, 52.6], [12.4, 60.4]],
  [[12.4, 60.4], [10.4, 69.2], [11.4, 76.6], [16.6, 80.2]],
  [[16.6, 80.2], [23.2, 84.8], [32.2, 81.4], [35.8, 73.6]],
  [[35.8, 73.6], [39.2, 66.2], [41.8, 54.4], [44.8, 45.6]],
  [[44.8, 45.6], [45.6, 43.3], [45.6, 40.7], [44.6, 38.4]],
  [[44.6, 38.4], [40.6, 29.2], [33.8, 18.2], [26.8, 12.2]],
  [[26.8, 12.2], [21.4, 7.6], [13, 10.8], [13, 18]],
];
const mark: Curve[] = rawMarkCurves.map((c) => c.map(scalePoint) as unknown as Curve);

export function butterflyWingPath(progress: number): string {
  const t = clamp(progress);
  const point = (a: Point, b: Point) => mix(a, b, t).map((n) => n.toFixed(3)).join(" ");
  return `M${point(butterfly[0][0], mark[0][0])}${butterfly.map((curve, i) =>
    `C${curve.slice(1).map((p, j) => point(p, mark[i][j + 1])).join(" ")}`,
  ).join("")}Z`;
}

export const ARRIVAL_DELAY = 350;
export const ARRIVAL_DURATION = 3200;

export type ArrivalGeometry = { x: number; y: number; size: number; hoverX: number; hoverY: number; hoverSize: number; travel: number };

export function arrivalFrame(elapsed: number, geometry: ArrivalGeometry) {
  const { x, y, size, hoverX, hoverY, hoverSize, travel } = geometry;
  const flight = clamp(elapsed / 900);
  const hover = clamp((elapsed - 900) / 650);
  const morph = smooth((elapsed - 1550) / 650);
  const landing = smooth((elapsed - 2200) / 850);
  const flying = elapsed < 900;
  const wingCycles = flying ? elapsed / 300 : 3 + (elapsed - 900) / 390;
  const flutter = elapsed < 1550 ? 1 - 0.57 * (0.5 - Math.cos(wingCycles * Math.PI * 2) / 2) : 1;
  return {
    phase: elapsed < 900 ? "flight" : elapsed < 1550 ? "hover" : elapsed < 2200 ? "morph" : elapsed < 3050 ? "landing" : "settled",
    x: flying ? hoverX + travel * Math.pow(1 - flight, 3) : lerp(hoverX, x, landing),
    y: flying ? hoverY + (1 - flight) * 20 - Math.sin(Math.PI * flight) * 30 :
      lerp(hoverY, y, landing) + (elapsed < 1550 ? Math.sin(hover * Math.PI * 2) * 2 : 0) - Math.sin(landing * Math.PI) * 18,
    size: lerp(hoverSize, size, landing),
    angle: flying ? -12 * Math.pow(1 - flight, 2) : 0,
    opacity: smooth(elapsed / 160),
    flutter: lerp(flutter, 1, smooth((elapsed - 1350) / 200)),
    morph,
    detailOpacity: 1 - smooth((elapsed - 1550) / 380),
    lowerScale: 1 - 0.65 * morph,
    path: butterflyWingPath(morph),
  };
}

export function cyanStop(color: readonly number[], progress: number): string {
  return `rgb(${[86, 208, 222].map((n, i) => Math.round(lerp(color[i], n, clamp(progress)))).join(",")})`;
}
