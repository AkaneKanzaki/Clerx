import { getDocument, PDFWorker } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { LIMITS } from './core';
import { pdfPageLines, type PdfTextItem } from './pdf-text';

export async function extractPdfText(buffer: ArrayBuffer, signal: AbortSignal, progress: (page: number, total: number) => void): Promise<string> {
  if (signal.aborted) throw new DOMException('Dibatalkan', 'AbortError');
  const nativeWorker = new Worker(pdfWorkerUrl, { type: 'module' });
  // PDFWorker does not terminate an externally supplied port.
  const worker = PDFWorker.create({ port: nativeWorker });
  const task = getDocument({
    data: new Uint8Array(buffer), worker,
    disableFontFace: true, useSystemFonts: false,
    // Fail extraction errors instead of returning a partial participant roster.
    stopAtErrors: true,
    maxImageSize: 1,
    isOffscreenCanvasSupported: false,
  });
  const abort = () => { nativeWorker.terminate(); void task.destroy().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  task.onPassword = () => abort();
  try {
    const pdf = await task.promise;
    if (pdf.numPages > LIMITS.pdfPages) throw new Error(`PDF maksimal ${LIMITS.pdfPages} halaman.`);
    const pages: string[] = [];
    let characters = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      if (signal.aborted) throw new DOMException('Dibatalkan', 'AbortError');
      const page = await pdf.getPage(pageNumber);
      const text = await page.getTextContent();
      const items = text.items.filter((item): item is typeof item & PdfTextItem => 'str' in item);
      const lines = pdfPageLines(items);
      if (!lines.length) throw new Error(`PDF halaman ${pageNumber} tidak memiliki lapisan teks. PDF pindai / OCR tidak didukung; tidak ada halaman yang dilewati.`);
      const content = lines.join('\n');
      characters += content.length;
      if (characters > 2_000_000) throw new Error('Teks PDF terlalu besar. Pecah berkas terlebih dahulu.');
      pages.push(content);
      page.cleanup();
      progress(pageNumber, pdf.numPages);
    }
    return pages.join('\n');
  } catch (error) {
    if (signal.aborted) throw new DOMException('Dibatalkan', 'AbortError');
    if (error instanceof Error && /password|destroyed|terminated/i.test(error.message)) throw new Error('PDF terkunci atau tidak dapat dibaca. Gunakan PDF tanpa kata sandi.');
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    await task.destroy();
    worker.destroy();
    nativeWorker.terminate();
  }
}
