# CV extraction

## Libraries and decision

The existing Node.js stack is retained, with corrected integration:

- PDF text and page rendering: https://github.com/mehmet-kozan/pdf-parse
- DOCX raw text: https://github.com/mwilliamson/mammoth.js
- English/Vietnamese OCR: https://github.com/naptha/tesseract.js

PDF rendering must use the same PDF.js version as text extraction. Mixing the
direct pdfjs-dist package with pdf-parse reproduced a worker/API version mismatch.
Text uses PDFParse; page inspection/rendering resolves its own PDF.js and native
canvas dependency versions. These operations run in a disposable child process.

Docling (https://github.com/docling-project/docling) was also considered for
advanced layout recognition. It is not integrated: it requires a separate Python
runtime and model deployment, and needs comparison against actual problem CVs
before replacing the current pipeline.

## Pipeline

1. Extract native text per PDF page, without synthetic page-number markers.
2. Pages with fewer than 40 letters or excessive broken characters need OCR.
3. Pages containing image drawing operations also need OCR regardless of image resolution.
   Render at scale up to 3, capped at 4 million pixels per page.
4. Recognize English and Vietnamese with automatic page segmentation.
5. Preserve native metadata on OCRed pages and insert recognized pages in original order.
6. If native extraction fails, attempt rendering/OCR of the document.
7. Normalize text, then use the existing field parser or optional Gemini scan.

Image detection uses drawing operations rather than extracting/encoding original
bitmaps, so a small image enlarged on the page is not missed. Native image decode
is capped at 16 million pixels per image; files exceeding that cap are rejected
instead of returning partial content. The scan response includes a signed
receipt containing the transcript, user, file-content hash and one-hour expiry.
Saving reuses a valid receipt rather than repeating OCR. Modified files or invalid
receipts fall back to extraction. HR/project validation precedes file writes;
CVFile and Candidate are created in a transaction, with file cleanup on failure.

There is no three-page truncation. Rendering is sequential. OCR jobs share a
serialized worker queue; a failed worker is discarded so later jobs can recover.
The queue admits one document at a time with at most three waiting documents.
Waiting expires after 30 seconds; execution expires after 120 seconds and aborts
the OCR worker and PDF renderer. Overload returns HTTP 429; timeout returns 504.
The deadline covers PDF initialization, metadata, native text, image inspection,
rendering and OCR. The disposable PDF process uses a 256 MiB V8 heap limit; this
is not a total OS memory cap on native allocations. Timeout terminates the child
process. Only one rendered page is held pending recognition at a time.
Local PDF extraction rejects documents over 20 pages explicitly (422), before
extracting page text. These bounds apply per application process. Image recognition
and PDF OCR share the same queue; AI Scan uses its separate Gemini timeout.
Empty documents and password-protected PDFs return explicit scan errors.
Candidate upload extracts before writing the file, preventing orphan files when
extraction fails.

DOCX uses Mammoth raw-text extraction. TXT accepts UTF-8 and BOM-marked UTF-16.
Image uploads use the same OCR queue.

## Verification

Run `npm run test:parser` for fast regression tests.
Run `npm test` to include security regression tests. For HTTP integration tests,
start the local production build on an unused port, set `CV_TEST_HTTP_URL` to
`http://localhost:<port>` and run `npm run test:http`. This requires a seeded local
database. Tests create and remove synthetic CV records and files; never target
production. All email tests mock database operations and do not send email.
Enable real OCR integration tests with `CV_TEST_OCR=1 npm run test:parser` on Linux
or `$env:CV_TEST_OCR='1'; npm run test:parser` in PowerShell.

Tests generate synthetic PDFs and images; no candidate data is included.
Integration coverage includes a scanned fourth page after three native pages and
simultaneous image uploads. Tesseract requires cached eng/vie traineddata or
network access to download its language models on first use. Production needs
writable language-cache storage and sufficient request timeouts for long scans.

## Known limits

OCR is not guaranteed accurate for blurred scans, unusual fonts, handwriting or
complex multi-column layouts. Small logos can also trigger OCR, increasing scan
time. DOCX embedded
images are not OCRed. Legacy .doc is not supported. Long PDFs can take substantial
CPU time; this remains an HTTP pipeline, not a persistent background job queue.
AI Scan now sends the original PDF or supported image to Gemini alongside a
structured extraction prompt, so the model can interpret columns and visual
context. DOCX and TXT use extracted text. The response is schema-validated, and
AI results are not merged with potentially incorrect heuristic field guesses.
Source is only populated from an explicit source label; inferred job titles are
marked with a review warning. Gemini calls require the user's configured key
and model, and have a 120-second request timeout.
AI extraction requires a STOP completion reason. Truncated/blocked responses are
rejected even if the returned JSON is valid. Basic experience date ranges are
calculated only inside the experience section; explicit experience totals remain
supported. Education dates are not counted as employment.

Validate against representative Vietnamese/English CVs before making accuracy
claims. A user-provided four-page scanned TopCV sample reproduced missing school,
missing source and branding mistaken for a job title. The local parser was
checked against that document. Its private contents are not committed as test
fixtures. Tests cover an anonymized equivalent and mocked Gemini requests;
mocked API responses do not establish real-model extraction accuracy.
