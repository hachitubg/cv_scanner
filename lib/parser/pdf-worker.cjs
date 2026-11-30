const parentPort = { postMessage: (message) => process.send(message), once: (...args) => process.once(...args), close: () => process.disconnect() };
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { PDFParse } = require('pdf-parse');

const pdfRequire = createRequire(require.resolve('pdf-parse'));
const { createCanvas } = pdfRequire('@napi-rs/canvas');
let oversizedImage = false;
for (const method of ['warn', 'log']) {
  const original = console[method];
  console[method] = (...args) => {
    if (args.join(' ').includes('Image exceeded maximum allowed size')) oversizedImage = true;
    else original(...args);
  };
}

process.once('message', (workerData) => { (async () => {
  // Resolve the same PDF.js version as pdf-parse to avoid worker/API conflicts.
  const pdfjs = await import(pathToFileURL(pdfRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const bytes = new Uint8Array(workerData.buffer);
  const pdfRoot = path.dirname(pdfRequire.resolve('pdfjs-dist/package.json'));
  const options = { maxImageSize: 16_000_000, isEvalSupported: false, verbosity: 1,
    standardFontDataUrl: path.join(pdfRoot, 'standard_fonts').replace(/\\/g, '/') + '/',
    cMapUrl: path.join(pdfRoot, 'cmaps').replace(/\\/g, '/') + '/', cMapPacked: true };
  const parser = new PDFParse({ ...options, data: bytes.slice() });
  const loading = pdfjs.getDocument({ ...options, data: bytes.slice(), verbosity: 1, useWorkerFetch: false });
  try {
    const doc = await loading.promise;
    if (doc.numPages > 20) throw new Error('PDF_PAGE_LIMIT');
    let nativePages = [];
    try { nativePages = (await parser.getText({ pageJoiner: '' })).pages; }
    catch { /* Rendering can recover a damaged text layer. */ }
    for (let num = 1; num <= doc.numPages; num++) {
      const page = await doc.getPage(num);
      const native = nativePages.find((item) => item.num === num)?.text ?? '';
      const ops = await page.getOperatorList();
      if (oversizedImage) throw new Error('PDF_IMAGE_LIMIT');
      const imageOps = [pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageXObjectRepeat, pdfjs.OPS.paintImageMaskXObject];
      const needsOCR = (native.match(/\p{L}/gu)?.length ?? 0) < 40 || /\uFFFD/.test(native)
        || ops.fnArray.some((op) => imageOps.includes(op));
      let image;
      if (needsOCR) {
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(3, Math.sqrt(4_000_000 / (original.width * original.height)));
        const viewport = page.getViewport({ scale });
        const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
        try {
          await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
          if (oversizedImage) throw new Error('PDF_IMAGE_LIMIT');
          image = canvas.toBuffer('image/png');
        } finally { canvas.width = 1; canvas.height = 1; }
      }
      // Backpressure: keep only one rendered page pending OCR in the parent.
      const ack = new Promise((resolve) => parentPort.once('message', resolve));
      parentPort.postMessage({ type: 'page', num, native, image });
      await ack;
      page.cleanup();
    }
    parentPort.postMessage({ type: 'done' });
  } finally {
    await parser.destroy();
    await loading.destroy();
  }
})().catch((error) => {
  const code = /password/i.test(error.name + error.message) ? 'PDF_PASSWORD_REQUIRED' : error.message;
  parentPort.postMessage({ type: 'error', code });
}).finally(() => parentPort.close()); });
