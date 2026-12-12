import PDFDocument from 'pdfkit';
import {
  ASSOCIATION_ADDRESS,
  ASSOCIATION_FOOTER,
  ASSOCIATION_NAME,
  OPENING_ROW_DESCRIPTION,
  SIGNATURE_LABELS,
  formatDateSheet,
  formatINR,
  formatIST,
} from '../src/shared/constants.ts';
import type { MonthLedgerData } from '../src/shared/types.ts';

function fmtPdfMoney(val: number | null, zeroAsDash = false): string {
  if (val === null || val === undefined) return '';
  if (zeroAsDash && val === 0) return '-';
  return formatINR(val, { showSymbol: false });
}

export function generateMonthLedgerPdf(ledger: MonthLedgerData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margins: { top: 32, bottom: 32, left: 32, right: 32 },
      info: {
        Title: `${ledger.account.display_name} — ${ledger.monthDisplayLabel}`,
        Author: ASSOCIATION_NAME,
        Subject: `Monthly Ledger (${ledger.monthTab})`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right; // ~778pt
    const startX = doc.page.margins.left;
    const accentHex = ledger.account.accent_color || '#0F766E';

    // Header Banner
    doc
      .fillColor('#0F172A')
      .font('Helvetica-Bold')
      .fontSize(13)
      .text(ASSOCIATION_NAME, startX, 28, { width: pageWidth * 0.62 });
    doc
      .fillColor('#475569')
      .font('Helvetica')
      .fontSize(8.5)
      .text(ASSOCIATION_ADDRESS, startX, 44);

    // Account Title Block (E1:G1 equivalent)
    const badgeW = 240;
    const badgeX = startX + pageWidth - badgeW;
    doc.rect(badgeX, 26, badgeW, 28).fill(accentHex);
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(ledger.account.sheet_title, badgeX, 34, { width: badgeW, align: 'center' });

    // Date Safety Check line
    doc
      .fillColor(ledger.dateCheck.ok ? '#15803D' : '#B91C1C')
      .font('Helvetica-Bold')
      .fontSize(8)
      .text(
        `${ledger.dateCheck.ok ? 'OK:' : 'WARNING:'} ${ledger.dateCheck.message.replace(/[✔⚠]/g, '').trim()}  |  Period: ${ledger.monthDisplayLabel}`,
        startX,
        62
      );

    // 5 Summary Tiles (Row 3/4 equivalent)
    const tileY = 76;
    const tileH = 34;
    const tileW = pageWidth / 5;
    const tiles = [
      { label: 'MONTH', value: ledger.shortLabel, color: '#0F172A' },
      { label: 'OPENING BALANCE (Rs.)', value: fmtPdfMoney(ledger.openingBalance), color: '#0F172A' },
      { label: 'TOTAL RECEIPTS (Rs.)', value: fmtPdfMoney(ledger.totalReceipts), color: '#15803D' },
      { label: 'TOTAL EXPENSES (Rs.)', value: fmtPdfMoney(ledger.totalExpenses), color: '#B91C1C' },
      { label: 'CLOSING BALANCE (Rs.)', value: fmtPdfMoney(ledger.closingBalance), color: accentHex },
    ];

    tiles.forEach((t, i) => {
      const tx = startX + i * tileW;
      doc.rect(tx, tileY, tileW, tileH).fillAndStroke(i === 4 ? '#F1F5F9' : '#FFFFFF', '#CBD5E1');
      doc
        .fillColor('#64748B')
        .font('Helvetica-Bold')
        .fontSize(7)
        .text(t.label, tx + 6, tileY + 5, { width: tileW - 12, align: i === 0 ? 'left' : 'right' });
      doc
        .fillColor(t.color)
        .font('Helvetica-Bold')
        .fontSize(10)
        .text(t.value, tx + 6, tileY + 17, { width: tileW - 12, align: i === 0 ? 'left' : 'right' });
    });

    // Ledger Table Column Layout (total = pageWidth ~778pt)
    const cols = [
      { key: 'date', label: 'Date', width: 88, align: 'left' as const },
      { key: 'particulars', label: 'Particulars / Description', width: 256, align: 'left' as const },
      { key: 'mode', label: 'Mode', width: 72, align: 'center' as const },
      { key: 'voucher', label: 'Receipt / Voucher No.', width: 92, align: 'left' as const },
      { key: 'receipt', label: 'Receipts (Rs.)', width: 88, align: 'right' as const },
      { key: 'expense', label: 'Expenses (Rs.)', width: 88, align: 'right' as const },
      { key: 'balance', label: 'Balance (Rs.)', width: pageWidth - 684, align: 'right' as const },
    ];

    const drawTableHeader = (y: number): number => {
      const h = 20;
      doc.rect(startX, y, pageWidth, h).fill('#0F172A');
      let cx = startX;
      cols.forEach((col) => {
        doc
          .fillColor('#FFFFFF')
          .font('Helvetica-Bold')
          .fontSize(7.5)
          .text(col.label, cx + 4, y + 6, { width: col.width - 8, align: col.align });
        cx += col.width;
      });
      return y + h;
    };

    let curY = drawTableHeader(tileY + tileH + 10);
    const bottomLimit = doc.page.height - doc.page.margins.bottom - 24;

    const ensureSpace = (needed: number) => {
      if (curY + needed > bottomLimit) {
        doc.addPage();
        curY = drawTableHeader(doc.page.margins.top);
      }
    };

    // Row 6: Opening Row
    const rowH = 16;
    doc.rect(startX, curY, pageWidth, rowH).fillAndStroke('#FEF3C7', '#CBD5E1');
    let cx = startX;
    const openingCells = [
      formatDateSheet(ledger.firstDateISO),
      OPENING_ROW_DESCRIPTION,
      '',
      '',
      '',
      '',
      fmtPdfMoney(ledger.openingBalance),
    ];
    cols.forEach((col, i) => {
      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .text(openingCells[i], cx + 4, curY + 4.5, {
          width: col.width - 8,
          align: col.align,
          lineBreak: false,
          ellipsis: true,
        });
      cx += col.width;
    });
    curY += rowH;

    // Day Rows
    for (const row of ledger.rows) {
      ensureSpace(rowH);
      const isEvenDay = row.dayOfMonth % 2 === 0;
      doc
        .rect(startX, curY, pageWidth, rowH)
        .fillAndStroke(isEvenDay ? '#F8FAFC' : '#FFFFFF', '#E2E8F0');

      const cells = [
        row.dateFormatted,
        row.particulars,
        row.mode,
        row.voucherNo,
        row.receipt !== null ? fmtPdfMoney(row.receipt) : '',
        row.expense !== null ? fmtPdfMoney(row.expense) : '',
        row.balance !== null ? fmtPdfMoney(row.balance) : '',
      ];

      cx = startX;
      cols.forEach((col, i) => {
        let textColor = '#1E293B';
        let fontName = 'Helvetica';
        if (i === 4 && row.receipt !== null) textColor = '#15803D';
        if (i === 5 && row.expense !== null) textColor = '#B91C1C';
        if (i === 6 && row.balance !== null) {
          fontName = 'Helvetica-Bold';
          textColor = row.balance < 0 ? '#B91C1C' : '#0F172A';
        }
        doc
          .fillColor(textColor)
          .font(fontName)
          .fontSize(7.5)
          .text(cells[i], cx + 4, curY + 4.5, {
            width: col.width - 8,
            align: col.align,
            lineBreak: false,
            ellipsis: true,
          });
        cx += col.width;
      });
      curY += rowH;
    }

    // TOTAL row + Balance in Account row + Signatures + Footer
    ensureSpace(105);

    // TOTAL row
    const totalH = 19;
    doc.rect(startX, curY, pageWidth, totalH).fillAndStroke('#E2E8F0', '#94A3B8');
    const col0to3W = cols[0].width + cols[1].width + cols[2].width + cols[3].width;
    doc
      .fillColor('#0F172A')
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text('TOTAL', startX + 4, curY + 5, { width: col0to3W - 10, align: 'right' });

    const recX = startX + col0to3W;
    const expX = recX + cols[4].width;
    const balX = expX + cols[5].width;
    doc.text(fmtPdfMoney(ledger.totalReceipts), recX + 4, curY + 5, { width: cols[4].width - 8, align: 'right' });
    doc.text(fmtPdfMoney(ledger.totalExpenses), expX + 4, curY + 5, { width: cols[5].width - 8, align: 'right' });
    doc.text(fmtPdfMoney(ledger.closingBalance), balX + 4, curY + 5, { width: cols[6].width - 8, align: 'right' });
    curY += totalH;

    // Balance in Account row
    doc.rect(startX, curY, pageWidth, totalH).fillAndStroke('#F1F5F9', '#94A3B8');
    const labelStart = startX + cols[0].width + cols[1].width + cols[2].width;
    const labelWidth = cols[3].width + cols[4].width + cols[5].width;
    doc
      .fillColor('#0F172A')
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text(ledger.account.balance_label, labelStart + 4, curY + 5, {
        width: labelWidth - 10,
        align: 'right',
      });
    doc
      .fillColor(accentHex)
      .text(fmtPdfMoney(ledger.closingBalance), balX + 4, curY + 5, {
        width: cols[6].width - 8,
        align: 'right',
      });
    curY += totalH + 34;

    // Signature Lines
    const sigWidth = pageWidth / 3;
    SIGNATURE_LABELS.forEach((label, idx) => {
      const sx = startX + idx * sigWidth + 24;
      const lineW = sigWidth - 48;
      doc
        .moveTo(sx, curY)
        .lineTo(sx + lineW, curY)
        .strokeColor('#475569')
        .lineWidth(0.75)
        .stroke();
      doc
        .fillColor('#334155')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(label, sx, curY + 5, { width: lineW, align: 'center' });
    });

    curY += 28;
    doc
      .fillColor('#64748B')
      .font('Helvetica-Oblique')
      .fontSize(7.5)
      .text(
        `${ASSOCIATION_FOOTER}   •   Generated ${formatIST(new Date(), { includeSeconds: false })} IST`,
        startX,
        curY,
        { width: pageWidth, align: 'center' }
      );

    doc.end();
  });
}
