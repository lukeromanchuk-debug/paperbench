// PowerPoint ⇄ PDF.
// PDF → PowerPoint writes a .pptx with JSZip: every page becomes a slide, either as one picture (exact look) or
// as a background picture with the page's text taken out and put back as editable text boxes.
// PowerPoint → PDF reads the .pptx in the browser and draws each slide on a canvas (see the second half).
import { h, L, pdfjs, openRender, baseName, canvasBlob, loadScript, fmtSize, safeText } from '../core.js';
import { choice, checkbox } from '../ui.js';
import { openPptx, loadSlide, drawSlide } from './pptx-render.js';
import { PDF } from './organize.js';

const fileSummary = files => h('ul', { class: 'file-list plain' }, files.map(f => h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size))))));
const xml = s => String(s).replace(/[^\x09\x0A\x0D\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const EMU = 12700; // per point
const emu = pt => Math.round(pt * EMU);

/* ======================= PDF → PowerPoint ======================= */
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const CT = 'application/vnd.openxmlformats-officedocument.presentationml.';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const PNS = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
const rels = list => `${HEAD}<Relationships xmlns="${PKG_REL}">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type.startsWith('http') ? type : REL + type}" Target="${target}"/>`).join('')}</Relationships>`;
const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const CLRMAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const THEME = `${HEAD}<a:theme xmlns:a="${NS_A}" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${'<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

function picXml(id, rid, x, y, w, hh) {
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Page picture ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(hh)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}
function textBoxXml(id, box) {
  const paras = box.lines.map(l => {
    const runs = l.runs.map(r => `<a:r><a:rPr lang="en-US" sz="${Math.max(100, Math.min(400000, Math.round(box.size * 100)))}"${r.bold ? ' b="1"' : ''}${r.italic ? ' i="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${r.color}"/></a:solidFill><a:latin typeface="${box.face}"/><a:cs typeface="${box.face}"/></a:rPr><a:t>${xml(r.text)}</a:t></a:r>`).join('');
    const spc = box.lines.length > 1 ? `<a:lnSpc><a:spcPts val="${Math.round(box.gap * 100)}"/></a:lnSpc>` : '';
    return `<a:p><a:pPr>${spc}</a:pPr>${runs}</a:p>`;
  }).join('');
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(box.x)}" y="${emu(box.y)}"/><a:ext cx="${emu(Math.max(4, box.w))}" cy="${emu(Math.max(4, box.h))}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody></p:sp>`;
}

/** slides: [{ image: {blob, ext, x, y, w, h}, boxes: [...], notes: string }] ; size: [wPt, hPt] */
async function buildPptx(slides, [W, H], title) {
  await loadScript('jszip.min.js', 'JSZip');
  const z = new window.JSZip();
  const n = slides.length;
  const withNotes = slides.some(s => s.notes);
  const exts = new Set(slides.map(s => s.image?.ext).filter(Boolean));
  z.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${exts.has('jpeg') ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : ''}${exts.has('png') ? '<Default Extension="png" ContentType="image/png"/>' : ''}`
    + `<Override PartName="/ppt/presentation.xml" ContentType="${CT}presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="${CT}slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="${CT}slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`
    + (withNotes ? `<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="${CT}notesMaster+xml"/><Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` : '')
    + `<Override PartName="/ppt/presProps.xml" ContentType="${CT}presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="${CT}viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="${CT}tableStyles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`
    + slides.map((s, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="${CT}slide+xml"/>${s.notes ? `<Override PartName="/ppt/notesSlides/notesSlide${i + 1}.xml" ContentType="${CT}notesSlide+xml"/>` : ''}`).join('') + '</Types>');
  z.file('_rels/.rels', rels([['rId1', 'officeDocument', 'ppt/presentation.xml'], ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'], ['rId3', 'extended-properties', 'docProps/app.xml']]));
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  z.file('docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xml(title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`);
  z.file('docProps/app.xml', `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Paperbench</Application><Slides>${n}</Slides><Notes>${slides.filter(s => s.notes).length}</Notes></Properties>`);
  // presentation
  const presRels = [['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'], ['rId2', 'theme', 'theme/theme1.xml'], ['rId3', 'presProps', 'presProps.xml'], ['rId4', 'viewProps', 'viewProps.xml'], ['rId5', 'tableStyles', 'tableStyles.xml']];
  if (withNotes) presRels.push(['rId6', 'notesMaster', 'notesMasters/notesMaster1.xml']);
  slides.forEach((s, i) => presRels.push([`rId${10 + i}`, 'slide', `slides/slide${i + 1}.xml`]));
  z.file('ppt/_rels/presentation.xml.rels', rels(presRels));
  const cx = Math.max(914400, Math.min(51206400, emu(W))), cy = Math.max(914400, Math.min(51206400, emu(H)));
  z.file('ppt/presentation.xml', `${HEAD}<p:presentation ${PNS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${withNotes ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId6"/></p:notesMasterIdLst>' : ''}<p:sldIdLst>${slides.map((s, i) => `<p:sldId id="${256 + i}" r:id="rId${10 + i}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400"><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:defaultTextStyle></p:presentation>`);
  z.file('ppt/presProps.xml', `${HEAD}<p:presentationPr ${PNS}/>`);
  z.file('ppt/viewProps.xml', `${HEAD}<p:viewPr ${PNS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`);
  z.file('ppt/tableStyles.xml', `${HEAD}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);
  z.file('ppt/theme/theme1.xml', THEME);
  z.file('ppt/slideMasters/slideMaster1.xml', `${HEAD}<p:sldMaster ${PNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}</p:spTree></p:cSld>${CLRMAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`);
  z.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'theme', '../theme/theme1.xml']]));
  z.file('ppt/slideLayouts/slideLayout1.xml', `${HEAD}<p:sldLayout ${PNS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${GRP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
  z.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]));
  if (withNotes) {
    z.file('ppt/theme/theme2.xml', THEME);
    z.file('ppt/notesMasters/notesMaster1.xml', `${HEAD}<p:notesMaster ${PNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US"/><a:t>Notes</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>${CLRMAP}<p:notesStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1200" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>`);
    z.file('ppt/notesMasters/_rels/notesMaster1.xml.rels', rels([['rId1', 'theme', '../theme/theme2.xml']]));
  }
  slides.forEach((s, i) => {
    const k = i + 1;
    const r = [['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']];
    let tree = '', id = 2;
    if (s.image) {
      r.push(['rId2', 'image', `../media/image${k}.${s.image.ext}`]);
      z.file(`ppt/media/image${k}.${s.image.ext}`, s.image.blob);
      tree += picXml(id++, 'rId2', s.image.x, s.image.y, s.image.w, s.image.h);
    }
    for (const b of s.boxes || []) tree += textBoxXml(id++, b);
    if (s.notes) r.push(['rId3', 'notesSlide', `../notesSlides/notesSlide${k}.xml`]);
    z.file(`ppt/slides/slide${k}.xml`, `${HEAD}<p:sld ${PNS}><p:cSld><p:spTree>${GRP}${tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    z.file(`ppt/slides/_rels/slide${k}.xml.rels`, rels(r));
    if (s.notes) {
      const paras = s.notes.split('\n').map(t => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${xml(t)}</a:t></a:r></a:p>`).join('');
      z.file(`ppt/notesSlides/notesSlide${k}.xml`, `${HEAD}<p:notes ${PNS}><p:cSld><p:spTree>${GRP}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`);
      z.file(`ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, rels([['rId1', 'notesMaster', '../notesMasters/notesMaster1.xml'], ['rId2', 'slide', `../slides/slide${k}.xml`]]));
    }
  });
  return z.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', compression: 'DEFLATE' });
}

/* --- reading a PDF page: picture (optionally without its text) plus the text that was taken out --- */
const hex = c => {
  if (typeof c !== 'string') return '000000';
  if (c[0] === '#') return c.length === 4 ? [...c.slice(1)].map(x => x + x).join('').toUpperCase() : c.slice(1, 7).toUpperCase();
  const m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  return m ? [m[1], m[2], m[3]].map(v => Math.round(+v).toString(16).padStart(2, '0')).join('').toUpperCase() : '000000';
};
async function readPage(src, num, { removeText }) {
  const page = await src.getPage(num);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(2.5, 2400 / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  const glyphs = [];
  if (removeText) {
    // pdf.js draws each glyph with fillText; upright text is left out of the picture and remembered instead
    const fill = g.fillText;
    g.fillText = function (ch, x, y, ...rest) {
      const m = this.getTransform();
      if (Math.abs(m.b) > 1e-3 * Math.abs(m.a) || Math.abs(m.c) > 1e-3 * Math.abs(m.d) || m.a <= 0 || m.d <= 0) return fill.call(this, ch, x, y, ...rest);
      const px = +(this.font.match(/([\d.]+)px/)?.[1] || 10), wd = this.measureText(ch).width;
      const cx = m.a * x + m.c * y + m.e, cy = m.b * x + m.d * y + m.f;
      // where the glyph sits on the canvas, generously, so it can be put back if no text box replaces it
      glyphs.push({ x: cx / scale, y: cy / scale, color: hex(this.fillStyle), font: this.font,
        box: [cx - px * m.a * 0.15, cy - px * m.d * 1.05, wd * m.a + px * m.a * 0.3, px * m.d * 1.4] });
    };
  }
  await page.render({ canvasContext: g, viewport: vp }).promise;
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str) continue;
    const t = pdfjs.Util.transform(vp1.transform, it.transform);
    const size = Math.hypot(t[2], t[3]);
    const upright = Math.abs(t[1]) < 1e-3 * size && Math.abs(t[2]) < 1e-3 * size && t[0] > 0 && t[3] < 0;
    items.push({ str: it.str, x: t[4], y: t[5], w: it.width, size: size || 10, upright, family: tc.styles[it.fontName]?.fontFamily || '' });
  }
  /** Draw back the glyphs that did not end up in a text box (text in form fields, or text pdf.js could not extract). */
  const restore = async () => {
    const left = glyphs.filter(gl => !gl.used);
    if (!left.length) return 0;
    const full = document.createElement('canvas');
    full.width = c.width; full.height = c.height;
    const fg = full.getContext('2d');
    fg.fillStyle = '#fff'; fg.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: fg, viewport: vp }).promise;
    for (const gl of left) { const [x, y, w, hh] = gl.box.map(Math.round); if (w > 0 && hh > 0) g.drawImage(full, x, y, w, hh, x, y, w, hh); }
    full.width = full.height = 0;
    return left.length;
  };
  return { canvas: c, width: vp1.width, height: vp1.height, items, glyphs, restore, done: () => page.cleanup() };
}
const faceFor = family => /mono|courier/i.test(family) ? 'Courier New' : /serif/i.test(family) && !/sans/i.test(family) ? 'Times New Roman' : 'Arial';

/** Text boxes for the text that was taken out of the picture. */
function textBoxes({ items, glyphs }) {
  // keep only text whose glyphs were removed from the picture (the rest is still visible in it)
  const used = items.filter(it => it.upright && it.str.trim()).map(it => {
    const gs = glyphs.filter(g => g.x >= it.x - 1 && g.x <= it.x + it.w + 1 && Math.abs(g.y - it.y) < it.size * 0.4);
    if (!gs.length) return null;
    for (const g of gs) g.used = true;
    const font = gs[0].font || '';
    return { ...it, color: gs[0].color, bold: /\bbold\b|\b[6-9]00\b/.test(font), italic: /\bitalic\b|\boblique\b/.test(font) };
  }).filter(Boolean);
  // lines: same baseline
  used.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of used) {
    const ln = lines.find(l => Math.abs(l.y - it.y) < Math.min(l.size, it.size) * 0.35 && Math.abs(l.size - it.size) < l.size * 0.25 && it.x >= l.end - l.size * 0.2 && it.x - l.end < l.size * 3);
    if (ln) {
      const gap = it.x - ln.end;
      const last = ln.runs[ln.runs.length - 1];
      const space = gap > it.size * 0.15 && !/\s$/.test(last.text) && !/^\s/.test(it.str) ? ' ' : '';
      if (last.color === it.color && last.bold === it.bold && last.italic === it.italic) last.text += space + it.str;
      else ln.runs.push({ text: space + it.str, color: it.color, bold: it.bold, italic: it.italic });
      ln.end = Math.max(ln.end, it.x + it.w);
    } else lines.push({ x: it.x, y: it.y, size: it.size, end: it.x + it.w, family: it.family, runs: [{ text: it.str, color: it.color, bold: it.bold, italic: it.italic }] });
  }
  for (const l of lines) l.runs.forEach((r, i) => { if (i === 0) r.text = r.text.replace(/^\s+/, ''); });
  // boxes: lines of a paragraph (same left edge and size, regular spacing)
  lines.sort((a, b) => a.y - b.y);
  const boxes = [];
  for (const l of lines) {
    const b = boxes.find(bx => {
      const last = bx.lines[bx.lines.length - 1], gap = l.y - last.y;
      return Math.abs(bx.x - l.x) < 2 && Math.abs(bx.size - l.size) < bx.size * 0.06 && gap > l.size * 0.9 && gap < l.size * 1.8 && (bx.lines.length < 2 || Math.abs(gap - bx.gap) < 1.5) && bx.face === faceFor(l.family);
    });
    if (b) { b.gap = l.y - b.lines[b.lines.length - 1].y; b.lines.push(l); b.end = Math.max(b.end, l.end); }
    else boxes.push({ x: l.x, size: l.size, gap: l.size * 1.2, lines: [l], end: l.end, face: faceFor(l.family), y0: l.y });
  }
  for (const b of boxes) {
    // PowerPoint puts the first baseline about 0.9 em below the top of a box with no insets
    // where the first baseline lands below the top of a box with no insets: with exact line spacing it is the
    // line height less the font's descent; with single spacing a little under one em
    b.y = b.y0 - (b.lines.length > 1 ? b.gap - b.size * 0.21 : b.size * 0.97);
    b.w = (b.end - b.x) * 1.08 + b.size * 0.5;
    b.h = b.lines.length > 1 ? b.gap * b.lines.length : b.size * 1.2;
  }
  return boxes;
}

const pdfToPpt = {
  id: 'pdf-to-ppt', cat: 'from', name: 'PDF to PowerPoint', blurb: 'Turn PDF pages into PowerPoint slides you can edit.',
  iconSvg: '<rect x="3" y="4" width="18" height="13" rx="1.5"/><path d="M12 17v3M8 20h8"/><path d="M9 14V8h2.5a2 2 0 0 1 0 4H9"/>',
  accept: PDF, keywords: 'pptx ppt powerpoint slides presentation keynote convert editable deck',
  async setup(ctx) {
    const f = ctx.files[0];
    let mode = 'text';
    ctx.main.append(fileSummary([f]));
    ctx.side.append(choice('ppt-mode', [
      { value: 'text', label: 'Editable text', desc: 'Text becomes text boxes you can edit. Pictures, drawings and backgrounds stay as they are behind it.' },
      { value: 'picture', label: 'Exact look', desc: 'Each page is one picture, so it looks identical. The page text goes into the speaker notes.' },
    ], mode, v => (mode = v)));
    ctx.setReady(true);
    ctx.action(async () => {
      const src = await openRender(f);
      if (!src) return null;
      const n = src.numPages;
      const slides = [];
      let size = null, words = 0;
      try {
        for (let i = 1; i <= n; i++) {
          if (!ctx.alive()) return null;
          ctx.progress(`Page ${i} of ${n}`, (i - 1) / n);
          const pg = await readPage(src, i, { removeText: mode === 'text' });
          const boxes = mode === 'text' ? textBoxes(pg) : [];
          if (mode === 'text') await pg.restore();
          pg.done();
          size ||= [pg.width, pg.height];
          // pages of another shape are fitted inside the slide, centred
          const k = Math.min(size[0] / pg.width, size[1] / pg.height);
          const w = pg.width * k, hh = pg.height * k, x = (size[0] - w) / 2, y = (size[1] - hh) / 2;
          const blob = await canvasBlob(pg.canvas, 'image/jpeg', 0.9);
          pg.canvas.width = pg.canvas.height = 0;
          const slide = { image: { blob, ext: 'jpeg', x, y, w, h: hh } };
          if (mode === 'text') {
            slide.boxes = boxes.map(b => ({ ...b, x: x + b.x * k, y: y + b.y * k, w: b.w * k, h: b.h * k, size: b.size * k, gap: b.gap * k }));
            words += slide.boxes.reduce((s, b) => s + b.lines.length, 0);
          } else {
            const lines = [];
            for (const it of pg.items.slice().sort((a, b) => a.y - b.y || a.x - b.x)) {
              const l = lines[lines.length - 1];
              if (l && Math.abs(l.y - it.y) < it.size * 0.5) l.t += (/\s$/.test(l.t) || /^\s/.test(it.str) ? '' : ' ') + it.str; else lines.push({ y: it.y, t: it.str });
            }
            slide.notes = lines.map(l => l.t.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
            words += slide.notes ? 1 : 0;
          }
          slides.push(slide);
        }
      } finally { src.destroy(); }
      ctx.progress('Writing presentation', 1);
      const blob = await buildPptx(slides, size, baseName(f.name));
      return {
        files: [{ name: baseName(f.name) + '.pptx', blob }],
        note: !words ? 'No selectable text was found, so the slides are pictures only. If this is a scan, run OCR PDF first to make the text editable.' : null,
      };
    }, 'Convert to PowerPoint');
  },
};

/* ---------------- PowerPoint → PDF ---------------- */
const QUALITY = { standard: { dpi: 150, q: 0.88 }, high: { dpi: 220, q: 0.92 } };
const SKIP_WORDS = { chart: 'charts', SmartArt: 'SmartArt graphics', ink: 'ink drawings', object: 'embedded objects', picture: 'some pictures in formats browsers can’t show' };

async function renderSlide(pkg, s, dpi) {
  const k = Math.min(dpi / 72, 6000 / Math.max(pkg.W, pkg.H));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(pkg.W * k)); c.height = Math.max(1, Math.round(pkg.H * k));
  const info = await drawSlide(pkg, s, c.getContext('2d'), k);
  return { canvas: c, info, k };
}

const pptToPdf = {
  id: 'ppt-to-pdf', cat: 'to', name: 'PowerPoint to PDF', blurb: 'Turn PowerPoint slides into a PDF anyone can open.',
  iconSvg: '<rect x="3" y="4" width="18" height="13" rx="1.5"/><path d="M12 17v3M8 20h8"/><path d="M9 14V8h2.5a2 2 0 0 1 0 4H9"/><path d="M15.5 8.5l2 1.5-2 1.5"/>',
  accept: '.pptx,.ppsx,.potx,.pptm,.ppt', pickLabel: 'Choose a PowerPoint file', keywords: 'pptx ppt powerpoint slides presentation deck keynote convert export',
  async setup(ctx) {
    const f = ctx.files[0];
    await loadScript('jszip.min.js', 'JSZip');
    let pkg;
    try { pkg = await openPptx(f); } catch (e) {
      throw new Error(/\.ppt$/i.test(f.name) ? 'Old .ppt files can’t be read here. Open it in PowerPoint and save it as .pptx first.' : e.message);
    }
    if (!pkg.slides.length) throw new Error('This presentation has no slides.');
    let quality = 'standard', hidden = false;
    const slides = [];
    for (let i = 0; i < pkg.slides.length; i++) slides.push(await loadSlide(pkg, i));
    const nHidden = slides.filter(s => s.hidden).length;
    const grid = h('div', { class: 'page-grid slide-grid' });
    ctx.main.append(fileSummary([f]), grid);
    ctx.side.append(
      choice('ppt-quality', [
        { value: 'standard', label: 'Standard', desc: 'Sharp on screen and in print, with a moderate file size.' },
        { value: 'high', label: 'High quality', desc: 'Extra-sharp pictures and text for large prints. Bigger file.' },
      ], quality, v => (quality = v)),
      nHidden ? checkbox(`Include ${nHidden} hidden slide${nHidden > 1 ? 's' : ''}`, hidden, v => { hidden = v; grid.classList.toggle('show-hidden', v); }) : '',
      h('p', { class: 'muted' }, 'Text stays searchable and selectable in the PDF. Fonts your computer doesn’t have are swapped for close matches. Old .ppt files must be saved as .pptx first.'));
    ctx.setReady(true);
    // thumbnails, one at a time
    const aspect = `${pkg.W} / ${pkg.H}`;
    const cards = slides.map((s, i) => {
      const box = h('div', { class: 'pg-canvas' });
      const card = h('div', { class: 'pg' + (s.hidden ? ' slide-hidden' : '') },
        h('div', { class: 'pg-frame', style: { aspectRatio: aspect } }, box),
        h('div', { class: 'pg-foot' }, h('span', { class: 'pg-num' }, s.hidden ? `${i + 1} · hidden` : String(i + 1))));
      grid.append(card);
      return box;
    });
    (async () => {
      for (const [i, s] of slides.entries()) {
        if (!ctx.alive()) return;
        try { const { canvas } = await renderSlide(pkg, s, 180 * 72 / Math.max(pkg.W, pkg.H) * 1.5); cards[i].append(canvas); } catch (e) { console.warn(e); }
      }
    })();
    ctx.action(async () => {
      const { dpi, q } = QUALITY[quality];
      const doc = await L.PDFDocument.create();
      doc.setTitle(baseName(f.name));
      const font = await doc.embedFont(L.StandardFonts.Helvetica);
      const skipped = new Set();
      const todo = slides.filter(s => hidden || !s.hidden);
      for (const [n, s] of todo.entries()) {
        if (!ctx.alive()) return null;
        ctx.progress(`Slide ${n + 1} of ${todo.length}`, n / todo.length);
        const { canvas, info, k } = await renderSlide(pkg, s, dpi);
        info.skipped.forEach(x => skipped.add(x));
        const img = await doc.embedJpg(await (await canvasBlob(canvas, 'image/jpeg', q)).arrayBuffer());
        canvas.width = canvas.height = 0;
        const page = doc.addPage([pkg.W, pkg.H]);
        page.drawImage(img, { x: 0, y: 0, width: pkg.W, height: pkg.H });
        // invisible text, so the PDF can be searched and copied from
        for (const ln of info.text) {
          const m = ln.m;
          if (Math.abs(m.b) > 1e-3 * Math.abs(m.a) || Math.abs(m.c) > 1e-3 * Math.abs(m.d) || m.a <= 0 || m.d <= 0) continue;
          const t = safeText(font, ln.text).trim();
          if (!t) continue;
          const x0 = (m.a * ln.x0 + m.c * ln.y + m.e) / k, x1 = (m.a * ln.x1 + m.c * ln.y + m.e) / k, y = (m.b * ln.x0 + m.d * ln.y + m.f) / k;
          const hgt = ln.size * m.d / k, unit = font.widthOfTextAtSize(t, 1);
          if (!unit || x1 <= x0) continue;
          const size = Math.max(1, Math.min(hgt * 1.3, (x1 - x0) / unit));
          page.drawText(t, { x: x0, y: pkg.H - y, size, font, opacity: 0 });
        }
      }
      const blob = new Blob([await doc.save()], { type: 'application/pdf' });
      const miss = [...skipped].map(x => SKIP_WORDS[x] || x);
      return {
        files: [{ name: baseName(f.name) + '.pdf', blob }],
        note: miss.length ? `Some content couldn’t be drawn and was left out: ${miss.join(', ')}.` : null,
      };
    }, 'Convert to PDF');
  },
};

export const css = `
.slide-grid { grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); margin-top: 16px }
.slide-grid .pg-canvas canvas { max-width: 94%; max-height: 94%; box-shadow: 0 1px 4px rgb(0 0 0 / .2); background: #fff }
.slide-grid .slide-hidden { opacity: .45 }
.slide-grid.show-hidden .slide-hidden { opacity: 1 }
`;
export const tools = [pdfToPpt, pptToPdf];
export { buildPptx };
