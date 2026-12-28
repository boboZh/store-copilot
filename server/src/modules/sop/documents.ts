import { Workbook } from 'exceljs';
import PDFDocument from 'pdfkit';
import { shanghaiTime } from '../../common/time/shanghai';
import type { presentSuggestions } from './suggestions';

type Suggestions = Awaited<ReturnType<typeof presentSuggestions>>;
const statusNames = {
  TODO: '待评审',
  IN_PROGRESS_OR_VERIFY: '待评审',
  DONE: '已采纳',
  CLOSED: '暂不采纳',
};
function time(date: Date) {
  return shanghaiTime(date).slice(0, 16).replace('T', ' ');
}

// Only take the authorized pool projection. Source snapshots and evidence never enter a file.
function fields(row: Suggestions[number]) {
  return {
    标题: row.title,
    状态: statusNames[row.status],
    优化建议: row.description,
    标签: row.tags.join('、'),
    门店数: row.store_count,
    事件数: row.hit_count,
    提报人: row.creator_name_snapshot,
    提报时间: time(row.created_at),
    评审意见: row.review_text,
    评审人: row.reviewed_by,
    评审时间: row.reviewed_at ? time(row.reviewed_at) : null,
  };
}
function lines(row: Suggestions[number]) {
  return Object.entries(fields(row))
    .slice(2)
    .filter(([, v]) => v !== null && v !== '')
    .map(([k, v]) => k + '　' + v);
}
export function summary(rows: Suggestions) {
  return [
    'SOP 优化建议 · 北京时间',
    ...rows.map((row, i) =>
      [i + 1 + '. ' + row.title + ' · ' + statusNames[row.status], ...lines(row)].join('\n'),
    ),
  ].join('\n\n');
}

export async function spreadsheet(rows: Suggestions) {
  const book = new Workbook();
  const sheet = book.addWorksheet('SOP 建议池', { views: [{ state: 'frozen', ySplit: 1 }] });
  const widths = [28, 16, 54, 28, 12, 12, 18, 24, 48, 18, 24];
  sheet.columns = Object.keys(fields(rows[0])).map((name, i) => ({
    header: name,
    width: widths[i],
  }));
  sheet.autoFilter = 'A1:K1';
  const head = sheet.getRow(1);
  head.height = 28;
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF006E61' } };
  head.alignment = { vertical: 'middle', horizontal: 'center' };
  rows.forEach((item, i) => {
    // Split unusually long text on Unicode code points below Excel's cell limit.
    const cells = Object.values(fields(item)).map((v) =>
      typeof v === 'string' ? (v.match(/[\s\S]{1,16000}/gu) ?? ['']) : [v],
    );
    for (let j = 0; j < Math.max(...cells.map((c) => c.length)); j++) {
      const row = sheet.addRow(cells.map((c) => c[j] ?? null));
      row.alignment = { vertical: 'top', wrapText: true };
      row.height = Math.min(
        400,
        Math.max(
          38,
          ...cells.map(
            (c, k) =>
              20 *
              String(c[j] ?? '')
                .split('\n')
                .reduce(
                  (sum, line) => sum + Math.max(1, Math.ceil((line.length * 2) / widths[k])),
                  0,
                ),
          ),
        ),
      );
      if (i % 2 === 0)
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5F5F0' } };
    }
  });
  return Buffer.from(await book.xlsx.writeBuffer());
}

export function pdf(rows: Suggestions) {
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: 'SOP 优化建议' } });
  const parts: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (b: Buffer) => parts.push(b));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
  });
  doc.font(
    require.resolve('@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff'),
  );
  doc.fillColor('#006E61').fontSize(21).text('SOP 优化建议');
  doc
    .fontSize(10)
    .fillColor('#526562')
    .text('共 ' + rows.length + ' 条    /    北京时间');
  rows.forEach((row, i) => {
    if (doc.y > doc.page.height - 165) doc.addPage();
    const y = doc.y + 15;
    doc
      .moveTo(48, y)
      .lineTo(doc.page.width - 48, y)
      .strokeColor('#BCDAD3')
      .stroke();
    doc
      .fillColor('#006E61')
      .fontSize(11)
      .text(String(i + 1).padStart(2, '0') + '    ' + statusNames[row.status], 48, y + 12);
    doc.fillColor('#103D37').fontSize(15).text(row.title, { lineGap: 3 });
    doc.moveDown(0.3);
    doc.fontSize(11).fillColor('#263F3B').text(lines(row).join('\n'), { lineGap: 3 });
  });
  doc.end();
  return result;
}
