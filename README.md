# Paperbench: free PDF, image, video and audio tools that run in the browser

70 tools (34 PDF, 15 image, 21 video, audio, notes and recording) with no uploads, no accounts and no limits. Everything runs on the visitor's own device, so hosting is just static files and costs nothing.

## Tools

| Group | Tools |
|---|---|
| Organize | Merge, Split, Extract pages, Remove pages, Rotate, Organize (reorder, rotate, duplicate, delete, insert blank pages, add pages from other PDFs), Print layout (2 to 16 pages per sheet, or a folded booklet in the right page order) |
| Optimize | Compress (4 levels), Black-and-white PDF (true greyscale that keeps text sharp and selectable, saves ink), Repair, OCR (make scans searchable, English) |
| Convert from PDF | PDF to Word, PDF to Excel/CSV, PDF to PowerPoint (editable text over the page, or an exact picture per slide), PDF to JPG/PNG, PDF to Text |
| Convert to PDF | Word (.docx) to PDF, Excel/CSV/ODS to PDF, JPG/PNG/WebP/GIF to PDF, PowerPoint (.pptx) to PDF (shapes, pictures, tables, charts and SmartArt, searchable), Scan to PDF (phone photos of paper: finds the page corners, straightens, removes shadows; colour, grey or black-and-white; optional searchable text) |
| Edit, sign & compare | Edit PDF (text, drawing, boxes, whiteout, highlight, ticks, images), Sign PDF (draw, type or upload, saved for reuse), Fill PDF forms, Page numbers, Header, footer & Bates numbering (six positions, {page}/{pages}/{file}/{date}, Bates numbers that continue across files), Watermark (text or image), Crop, Flatten, Edit metadata, Compare PDFs (every added, removed and changed word, highlighted side by side, with a list of changes and a PDF report) |
| Security | Protect (AES-256 password + permissions), Unlock, Redact PDF (find names, emails, phone, card, bank and ID numbers, dates, or draw boxes; redacted pages are rebuilt so nothing underneath survives, other text stays searchable, hidden details removed) |
| Images: shrink & convert | Compress (JPG/PNG/WebP, PNG colour reduction), Resize, Convert (HEIC/WebP/AVIF/GIF/BMP to JPG/PNG/WebP), Remove photo metadata (shows GPS, camera and date, strips them losslessly) |
| Images: edit | Crop (free or fixed ratios), Rotate & flip, Remove background (on-device AI), Upscale image (2× or 4× with Real-ESRGAN, on-device), Blur & hide (blur, pixelate, black box), Auto-blur faces & licence plates (found on-device; boxes can be switched off, moved or added), Social media resizer (13 presets), Watermark (text or logo, tiled), Combine (side by side, stacked, grid), Image to text (OCR) |
| Video | Compress (by quality or to a target size such as 8/16/25 MB), Convert (MP4, WebM, MOV, MKV), Trim (lossless or frame-exact), Video to GIF, Video to MP3, Remove sound, Rotate, Resize & reshape (1:1, 4:5, 9:16, 16:9), Join videos (lossless when the clips match, otherwise re-encoded to one size, optional fades), Change speed (0.25× to 4×, voices keep their pitch), Add music or voiceover (mix or replace, loop, fades, music dips when people talk; the picture is copied untouched) |
| Audio | Clean up voice (removes background noise with RNNoise, mains hum and rumble, evens out the volume; for sound files and the sound in videos, with a before/after preview), Convert (MP3, M4A, WebM/Opus, OGG, WAV), Cut audio (trim or remove a section, fades, volume, normalise), Join audio (gaps or crossfades), Make louder & even out (measures LUFS like streaming services, levels quiet and loud passages, peak limiter; for sound files and videos), Text to speech (31 languages, 10 voices, offline; type, paste or open TXT, Word or PDF; MP3/M4A/WAV and matching subtitles) |
| Images: create | QR code generator (links, text, Wi-Fi, contact cards, email, phone, SMS; colours, dot and corner shapes, logo, label; PNG, JPG or SVG; every code is test-scanned before you save it) |
| Record, notes & captions | Notetaker for hearings (typed notes stamped with the time you started typing; who is speaking, objections, exhibits, rulings and important points with one key; recesses; search; saved on the device every few seconds and picked up again after a crash; optional recording, off by default, saved every two seconds; Word, PDF and text exports with a key-moments list; an automatic transcript with the notes woven in, which can be stopped and carried on), Screen recorder (screen, screen with camera bubble, camera, or voice only; microphone and tab/system sound; pause; MP4/WebM/MP3), Transcribe (speech to TXT, SRT and VTT with OpenAI Whisper, 19 languages or auto-detect, or translate into English), Add subtitles (make captions automatically or load an SRT/VTT, edit them, burn them into the video in three styles) |

## Run it locally

Any static web server works (opening `index.html` directly from disk will not, because browsers block module scripts on `file://`):

```
cd pdf-toolkit
python3 -m http.server 8000
# open http://localhost:8000
```

## Host it for free

It is plain static files, so any of these work:

- **GitHub Pages**: push this folder to a repository, then Settings → Pages → deploy from the main branch.
- **Netlify** or **Cloudflare Pages**: drag the folder onto the dashboard, or connect the repository. No build command, publish directory is the folder itself.

## The speech model (Transcribe, automatic captions)

Transcription uses Whisper base (about 77 MB), run by Transformers.js in a web worker. The whole model is included in `vendor/models/onnx-community/whisper-base/`, so transcription works offline and nothing is fetched from anywhere else. The audio never leaves the device.

Long recordings are read and transcribed ten minutes at a time, so a hearing several hours long needs no more memory than a short one. On a typical laptop transcription takes roughly a third to the whole length of the recording.

If you choose "Detect automatically", the language is worked out from the first 30 seconds and used for the whole file. Pick the language yourself if a recording starts with music or with a different language.

**Cloudflare Pages** refuses files over 25 MiB, and four files are bigger: the Whisper decoder (`vendor/models/onnx-community/whisper-base/onnx/decoder_model_merged_quantized.onnx`, 54 MB), the ONNX Runtime build Transformers.js uses (`vendor/whisper/ort-wasm-simd-threaded.asyncify.wasm`, 27 MB) and two Supertonic weight files (`vendor/models/supertonic-3/onnx/*.onnx_data`, 42 and 44 MB). GitHub Pages and Netlify have no such limit, so the simplest fix is to host there. On Cloudflare, those three tools (Transcribe, automatic captions, Text to speech) will not work unless the files are hosted somewhere else.

## Notetaker storage

The Notetaker keeps sessions (notes, and the recording in two-second pieces) in the browser's IndexedDB on that device, and asks the browser to keep them even when space runs low. Nothing is uploaded. Clearing the site's browsing data deletes them, so download a copy after each session. If a page is opened in a private window that refuses storage, the notes are kept in memory and the page says so.

Recording in court is often forbidden without the judge's permission; the tool leaves recording off unless the person ticks that they have permission.

## How it is built

- `index.html`, `css/app.css`: page and styles.
- `js/core.js`: PDF loading (with password prompts), rendering, saving, geometry for rotated pages.
- `js/ui.js`: drop zone, sortable file list, page thumbnail grid, form controls.
- `js/app.js`: tool catalogue, `#tool-name` routing, the shared pick → options → result flow.
- `js/tools/*.js`: the tools, grouped by category.
- `vendor/`: PDF.js, pdf-lib (@cantoo fork, adds encryption), JSZip, Mammoth, SheetJS, Tesseract.js with English data; `vendor/media/` Mediabunny (video/audio via the browser's WebCodecs), its MP3 encoder and gifenc; `vendor/image/` heic2any, UPNG.js and pako; `vendor/ort/` and `vendor/models/` ONNX Runtime Web with the U²-Net-p background-removal model (4.6 MB, loaded only when that tool runs).
- `vendor/models/yunet/` YuNet face detector (233 KB, MIT, OpenCV Zoo) and `vendor/models/plates/` licence-plate detector (7.8 MB, MIT, ankandrew/open-image-models v0.5.1), run by `js/autoblur-worker.js`; `vendor/models/supertonic-3/` Supertonic 3 text to speech (126 MB in files under 50 MB; model OpenRAIL-M, which allows free use and redistribution but forbids harmful uses such as impersonation; pipeline code MIT), run by `js/tts-worker.js`.
- `vendor/models/realesrgan/` the Real-ESRGAN general x4v3 upscaling model (4.6 MB, converted to ONNX from the official release), run by `js/upscale-worker.js`; `vendor/media/rnnoise.js` RNNoise (noise removal, WebAssembly included); `vendor/diff.min.js` jsdiff (Compare PDFs).
- `vendor/image/qrcode.mjs` and `jsQR.js` (QR codes, and the scan test); `vendor/whisper/` Transformers.js and its ONNX Runtime build; `js/whisper-worker.js` runs speech recognition off the main thread.
- `index.html` holds an import map that points `mediabunny` at the vendored file; keep it if you move files around.

To add a tool, add an object `{ id, cat, icon, name, blurb, accept, setup(ctx) }` to one of the `tools` arrays. In `setup`, build options into `ctx.side`, preview into `ctx.main`, and call `ctx.action(async () => [{ name, blob }])`.

## Honest limits

- PDF to Word extracts text and headings, or places each page as a picture ("Exact look"). Complex layouts, columns and embedded images are not rebuilt as editable Word objects.
- Word to PDF supports .docx (not old .doc) and keeps headings, bold/italic, lists, tables and pictures; text boxes and multi-column layouts are simplified. Text uses the built-in PDF fonts, so non-Latin scripts (Chinese, Arabic, Cyrillic and so on) come out as `?`.
- PowerPoint to PDF reads .pptx (not old .ppt). It draws shapes, pictures, tables, the common chart types and SmartArt; shadows, glow and 3D effects are not drawn, rarer charts (radar, bubble, combos) and embedded objects are skipped and listed, and fonts that are not on the computer are replaced with close matches. PDF to PowerPoint keeps text editable, but justified text becomes left-aligned and rotated text stays part of the background picture.
- Black-and-white PDF rewrites the colours inside the file. Pages with something it cannot rewrite get a greyscale overlay instead: they view and print grey, but the colour is still in the file underneath.
- Redact PDF turns the pages you redact into images (200 dpi by default), so they are slightly larger and their text is re-added as an invisible layer using a basic font: searching and copying work for Latin text. Always check the result before sharing.
- Scan to PDF does not flatten curled or folded pages.
- Auto-blur can miss faces seen from above or smaller than about 10 pixels, and occasionally marks a hand; check the boxes before saving.
- Text to speech downloads about 130 MB the first time and needs around 400 MB of memory per worker. Chinese is not supported. Numbers and dates are read by the model; only money and percentages are spelled out, and only in English.
- Change speed and Join videos re-encode the picture (Join is lossless only when every clip has the same format and size). Add music or voiceover and Make louder decode the whole soundtrack into memory, so very long videos need a lot of memory.
- OCR recognises English only. More languages can be added by dropping other `*.traineddata` files into `vendor/tesseract/`.
- Video and audio use the browser's own encoders (WebCodecs), so they need a current Chrome, Edge, Safari 26+ or Firefox 130+, and what can be made depends on the browser: Chrome on Linux cannot encode AAC, so M4A is not offered there and MP4 files get MP3 or Opus sound instead. iPhone HEVC videos can only be read where the browser can decode HEVC (Safari; Chrome or Edge with hardware support).
- Whole files are processed in memory, so very large videos (several GB) can run out of memory on phones. AVI and WMV are not read.
- Screen recording needs a desktop browser (phones can record the camera or voice only). The camera bubble needs Chrome or Edge, and keeps updating while you work in other tabs and apps; system sound is offered by Chrome and Edge (tab sound everywhere they run, whole-system sound on Windows and ChromeOS). Recordings are held in memory until you stop, so hours-long recordings need plenty of free memory.
- Transcription runs on the processor, so it can take from a third of the recording's length to about its full length. Whisper base is good for clear English and decent for other major languages; it makes more mistakes with heavy accents, crosstalk and noisy audio. Very quiet passages are skipped.
- Background removal uses a small, fast model: excellent on clear subjects, rougher on fine hair or busy scenes.
- Upscaling is made for photos; text, logos and drawings come out smooth but can look slightly painted. It runs on the processor, so a large picture can take a few minutes, and inputs above about 4 megapixels are refused (they don't need it, and would take too long).
- Clean up voice is made for speech. It removes steady and changing background noise well, but it is not meant for music, and it cannot remove echo from a large room or another person talking.
- Compare PDFs compares the words, not the pictures or the layout, so a changed photo, colour or font is not reported. Scanned PDFs need OCR PDF first.
- Spreadsheets are read with SheetJS 0.18.5 (the last version on npm), which has known issues with deliberately malicious files. Because files are only processed in the visitor's own browser, the risk is limited to that visitor.
