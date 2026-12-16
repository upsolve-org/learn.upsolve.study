/** Adapted from hrdkj/learnharness, codex/handwriting-contribution (48dd022).
 * See THIRD-PARTY.md. Coordinates and pressure remain in unrestricted world space. */
export interface Point { x: number; y: number; pressure: number }
export interface Stroke { tool: "pen" | "eraser"; points: Point[] }
export type Tool = Stroke["tool"] | "hand";
export const MAX_STROKES = 5_000;
export const MAX_POINTS_PER_STROKE = 20_000;
export const MAX_TOTAL_POINTS = 200_000;

export function isFinitePoint(point: Point): boolean {
  return !!point && Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.pressure);
}
export function clampPressure(pressure: number): number {
  return Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0.5;
}
export function validateStrokeHistory(history: readonly Stroke[]): void {
  if (history.length > MAX_STROKES) throw new Error(`Drawing exceeds the ${MAX_STROKES}-stroke limit.`);
  let totalPoints = 0;
  for (const stroke of history) {
    if (!stroke || (stroke.tool !== "pen" && stroke.tool !== "eraser") || !Array.isArray(stroke.points)) {
      throw new Error("Invalid drawing stroke.");
    }
    if (stroke.points.length > MAX_POINTS_PER_STROKE) {
      throw new Error(`A stroke exceeds the ${MAX_POINTS_PER_STROKE}-point limit.`);
    }
    totalPoints += stroke.points.length;
    if (totalPoints > MAX_TOTAL_POINTS) {
      throw new Error(`Drawing exceeds the ${MAX_TOTAL_POINTS}-point limit.`);
    }
    for (const point of stroke.points) {
      if (!isFinitePoint(point)) throw new Error("Drawing contains non-finite coordinates.");
    }
  }
}

export function strokeWidth(a: Point, b: Point): number {
  return 1.5 + 3 * (clampPressure(a.pressure) + clampPressure(b.pressure)) / 2;
}
function pointSegmentDistanceSquared(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return (point.x - a.x - t * dx) ** 2 + (point.y - a.y - t * dy) ** 2;
}
function segmentDistanceSquared(a: Point, b: Point, c: Point, d: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y, ex = d.x - c.x, ey = d.y - c.y;
  const determinant = dx * ey - dy * ex;
  if (determinant !== 0) {
    const t = ((c.x - a.x) * ey - (c.y - a.y) * ex) / determinant;
    const u = ((c.x - a.x) * dy - (c.y - a.y) * dx) / determinant;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(pointSegmentDistanceSquared(a, c, d), pointSegmentDistanceSquared(b, c, d),
    pointSegmentDistanceSquared(c, a, b), pointSegmentDistanceSquared(d, a, b));
}
function touchesStroke(stroke: Stroke, eraser: Stroke): boolean {
  for (let i = 0; i < stroke.points.length; i++) {
    const a = stroke.points[Math.max(0, i - 1)]!, b = stroke.points[i]!;
    const radius = 12 + strokeWidth(a, b) / 2;
    for (let j = 0; j < eraser.points.length; j++) {
      const c = eraser.points[Math.max(0, j - 1)]!, d = eraser.points[j]!;
      if (segmentDistanceSquared(a, b, c, d) <= radius * radius) return true;
    }
  }
  return false;
}
/** Keep eraser gestures in history so undo restores complete removed strokes. */
export function visibleStrokes(history: readonly Stroke[]): Stroke[] {
  let visible: Stroke[] = [];
  for (const stroke of history) {
    if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length) continue;
    const validPoints = stroke.points.every(isFinitePoint) ? stroke.points : stroke.points.filter(isFinitePoint);
    if (!validPoints.length) continue;
    const clean = validPoints === stroke.points ? stroke : { ...stroke, points: validPoints };
    if (clean.tool === "pen") visible.push(clean);
    else if (clean.tool === "eraser") visible = visible.filter(pen => !touchesStroke(pen, clean));
  }
  return visible;
}
/** History-only edits (or Undo back to the sent drawing) are not new image content. */
export function inkSignature(history: readonly Stroke[], color: string): string {
  const visible = visibleStrokes(history);
  return visible.length ? JSON.stringify([color, visible.map(stroke => stroke.points)]) : "";
}
export function paintSegment(context: CanvasRenderingContext2D, a: Point, b: Point, color: string): void {
  context.globalCompositeOperation = "source-over";
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.lineWidth = strokeWidth(a, b);
  context.beginPath();
  if (a.x === b.x && a.y === b.y) {
    context.arc(a.x, a.y, context.lineWidth / 2, 0, Math.PI * 2);
    context.fill();
  } else {
    context.moveTo(a.x, a.y); context.lineTo(b.x, b.y); context.stroke();
  }
}
export function paintInk(canvas: HTMLCanvasElement, width: number, height: number, strokes: readonly Stroke[], color: string,
  origin: { x: number; y: number } = { x: 0, y: 0 }): void {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Could not create the drawing canvas.");
  context.resetTransform();
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.setTransform(canvas.width / width, 0, 0, canvas.height / height, origin.x * canvas.width / width, origin.y * canvas.height / height);
  for (const stroke of visibleStrokes(strokes)) {
    stroke.points.forEach((point, i) => paintSegment(context, stroke.points[Math.max(0, i - 1)]!, point, color));
  }
}
