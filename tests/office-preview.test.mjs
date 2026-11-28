import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';

import {
  classifyOfficeFile,
  columnIndexToLetters,
  createOfficePdfConverter,
  detectLibreOffice,
  inspectDocxFile,
  isOfficeFile,
  listWorkspaceOfficeFiles,
  MAX_ZIP_ENTRY_UNCOMPRESSED,
  parseDelimitedBuffer,
  parseSpreadsheetFile,
  parseXlsxBuffer,
  readFileChunkBase64,
  readZipEntries,
  resolveWorkspaceScopedFilePath,
  statOfficeFile
} from '../lib/office-preview.mjs';
import { startSidecarWebUi } from '../lib/sidecar-ui.mjs';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries, { overrideUncompressedSize } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
    const nameBuf = Buffer.from(item.name, 'utf8');
    const compress = item.compress !== false;
    const payload = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);
    const declSize = overrideUncompressedSize?.[item.name] ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(declSize >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, payload);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function buildSampleXlsx() {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="0"/>
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Details" sheetId="2" r:id="rId2" state="hidden"/>
  </sheets>
</workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`;
  const sstXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>项目名称</t></si>
  <si><r><t>金额</t></r><r><t>(元)</t></r><rPh sb="0" eb="1"><t>jin</t></rPh></si>
  <si><t>日期</t></si>
  <si><t>增长率</t></si>
  <si><t>Alpha &amp; Beta</t></si>
</sst>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
  </numFmts>
  <cellXfs count="4">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
    <xf numFmtId="10"/>
    <xf numFmtId="3"/>
  </cellXfs>
</styleSheet>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" xSplit="1"/></sheetView></sheetViews>
  <cols><col min="1" max="1" width="24"/></cols>
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>4</v></c>
      <c r="B2" s="3"><f>1000+250</f><v>1250</v></c>
      <c r="C2" s="1"><v>45658</v></c>
      <c r="D2" s="2"><v>0.256</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>Merged Row</t></is></c>
      <c r="B3" t="b"><v>1</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells>
</worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Second Sheet</t></is></c></row>
  </sheetData>
</worksheet>`;
  return buildZip([
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: relsXml },
    { name: 'xl/sharedStrings.xml', data: sstXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2Xml }
  ]);
}

function buildSampleDocx() {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'
    },
    {
      name: 'word/document.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Office Preview</w:t></w:r></w:p></w:body></w:document>'
    }
  ]);
}

test('classifyOfficeFile and columnIndexToLetters cover all Office extensions', () => {
  assert.equal(isOfficeFile('file:///tmp/report.xlsx?x=1#A1'), true);
  assert.equal(isOfficeFile('/tmp/legacy.doc'), true);
  assert.equal(isOfficeFile('/tmp/readme.md'), false);

  const xlsxMeta = classifyOfficeFile('/tmp/a.xlsx');
  assert.equal(xlsxMeta.kind, 'spreadsheet');
  assert.equal(xlsxMeta.nativeSupported, true);
  assert.equal(xlsxMeta.requiresLibreOffice, false);

  const xlsMeta = classifyOfficeFile('/tmp/old.xls');
  assert.equal(xlsMeta.kind, 'spreadsheet');
  assert.equal(xlsMeta.requiresLibreOffice, true);

  const docMeta = classifyOfficeFile('/tmp/old.doc');
  assert.equal(docMeta.kind, 'document');
  assert.equal(docMeta.requiresLibreOffice, true);

  assert.equal(columnIndexToLetters(0), 'A');
  assert.equal(columnIndexToLetters(25), 'Z');
  assert.equal(columnIndexToLetters(26), 'AA');
});

test('parseXlsxBuffer decodes multi-sheet, shared strings, formulas, merges, dates, and search', () => {
  const xlsx = buildSampleXlsx();
  const s1 = parseXlsxBuffer(xlsx, { sheetIndex: 0 });
  assert.equal(s1.sheets.length, 2);
  assert.equal(s1.sheets[1].hidden, true);
  assert.equal(s1.activeSheetName, 'Summary');
  assert.equal(s1.frozenRows, 1);
  assert.equal(s1.frozenCols, 1);
  assert.ok(s1.colWidths[0] >= 180);
  assert.deepEqual(s1.merges, [{ sr: 2, sc: 0, er: 2, ec: 1 }]);

  assert.equal(s1.rows[0].cells[0].v, '项目名称');
  assert.equal(s1.rows[0].cells[1].v, '金额(元)');
  assert.equal(s1.rows[1].cells[0].v, 'Alpha & Beta');
  assert.equal(s1.rows[1].cells[1].v, '1,250');
  assert.equal(s1.rows[1].cells[1].f, '1000+250');
  assert.equal(s1.rows[1].cells[2].t, 'date');
  assert.equal(s1.rows[1].cells[2].v, '2025-01-01');
  assert.equal(s1.rows[1].cells[3].v, '25.60%');

  const searched = parseXlsxBuffer(xlsx, { sheetIndex: 0, query: 'Alpha' });
  assert.equal(searched.matchedRows, 1);
  assert.equal(searched.rows[0].index, 1);

  const s2 = parseXlsxBuffer(xlsx, { sheetIndex: 1 });
  assert.equal(s2.activeSheetName, 'Details');
  assert.equal(s2.rows[0].cells[0].v, 'Second Sheet');
});

test('parseDelimitedBuffer handles BOM, semicolon delimiter, quoted newlines, and escaping', () => {
  const csv = '\uFEFF"Name";"Notes"\r\n"Alice";"Line 1\n""Quoted"""\r\n"Bob";"123"';
  const parsed = parseDelimitedBuffer(Buffer.from(csv, 'utf8'), { ext: '.csv' });
  assert.equal(parsed.delimiter, ';');
  assert.equal(parsed.totalRows, 3);
  assert.equal(parsed.rows[1].cells[1].v, 'Line 1\n"Quoted"');
  assert.equal(parsed.rows[2].cells[1].t, 'number');

  const tsv = 'A\tB\n1\t2';
  const parsedTsv = parseDelimitedBuffer(Buffer.from(tsv, 'utf8'), { ext: '.tsv' });
  assert.equal(parsedTsv.format, 'tsv');
  assert.equal(parsedTsv.rows[1].cells[1].v, '2');
});

test('readZipEntries blocks Zip Bomb and path traversal entries', () => {
  const traversal = buildZip([{ name: '../evil.txt', data: 'bad' }]);
  assert.throws(() => readZipEntries(traversal), /不安全路径/);

  const zipBomb = buildZip(
    [{ name: 'xl/workbook.xml', data: 'ok' }],
    { overrideUncompressedSize: { 'xl/workbook.xml': MAX_ZIP_ENTRY_UNCOMPRESSED + 1024 } }
  );
  assert.throws(() => readZipEntries(zipBomb), /安全体积限制/);
});

test('inspectDocxFile and readFileChunkBase64 validate and stream chunks cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-office-docx-'));
  try {
    const docxPath = join(root, 'demo.docx');
    const docxBuf = buildSampleDocx();
    writeFileSync(docxPath, docxBuf);

    const meta = inspectDocxFile(docxPath);
    assert.equal(meta.name, 'demo.docx');
    assert.equal(meta.size, docxBuf.length);

    const badPath = join(root, 'bad.docx');
    writeFileSync(badPath, 'not-a-zip');
    assert.throws(() => inspectDocxFile(badPath), /非有效 ZIP/);

    const parts = [];
    let offset = 0;
    while (true) {
      const ch = readFileChunkBase64(docxPath, { offset, length: 64 });
      parts.push(Buffer.from(ch.chunkBase64, 'base64'));
      offset = ch.nextOffset;
      if (ch.done) break;
    }
    assert.deepEqual(Buffer.concat(parts), docxBuf);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectLibreOffice and createOfficePdfConverter cache, deduplicate, and pass isolated profile args', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-office-pdf-'));
  try {
    const detected = detectLibreOffice({
      platform: 'darwin',
      env: { PATH: '' },
      exists: p => p === '/opt/homebrew/bin/soffice'
    });
    assert.equal(detected.available, true);
    assert.equal(detected.path, '/opt/homebrew/bin/soffice');

    const docPath = join(root, 'sample.doc');
    writeFileSync(docPath, 'legacy doc bytes');

    let execCount = 0;
    const seenArgs = [];
    const converter = createOfficePdfConverter({
      cacheDir: join(root, 'cache'),
      detect: () => ({ available: true, path: '/mock/soffice' }),
      tempRoot: root,
      runExec: async (_exe, args, opts) => {
        execCount++;
        seenArgs.push({ args, opts });
        const outDir = args[args.indexOf('--outdir') + 1];
        writeFileSync(join(outDir, 'sample.pdf'), '%PDF-1.4\nmock');
        return { stdout: '', stderr: '' };
      }
    });

    // 并发请求同一文件应合并为一次转换
    const [r1, r2] = await Promise.all([converter.convertToPdf(docPath), converter.convertToPdf(docPath)]);
    assert.equal(execCount, 1);
    assert.equal(r1.pdfPath, r2.pdfPath);
    assert.equal(seenArgs[0].opts.windowsHide, true);
    assert.ok(seenArgs[0].args.some(a => a.startsWith('-env:UserInstallation=file://')));

    // 命中磁盘缓存
    const r3 = await converter.convertToPdf(docPath);
    assert.equal(execCount, 1);
    assert.equal(r3.cached, true);

    // mtime 变化应失效并重新生成
    const future = new Date(Date.now() + 5000);
    utimesSync(docPath, future, future);
    const r4 = await converter.convertToPdf(docPath);
    assert.equal(execCount, 2);
    assert.equal(r4.cached, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace scoping blocks traversal/symlink escapes and Sidecar HTTP endpoints enforce auth & scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-office-http-'));
  const wsDir = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(wsDir, 'docs'), { recursive: true });
  mkdirSync(join(wsDir, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const xlsxPath = join(wsDir, 'docs', 'budget.xlsx');
  const docxPath = join(wsDir, 'docs', 'plan.docx');
  const ignoredPath = join(wsDir, 'node_modules', 'pkg', 'ignored.xlsx');
  const secretPath = join(outsideDir, 'secret.xlsx');
  writeFileSync(xlsxPath, buildSampleXlsx());
  writeFileSync(docxPath, buildSampleDocx());
  writeFileSync(ignoredPath, buildSampleXlsx());
  writeFileSync(secretPath, buildSampleXlsx());
  let symlinkCreated = false;
  try {
    symlinkSync(secretPath, join(wsDir, 'docs', 'escape.xlsx'));
    symlinkCreated = true;
  } catch {}

  const wsUri = pathToFileURL(wsDir).href;
  const listed = await listWorkspaceOfficeFiles([wsUri]);
  assert.equal(listed.length, 2);
  assert.ok(listed.every(f => !f.relativePath.includes('node_modules')));

  await assert.rejects(() => resolveWorkspaceScopedFilePath(secretPath, [wsUri]), /工作区/);
  if (symlinkCreated) {
    await assert.rejects(() => resolveWorkspaceScopedFilePath(join(wsDir, 'docs', 'escape.xlsx'), [wsUri]), /工作区/);
  }
  const okScoped = await resolveWorkspaceScopedFilePath(xlsxPath, [wsUri]);
  assert.equal(okScoped.endsWith('budget.xlsx'), true);

  const st = statOfficeFile(xlsxPath);
  assert.equal(st.exists, true);
  assert.ok(st.stamp.includes(':'));

  const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const port = 43100 + Math.floor(Math.random() * 1000);
  const token = 'test-secret-token';
  const stopServer = await startSidecarWebUi({
    port,
    token,
    version: pkgVersion,
    getStatus: async () => ({ healthy: true, enabled: true, language: 'zh-CN' }),
    officePdfConverter: {
      getCapabilities: () => ({ libreOfficeAvailable: true, libreOfficePath: '/mock/soffice', supportedExtensions: ['.xlsx', '.docx'] }),
      convertToPdf: async p => {
        const pdf = join(root, 'out.pdf');
        writeFileSync(pdf, '%PDF-1.4\nhello');
        return { pdfPath: pdf, size: 14, cached: false, sourcePath: p, sourceName: 'plan.docx' };
      }
    }
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    const htmlRes = await fetch(`${base}/office-preview?token=${token}`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('/office-vendor.js'));

    const vendorRes = await fetch(`${base}/office-vendor.js`);
    assert.equal(vendorRes.status, 200);
    assert.ok((await vendorRes.text()).includes('__agyLoadOfficeVendor'));

    // 未带 token 必须 401
    const unauth = await fetch(`${base}/api/office/capabilities`);
    assert.equal(unauth.status, 401);

    // 越界文件必须 403
    const forbidden = await fetch(`${base}/api/office/excel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({ workspaceUris: [wsUri], file: secretPath })
    });
    assert.equal(forbidden.status, 403);

    // 合法 Excel 解析
    const excelRes = await fetch(`${base}/api/office/excel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({ workspaceUris: [wsUri], file: xlsxPath })
    });
    assert.equal(excelRes.status, 200);
    const excelJson = await excelRes.json();
    assert.equal(excelJson.sheets.length, 2);

    // 合法 DOCX 与 PDF 读取
    const docxRes = await fetch(`${base}/api/office/file?file=${encodeURIComponent(docxPath)}&ws=${encodeURIComponent(JSON.stringify([wsUri]))}&token=${token}`);
    assert.equal(docxRes.status, 200);

    const pdfRes = await fetch(`${base}/api/office/pdf?file=${encodeURIComponent(docxPath)}&ws=${encodeURIComponent(JSON.stringify([wsUri]))}&token=${token}`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  } finally {
    await stopServer();
    rmSync(root, { recursive: true, force: true });
  }
});

test('office-preview-vendor sanitizes script tags, event handlers, and unsafe URLs', () => {
  const vendorCode = readFileSync('lib/office-preview-vendor.js', 'utf8');
  const ctx = vm.createContext({ window: {}, self: {}, globalThis: {}, URL });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.runInContext(vendorCode, ctx);
  const vendor = ctx.__agyLoadOfficeVendor();
  assert.equal(typeof vendor.renderDocx, 'function');
  assert.equal(typeof vendor.sanitizeOfficeHtml, 'function');
  assert.equal(vendor.sanitizeOfficeUrl('javascript:alert(1)'), '');
  assert.equal(vendor.sanitizeOfficeUrl('https://example.com/a'), 'https://example.com/a');
  const cleaned = vendor.sanitizeOfficeHtml('<p onclick="alert(1)">ok</p><script>evil()</script><a href="javascript:bad()">x</a>');
  assert.equal(cleaned.includes('<script'), false);
  assert.equal(cleaned.includes('onclick'), false);
  assert.equal(cleaned.includes('javascript:'), false);
});

test('mixed self-closing and nested xf styles, multi-section currency, suffix literals, .~ lock exclusion, and zero middle dots', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="¥#,##0.00;-¥#,##0.00;¥0"/>
    <numFmt numFmtId="167" formatCode="0&quot; 人&quot;"/>
  </numFmts>
  <cellXfs count="3">
    <xf numFmtId="0" xfId="0"/>
    <xf numFmtId="164" xfId="0"><alignment horizontal="right"/></xf>
    <xf numFmtId="167" xfId="0"/>
  </cellXfs>
</styleSheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>52037.175909</v></c><c r="B1" s="1"><v>-123.4</v></c><c r="C1" s="2"><v>8</v></c></row></sheetData></worksheet>`;

  const xlsx = buildZip([
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: relsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml }
  ]);
  const parsed = parseXlsxBuffer(xlsx, { sheetIndex: 0 });
  assert.equal(parsed.rows[0].cells[0].v, '¥52,037.18');
  assert.equal(parsed.rows[0].cells[1].v, '-¥123.40');
  assert.equal(parsed.rows[0].cells[2].v, '8 人');

  const root = mkdtempSync(join(tmpdir(), 'agy-office-lock-'));
  try {
    writeFileSync(join(root, '.~lock.xlsx'), xlsx);
    writeFileSync(join(root, '~$temp.docx'), 'tmp');
    writeFileSync(join(root, 'real.xlsx'), xlsx);
    const listed = await listWorkspaceOfficeFiles([pathToFileURL(root).href]);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'real.xlsx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  for (const uiFile of ['lib/native-office-preview.js', 'lib/sidecar-office-ui.mjs']) {
    const uiSrc = readFileSync(uiFile, 'utf8');
    assert.equal(uiSrc.includes('\u00b7'), false, `${uiFile} must not contain middle dots`);
    assert.equal(uiSrc.includes('paper-dark'), false, `${uiFile} must not force dark-paper inversion on Word documents`);
    assert.equal(uiSrc.includes('color-scheme: light'), true, `${uiFile} must isolate Word paper color-scheme`);
    assert.equal(uiSrc.includes('color: #1f2328'), true, `${uiFile} must set explicit dark text color on white Word paper`);
    assert.equal(uiSrc.includes('overflow-x: auto !important'), true, `${uiFile} must allow horizontal overflow scroll instead of clipping`);
    assert.equal(uiSrc.includes('heading" i'), true, `${uiFile} must match heading outline case-insensitively`);
    assert.equal(uiSrc.includes('style.zoom') || uiSrc.includes('zoom: zoom / 100'), true, `${uiFile} must use CSS zoom instead of transform scale`);
  }
  assert.equal(readFileSync('ui/office-vendor-entry.js', 'utf8').includes('inWrapper: false'), true, 'Word renderDocx must disable grey inWrapper div');
  const nativePreviewSrc = readFileSync('lib/native-office-preview.js', 'utf8');
  assert.equal(nativePreviewSrc.includes('agy-op-backdrop'), false, 'native office preview must embed without floating backdrop');
  assert.equal(nativePreviewSrc.includes('agy-op-dock-fallback'), false, 'native office preview must not use dock-fallback fixed overlay');
  assert.equal(nativePreviewSrc.includes('agy-op-split-pane'), false, 'native office preview must not inject third split pane');
  assert.equal(/\bh\s*\(\s*dq\b/.test(nativePreviewSrc), false, 'native office preview must use inline SVG rather than subset dq icon');

  const nativeUiSrc = readFileSync('lib/native-ui.js', 'utf8');
  assert.equal(nativeUiSrc.includes("name: isSpreadsheetUri(uri) ? 'table_chart' : 'description'"), false, 'context menu must not use unverified dq icon names');
  assert.equal(nativeUiSrc.includes('officePreviewInterceptClick'), false, 'left-click interception setting must be removed');
  const clickHandlerSlice = nativeUiSrc.slice(nativeUiSrc.indexOf("document.addEventListener('click'"), nativeUiSrc.indexOf("document.addEventListener('click'") + 900);
  assert.equal(clickHandlerSlice.includes('event.preventDefault()'), false, 'left-click on Office files must not call preventDefault');
});

function createMockElement(tagName, { id = '', className = '', attrs = {}, style = {} } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const classSet = new Set(String(className || '').split(/\s+/).filter(Boolean));
  const styleObj = {
    ...style,
    _cssText: style?.cssText || '',
    set cssText(v) {
      this._cssText = String(v || '');
      const m = /(?:^|;)\s*display\s*:\s*([^;]+)/i.exec(this._cssText);
      if (m) this.display = m[1].trim();
    },
    get cssText() { return this._cssText || ''; },
    setProperty(k, v) { this[k] = v; },
    removeProperty(k) { delete this[k]; }
  };
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    nodeType: 1,
    id,
    dataset: {},
    style: styleObj,
    children: [],
    parentElement: null,
    get className() { return [...classSet].join(' '); },
    set className(v) {
      classSet.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => classSet.add(c));
    },
    classList: {
      contains: c => classSet.has(c),
      add: (...cs) => cs.forEach(c => classSet.add(c)),
      remove: (...cs) => cs.forEach(c => classSet.delete(c))
    },
    get firstElementChild() { return this.children[0] || null; },
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
    },
    getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    appendChild(child) {
      if (child.parentElement) {
        const prevIdx = child.parentElement.children.indexOf(child);
        if (prevIdx >= 0) child.parentElement.children.splice(prevIdx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
    },
    matches(selector) {
      return selector.split(',').map(s => s.trim()).some(part => {
        if (part === 'button[data-tab-id]') return el.tagName === 'BUTTON' && attrMap.has('data-tab-id');
        if (part === '[data-active-tab-id]') return attrMap.has('data-active-tab-id');
        if (part === '[class*="group/file-row"]') return el.className.includes('group/file-row');
        if (part === '[style*="container-type: size"]') return String(el.style.cssText || '').includes('container-type: size');
        if (part === '.relative.flex-1.flex.min-w-0.h-full') return ['relative', 'flex-1', 'flex', 'min-w-0', 'h-full'].every(c => classSet.has(c));
        if (part === '[data-agy-powertools-root]') return Boolean(el.dataset.agyPowertoolsRoot);
        if (part === '[role="menuitem"]') return attrMap.get('role') === 'menuitem';
        if (part === 'style' || part === 'div') return el.tagName === part.toUpperCase();
        return false;
      });
    },
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches?.(selector)) return cur;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches?.(selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
  return el;
}

test('native office preview supports cross-platform file__ normalization, multi-tab pool, fallback body cell, and clean dispose', () => {
  const code = readFileSync('lib/native-office-preview.js', 'utf8');
  const timers = new Set();
  const intervals = new Set();
  let nextTimerId = 0;
  const listeners = new Set();
  const observers = new Set();
  const originalPushState = () => 'orig-push';
  const originalReplaceState = () => 'orig-replace';
  const history = { pushState: originalPushState, replaceState: originalReplaceState };

  const body = createMockElement('body');
  const head = createMockElement('head');
  const docRoot = createMockElement('html');
  docRoot.appendChild(head);
  docRoot.appendChild(body);

  const rightPane = createMockElement('div', { className: 'relative flex-1 flex min-w-0 h-full' });
  const tabBar = createMockElement('div', { className: 'border-b flex' });
  const tabXlsx = createMockElement('button', {
    className: 'bg-secondary',
    attrs: { 'data-tab-id': 'file__/Users/test/Desktop/预算 2026 #1(定稿)%20.xlsx', title: '预算 2026 #1(定稿)%20.xlsx' }
  });
  const tabDocx = createMockElement('button', {
    className: '',
    attrs: { 'data-tab-id': 'file__/Users/test/Desktop/报告.docx', title: '报告.docx' }
  });
  const tabTs = createMockElement('button', {
    className: '',
    attrs: { 'data-tab-id': 'file__/Users/test/Desktop/app.ts', title: 'app.ts' }
  });
  tabBar.appendChild(tabXlsx);
  tabBar.appendChild(tabDocx);
  tabBar.appendChild(tabTs);

  const subbar = createMockElement('div', { className: 'group/file-row px-2' });
  const bodyOuter = createMockElement('div');
  const splitBox = createMockElement('div', { style: { cssText: 'container-type: size' } });
  const editorCell = createMockElement('div');
  splitBox.appendChild(editorCell);
  bodyOuter.appendChild(splitBox);

  rightPane.appendChild(tabBar);
  rightPane.appendChild(subbar);
  rightPane.appendChild(bodyOuter);
  body.appendChild(rightPane);

  let renderCount = 0;
  let unmountCount = 0;
  const ctx = vm.createContext({
    __agyLoadOfficeVendor: () => ({}),
    React: {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: init => ({ current: init })
    },
    ReactDOM: {
      createRoot: container => ({
        render() { renderCount++; container._rendered = true; },
        unmount() { unmountCount++; container._unmounted = true; }
      })
    },
    document: {
      head,
      body,
      documentElement: docRoot,
      getElementById: id => docRoot.querySelectorAll('style,div').find(n => n.id === id) || null,
      createElement: tag => createMockElement(tag),
      querySelector: sel => docRoot.querySelector(sel),
      querySelectorAll: sel => docRoot.querySelectorAll(sel),
      addEventListener: (type, fn, opts) => {
        const rec = { target: 'document', type, fn };
        listeners.add(rec);
        opts?.signal?.addEventListener('abort', () => listeners.delete(rec), { once: true });
      }
    },
    location: { search: '' },
    history,
    getComputedStyle: el => ({ position: el?.style?.position || 'static' }),
    AbortController,
    URL,
    URLSearchParams,
    Map,
    Set,
    setTimeout(fn) { const id = ++nextTimerId; timers.add(id); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn) { const id = ++nextTimerId; intervals.add(id); return id; },
    clearInterval(id) { intervals.delete(id); },
    MutationObserver: class {
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    addEventListener(type, fn, opts) {
      const rec = { target: 'window', type, fn };
      listeners.add(rec);
      opts?.signal?.addEventListener('abort', () => listeners.delete(rec), { once: true });
    }
  });
  ctx.globalThis = ctx;

  vm.runInContext(code, ctx);
  const api = ctx.__agyOfficePreview;
  assert.ok(api && typeof api.sync === 'function');

  const { normalizeTabFileUri, findEditorBodyCell } = api._internals;
  assert.equal(
    normalizeTabFileUri('/Users/liuweijia/Desktop/预算 2026 #1(定稿)%20.xlsx'),
    'file:///Users/liuweijia/Desktop/%E9%A2%84%E7%AE%97%202026%20%231(%E5%AE%9A%E7%A8%BF)%2520.xlsx'
  );
  assert.equal(normalizeTabFileUri('C:\\docs\\工作 1.docx'), 'file:///C:/docs/%E5%B7%A5%E4%BD%9C%201.docx');
  assert.equal(normalizeTabFileUri('\\\\fileserver\\share\\财务表.xlsx'), 'file://fileserver/share/%E8%B4%A2%E5%8A%A1%E8%A1%A8.xlsx');
  assert.equal(normalizeTabFileUri(encodeURIComponent('file:///Users/a/b c.docx')), 'file:///Users/a/b%20c.docx');

  // 1. 首次同步应将 host 挂载到 editorCell 而非 document.body
  assert.equal(api.sync({ options: { enabled: true, officePreview: true }, text: zh => zh }), true);
  assert.equal(renderCount, 1);
  assert.equal(body.children.some(c => c.dataset?.agyPowertoolsRoot === 'office-preview-host'), false);
  const host = editorCell.children.find(c => c.dataset?.agyPowertoolsRoot === 'office-preview-host');
  assert.ok(host);
  assert.equal(host.style.display, 'flex');
  assert.equal(host.children.length, 1);
  assert.equal(editorCell.classList.contains('agy-op-rel-host'), true);

  // 2. 切换到 .docx Tab：增加第 2 个槽位，隐藏 .xlsx 槽位且保留旧实例
  tabXlsx.className = '';
  tabDocx.className = 'bg-secondary';
  assert.equal(api.sync(), true);
  assert.equal(renderCount, 2);
  assert.equal(host.children.length, 2);
  assert.equal(host.children[0].style.display, 'none');
  assert.equal(host.children[1].style.display, 'flex');

  // 3. 切到非 Office Tab (.ts)：隐藏整个 host，保留 2 个 Tab 缓存
  tabDocx.className = '';
  tabTs.className = 'bg-secondary';
  assert.equal(api.sync(), false);
  assert.equal(host.style.display, 'none');
  assert.equal(unmountCount, 0);

  // 4. 关闭 .xlsx Tab 并切回 .docx Tab：应自动回收已关闭 Tab 的缓存实例
  tabXlsx.remove();
  tabTs.className = '';
  tabDocx.className = 'bg-secondary';
  assert.equal(api.sync(), true);
  assert.equal(unmountCount, 1);
  assert.equal(host.children.length, 1);

  // 5. 无面包屑栏时，findEditorBodyCell 应能退化定位 tabBar 的下一兄弟容器
  subbar.remove();
  assert.equal(findEditorBodyCell(rightPane), bodyOuter);

  // 6. dispose() 必须还原 history.pushState、清除监听器/观察者/定时器、卸载剩余实例并清理样式与 vendor 缓存
  api.dispose();
  assert.equal(unmountCount, 2);
  assert.equal(listeners.size, 0);
  assert.equal(observers.size, 0);
  assert.equal(intervals.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(history.pushState, originalPushState);
  assert.equal(history.replaceState, originalReplaceState);
  assert.equal(editorCell.classList.contains('agy-op-rel-host'), false);
  assert.equal(ctx.document.getElementById('agy-office-preview-styles'), null);
  assert.equal(ctx.__agyLoadOfficeVendor, undefined);
});

test('parseXlsxBuffer handles self-closing empty cells/rows/t tags, escaped currency, and locale currency brackets', () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="\\¥#,##0.00;&quot;-¥&quot;#,##0.00;\\¥0.00"/>
    <numFmt numFmtId="165" formatCode="[$¥-804]#,##0.00"/>
  </numFmts>
  <cellXfs count="3">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
    <xf numFmtId="165"/>
  </cellXfs>
</styleSheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sstXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t/></r><r><t>Hello</t></r><r><t xml:space="preserve"> World</t></r></si></sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"/><row r="2"><c r="A2" t="s"><v>0</v></c><c r="D2" s="0"/><c r="E2" s="1" t="n"><f>SUM(E1:E1)</f><v>413900.5</v></c><c r="F2" s="1" t="n"><v>-3300.5</v></c><c r="G2" s="1" t="n"><v>0</v></c><c r="H2" s="2" t="n"><v>-125.5</v></c></row></sheetData></worksheet>`;

  const xlsx = buildZip([
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: relsXml },
    { name: 'xl/sharedStrings.xml', data: sstXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml }
  ]);
  const parsed = parseXlsxBuffer(xlsx, { sheetIndex: 0 });
  const row2 = parsed.rows[1];
  assert.equal(row2.cells[0].v, 'Hello World');
  assert.equal(row2.cells[3], null);
  assert.equal(row2.cells[4].v, '¥413,900.50');
  assert.equal(row2.cells[4].f, 'SUM(E1:E1)');
  assert.equal(row2.cells[5].v, '-¥3,300.50');
  assert.equal(row2.cells[6].v, '¥0.00');
  assert.equal(row2.cells[7].v, '-¥125.50');
});

test('office-preview-vendor normalizes PUA/Wingdings list bullets and hardens external links', () => {
  const vendorSrc = readFileSync('lib/office-preview-vendor.js', 'utf8');
  const sandbox = vm.createContext({ window: {}, self: {}, globalThis: {}, URL });
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInContext(vendorSrc, sandbox);
  const vendor = sandbox.__agyLoadOfficeVendor();

  const fixedCss = vendor.normalizeWordSymbolCss(
    'p.num0:before{content:"\uf0b7\\9";font-family:"Symbol";} p.num1:before{content:"\\f0b7\\9";} p.num2:before{content:"§\\9";font-family:Wingdings;}'
  );
  assert.equal(fixedCss.includes('\uf0b7'), false);
  assert.equal(fixedCss.includes('\u00b7'), false);
  assert.equal(fixedCss.includes('\\f0b7'), false);
  assert.equal(/font-family:\s*['"]?(?:Symbol|Wingdings)/i.test(fixedCss), false);
  assert.equal(fixedCss.includes('\\9'), false);
  assert.equal(fixedCss.includes('\u2022'), true);
  assert.equal(fixedCss.includes('\u25aa'), true);

  const styleNode = { tagName: 'STYLE', nodeType: 1, childNodes: [], textContent: 'p.a:before{content:"\uf0b7\\9";font-family:Symbol;}', attributes: [], getAttribute: () => '', setAttribute: () => {}, removeAttribute: () => {} };
  const textSymNode = { nodeType: 3, nodeValue: '§' };
  const symSpan = {
    tagName: 'SPAN',
    nodeType: 1,
    style: { fontFamily: 'Wingdings' },
    childNodes: [textSymNode],
    attributes: [{ name: 'style', value: 'font-family: Wingdings;' }],
    getAttribute: k => (k === 'style' ? 'font-family: Wingdings;' : ''),
    setAttribute: () => {},
    removeAttribute: () => {}
  };
  const extAttrs = [{ name: 'href', value: 'https://example.com/doc' }];
  const extMap = new Map([['href', 'https://example.com/doc']]);
  const linkNode = {
    tagName: 'A',
    nodeType: 1,
    childNodes: [],
    get attributes() { return extAttrs; },
    getAttribute: k => extMap.get(k) || '',
    setAttribute: (k, v) => extMap.set(k, v),
    removeAttribute: k => extMap.delete(k)
  };
  const mockRoot = {
    nodeType: 1,
    childNodes: [styleNode, symSpan, linkNode],
    querySelectorAll(sel) {
      if (sel === '*') return [styleNode, symSpan, linkNode];
      if (sel === 'style') return [styleNode];
      if (sel === '[style]') return [symSpan];
      return [];
    }
  };
  vendor.sanitizeOfficeContainer(mockRoot);
  vendor.normalizeWordSymbols(mockRoot);
  assert.equal(styleNode.textContent.includes('\u2022'), true);
  assert.equal(textSymNode.nodeValue, '\u25aa');
  assert.equal(/Wingdings/i.test(symSpan.style.fontFamily), false);
  assert.equal(extMap.get('target'), '_blank');
  assert.equal(extMap.get('rel'), 'noopener noreferrer');
});

test('parseDelimitedBuffer decodes GB18030 Chinese CSV bytes cleanly', () => {
  // GB18030 for "中文,数量\r\n测试,123"
  const gbBytes = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0xca, 0xfd, 0xc1, 0xbf, 0x0d, 0x0a,
    0xb2, 0xe2, 0xca, 0xd4, 0x2c, 0x31, 0x32, 0x33
  ]);
  const parsed = parseDelimitedBuffer(gbBytes, { ext: '.csv' });
  assert.equal(parsed.rows[0].cells[0].v, '中文');
  assert.equal(parsed.rows[0].cells[1].v, '数量');
  assert.equal(parsed.rows[1].cells[0].v, '测试');
  assert.equal(parsed.rows[1].cells[1].v, '123');
});
