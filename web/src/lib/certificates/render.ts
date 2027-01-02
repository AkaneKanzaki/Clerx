import templateUrl from './assets/Template.png?url';
import regularUrl from './assets/fonts/PlusJakartaSans-Regular.ttf?url';
import boldUrl from './assets/fonts/PlusJakartaSans-Bold.ttf?url';
import { FIELDS, TEMPLATE_SIZE, fitField, type Certificate } from './core';
import { deferred } from '../deferred.js';

const { width: WIDTH, height: HEIGHT } = TEMPLATE_SIZE;
const FONT_FAMILY = 'Clerx Certificate Jakarta';

export class CertificateRenderer {
  static previewCanvas(): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    return canvas;
  }
  private context: CanvasRenderingContext2D;
  private background = new Image();
  private fonts: FontFace[] = [];
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;
    const context = this.canvas.getContext('2d');
    if (!context) throw new Error('Browser tidak mendukung Canvas 2D.');
    this.context = context;
  }

  async load(): Promise<void> {
    this.fonts = [
      new FontFace(FONT_FAMILY, `url("${regularUrl}")`, { weight: '400' }),
      new FontFace(FONT_FAMILY, `url("${boldUrl}")`, { weight: '700' }),
    ];
    this.background.src = templateUrl;
    const background = this.background.decode();
    await Promise.all([background, ...this.fonts.map(font => font.load())]);
    if (this.disposed) return;
    for (const font of this.fonts) document.fonts.add(font);
  }

  private fieldLayout(row: Certificate, field: typeof FIELDS[number]) {
    const context = this.context;
    const lines = row[field.key].split('\n');
    context.font = `${field.weight} ${field.size}px "${FONT_FAMILY}"`;
    context.textAlign = 'center';
    context.textBaseline = 'alphabetic';
    const start = field.y - (lines.length - 1) * field.size * 1.3 / 2;
    let left: number = field.x, right: number = field.x, top = Infinity, bottom = -Infinity;
    for (let index = 0; index < lines.length; index++) {
      const y = start + index * field.size * 1.3;
      if (!lines[index]) {
        left = Math.min(left, field.x);
        right = Math.max(right, field.x);
        top = Math.min(top, y - field.size * 0.8);
        bottom = Math.max(bottom, y + field.size * 0.2);
        continue;
      }
      const metrics = context.measureText(lines[index]);
      left = Math.min(left, field.x - metrics.actualBoundingBoxLeft);
      right = Math.max(right, field.x + metrics.actualBoundingBoxRight);
      top = Math.min(top, y - metrics.actualBoundingBoxAscent);
      bottom = Math.max(bottom, y + metrics.actualBoundingBoxDescent);
    }
    try { return { lines, start, scale: fitField(field, { left, right, top, bottom }) }; }
    catch (error) { throw new Error(`Baris/rekaman ${row.source}: ${(error as Error).message}`); }
  }

  validate(row: Certificate): void {
    for (const field of FIELDS) this.fieldLayout(row, field);
  }

  draw(row: Certificate): void {
    if (this.disposed) throw new Error('Proses dibatalkan.');
    const context = this.context;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, WIDTH, HEIGHT);
    context.drawImage(this.background, 0, 0, WIDTH, HEIGHT);
    for (const field of FIELDS) {
      context.fillStyle = field.cover.color;
      context.fillRect(field.cover.x, field.cover.y, field.cover.width, field.cover.height);
      const { lines, start, scale } = this.fieldLayout(row, field);
      const center = (field.top + field.bottom) / 2;
      context.save();
      context.translate(field.x, center);
      context.scale(scale, scale);
      context.translate(-field.x, -center);
      context.font = `${field.weight} ${field.size}px "${FONT_FAMILY}"`;
      context.textAlign = 'center';
      context.textBaseline = 'alphabetic';
      context.fillStyle = field.color;
      for (let index = 0; index < lines.length; index++) context.fillText(lines[index], field.x, start + index * field.size * 1.3);
      context.restore();
    }
  }

  async render(row: Certificate): Promise<ArrayBuffer> {
    this.draw(row);
    const { promise, resolve, reject } = deferred<Blob>();
    this.canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Browser gagal membuat PNG.')), 'image/png');
    const blob = await promise;
    if (this.disposed) throw new Error('Proses dibatalkan.');
    return blob.arrayBuffer();
  }

  dispose(): void {
    this.disposed = true;
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.background.removeAttribute('src');
    for (const font of this.fonts) document.fonts.delete(font);
    this.fonts = [];
  }
}
