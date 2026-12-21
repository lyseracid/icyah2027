/* ICYAH 2027 e-certificate builder (runs in the browser).
   Needs: /assets/pt/vendor/pdf-lib.min.js, fontkit.umd.min.js, qrcode.js
   Usage: const bytes = await ICYAHCert.build({ name, role, certNo, verifyUrl, issuedAt }); */
(function () {
  const BASE = '/assets/pt/';
  // Signatories printed on the certificate. A signature image is used when the file exists.
  const SIGNATORIES = [
    { name: 'Dr. Prema Bali', title: 'Founder & President, IAAH', sig: 'img/sig-1.png' },
    { name: 'Dr. Jugal Kishore', title: 'Organising Chairperson', sig: 'img/sig-2.png' },
    { name: 'Mrs. Sarita Shokandha', title: 'Organising Co-Chairperson', sig: 'img/sig-3.png' },
  ];
  const C = {
    paper: [253, 251, 246], green: [30, 74, 56], deep: [17, 42, 32], ochre: [212, 151, 42], ochreInk: [160, 105, 12],
    ink: [21, 36, 29], muted: [76, 90, 82], line: [222, 217, 205], white: [255, 255, 255], mint: [184, 214, 197],
  };
  const cache = {};
  async function fetchBytes(path, optional) {
    if (cache[path]) return cache[path];
    const r = await fetch(BASE + path, { cache: 'force-cache' });
    if (!r.ok) { if (optional) return null; throw new Error('Could not load ' + path); }
    const ct = r.headers.get('Content-Type') || '';
    if (optional && !/image|octet/.test(ct)) return null;
    return (cache[path] = new Uint8Array(await r.arrayBuffer()));
  }
  const rgb = (a) => PDFLib.rgb(a[0] / 255, a[1] / 255, a[2] / 255);

  // Lay out rich text (runs of {t, f, s, c}) left-aligned within maxW; returns lines of positioned runs.
  function layout(runs, maxW) {
    const words = [];
    for (const r of runs) for (const p of r.t.split(/( +)/)) if (p) words.push({ ...r, t: p });
    const lines = [[]];
    let w = 0;
    for (const wd of words) {
      const ww = wd.f.widthOfTextAtSize(wd.t, wd.s);
      if (/^ +$/.test(wd.t)) { if (w > 0) { lines[lines.length - 1].push({ ...wd, w: ww }); w += ww; } continue; }
      if (w + ww > maxW && w > 0) {
        const last = lines[lines.length - 1];
        while (last.length && /^ +$/.test(last[last.length - 1].t)) last.pop();
        lines.push([]); w = 0;
      }
      lines[lines.length - 1].push({ ...wd, w: ww }); w += ww;
    }
    return lines;
  }

  async function build(d) {
    const { PDFDocument } = PDFLib;
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    pdf.setTitle('ICYAH 2027 Certificate - ' + d.name);
    pdf.setAuthor('Indian Association for Adolescent Health');
    pdf.setSubject('Certificate ' + d.certNo);
    pdf.setCreator('www.icyah.org');
    const files = await Promise.all([
      fetchBytes('fonts/Fraunces_700Bold.ttf'), fetchBytes('fonts/Fraunces_600SemiBold_Italic.ttf'), fetchBytes('fonts/Fraunces_400Regular_Italic.ttf'),
      fetchBytes('fonts/Manrope_500Medium.ttf'), fetchBytes('fonts/Manrope_700Bold.ttf'), fetchBytes('fonts/Manrope_800ExtraBold.ttf'),
      fetchBytes('img/iaah.png'), fetchBytes('img/rak.png'), fetchBytes('img/icyah.png'), fetchBytes('img/band.jpg'), fetchBytes('img/icyah-mark.png'),
    ]);
    const emb = (b) => pdf.embedFont(b, { subset: true });
    const F = { serifB: await emb(files[0]), serifSI: await emb(files[1]), serifI: await emb(files[2]), body: await emb(files[3]), bold: await emb(files[4]), black: await emb(files[5]) };
    const [iIAAH, iRAK, iEmb] = [await pdf.embedPng(files[6]), await pdf.embedPng(files[7]), await pdf.embedPng(files[8])];
    const iBand = await pdf.embedJpg(files[9]);
    const iMark = await pdf.embedPng(files[10]);

    const W = 841.89, H = 595.28, BW = 236;
    const pg = pdf.addPage([W, H]);
    const text = (t, x, y, f, s, c, o = {}) => pg.drawText(t, { x, y, font: f, size: s, color: rgb(c), ...o });
    const tw = (t, f, s) => f.widthOfTextAtSize(t, s);
    const spaced = (t, x, y, f, s, c, sp) => { for (const ch of t) { text(ch, x, y, f, s, c); x += tw(ch, f, s) + sp; } return x; };
    const spacedW = (t, f, s, sp) => [...t].reduce((a, ch) => a + tw(ch, f, s) + sp, -sp);

    // page, watermark, band
    pg.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(C.paper) });
    const wm = 330, wmw = wm * iMark.width / iMark.height;
    pg.drawImage(iMark, { x: W - wmw + 30, y: -40, width: wmw, height: wm, opacity: 0.07 });
    pg.drawImage(iBand, { x: 0, y: 0, width: BW, height: H });

    // band: conference logo on a white card, then conference identity
    const bc = (BW - 5) / 2;
    const cw = 176, ch = 196, cx0 = bc - cw / 2, ctop = H - 30, rr = 16;
    pg.drawSvgPath(`M ${rr} 0 H ${cw - rr} Q ${cw} 0 ${cw} ${rr} V ${ch - rr} Q ${cw} ${ch} ${cw - rr} ${ch} H ${rr} Q 0 ${ch} 0 ${ch - rr} V ${rr} Q 0 0 ${rr} 0 Z`,
      { x: cx0, y: ctop, color: rgb(C.white), borderColor: rgb(C.ochre), borderWidth: 1.4 });
    const lgH = ch - 22, lgW = lgH * iEmb.width / iEmb.height;
    pg.drawImage(iEmb, { x: bc - lgW / 2, y: ctop - ch + 11, width: lgW, height: lgH });
    ['2nd International Conference on', 'Youth & Adolescent Health'].forEach((l, i) => text(l, bc - tw(l, F.bold, 11.5) / 2, H - 258 - i * 16, F.bold, 11.5, C.white));
    const dt = d.eventDates || '8\u20139 January 2027';
    text(dt, bc - tw(dt, F.black, 14) / 2, H - 300, F.black, 14, C.ochre);
    text('New Delhi', bc - tw('New Delhi', F.body, 11) / 2, H - 317, F.body, 11, C.mint);

    // band: verification QR and certificate number
    const q = qrcode(0, 'M');
    q.addData(d.verifyUrl || ('https://www.icyah.org/verify/?c=' + d.certNo));
    q.make();
    const cnt = q.getModuleCount(), qs = 74, cell = qs / cnt, qx = bc - qs / 2, qy = 92;
    pg.drawRectangle({ x: qx - 7, y: qy - 7, width: qs + 14, height: qs + 14, color: rgb(C.white) });
    for (let r = 0; r < cnt; r++) for (let c = 0; c < cnt; c++) {
      if (q.isDark(r, c)) pg.drawRectangle({ x: qx + c * cell, y: qy + qs - (r + 1) * cell, width: cell + 0.04, height: cell + 0.04, color: rgb(C.deep) });
    }
    spaced('CERTIFICATE NO.', bc - spacedW('CERTIFICATE NO.', F.bold, 7.5, 1.2) / 2, 66, F.bold, 7.5, C.mint, 1.2);
    const cn = d.certNo || '';
    text(cn, bc - tw(cn, F.bold, 11) / 2, 50, F.bold, 11, C.white);
    const vt = 'Scan or visit icyah.org/verify';
    text(vt, bc - tw(vt, F.body, 8.5) / 2, 36, F.body, 8.5, C.mint);

    // main column
    const L = BW + 44, R = W - 44, MW = R - L;
    const lh = 50;
    const logo = (img, x, label, nm1, nm2) => {
      const w = lh * img.width / img.height;
      pg.drawImage(img, { x, y: H - 40 - lh, width: w, height: lh });
      const tx = x + w + 10;
      spaced(label, tx, H - 52, F.bold, 7, C.ochreInk, 1.1);
      text(nm1, tx, H - 66, F.bold, 10.5, C.green);
      text(nm2, tx, H - 79, F.bold, 10.5, C.green);
      return tx + Math.max(tw(nm1, F.bold, 10.5), tw(nm2, F.bold, 10.5));
    };
    const end1 = logo(iIAAH, L, 'ORGANISED BY', 'Indian Association for', 'Adolescent Health');
    pg.drawLine({ start: { x: end1 + 18, y: H - 42 }, end: { x: end1 + 18, y: H - 88 }, thickness: 0.8, color: rgb(C.line) });
    logo(iRAK, end1 + 36, 'IN COLLABORATION WITH', 'Rajkumari Amrit Kaur', 'College of Nursing, New Delhi');

    // optional participant photograph (a circular PNG prepared in the browser)
    if (d.photo) {
      try {
        const ph = await pdf.embedPng(d.photo);
        const pr = 62, pcx = R - pr - 6, pcy = H - 196;
        pg.drawEllipse({ x: pcx, y: pcy, xScale: pr + 7, yScale: pr + 7, color: rgb(C.white), borderColor: rgb(C.ochre), borderWidth: 2.2 });
        pg.drawImage(ph, { x: pcx - pr, y: pcy - pr, width: pr * 2, height: pr * 2 });
        pg.drawEllipse({ x: pcx, y: pcy, xScale: pr, yScale: pr, borderColor: rgb(C.green), borderWidth: 1.2 });
      } catch (e) { /* skip an unreadable photo */ }
    }

    let y = H - 158;
    spaced('CERTIFICATE', L, y, F.black, 50, C.green, 4);
    y -= 34;
    text('of Participation', L + 2, y, F.serifSI, 28, C.ochre);

    y -= 48;
    text('This is to certify that', L + 2, y, F.body, 15, C.muted);
    y -= 46;
    const name = String(d.name || '').trim();
    let ns = 42;
    while (ns > 18 && tw(name, F.serifB, ns) > MW) ns -= 1;
    text(name, L, y, F.serifB, ns, C.ink);
    y -= 16;
    pg.drawRectangle({ x: L + 2, y, width: 70, height: 4, color: rgb(C.ochre) });
    pg.drawRectangle({ x: L + 76, y, width: 14, height: 4, color: rgb(C.green) });

    y -= 30;
    const role = String(d.role || 'Delegate').trim();
    const art = /^[aeiou]/i.test(role) ? 'an ' : 'a ';
    const ev = d.eventTitle || '2nd International Conference on Youth & Adolescent Health (ICYAH 2027)';
    const S = 14.5;
    const runs = [
      { t: 'has participated as ' + art, f: F.body, s: S, c: C.ink },
      { t: role, f: F.bold, s: S, c: C.green },
      { t: ' in the ', f: F.body, s: S, c: C.ink },
      { t: ev, f: F.bold, s: S, c: C.ink },
      { t: ' on the theme ', f: F.body, s: S, c: C.ink },
      { t: '\u201CHealthy Adolescents for Sustainable Future: Integrating Health, Culture & Society\u201D', f: F.serifI, s: S + 0.5, c: C.green },
      { t: ', held on ' + (d.eventDates || '8\u20139 January 2027') + ' at Rajkumari Amrit Kaur College of Nursing, New\u00A0Delhi.', f: F.body, s: S, c: C.ink },
    ];
    for (const line of layout(runs, MW)) {
      let x = L + 2;
      for (const r of line) { if (!/^\s+$/.test(r.t)) text(r.t, x, y, r.f, r.s, r.c); x += r.w; }
      y -= 22;
    }

    const n = SIGNATORIES.length, colW = (MW - 30 * (n - 1)) / n, sy = 92;
    for (let i = 0; i < n; i++) {
      const s = SIGNATORIES[i];
      const x0 = L + i * (colW + 30);
      const sb = s.sig ? await fetchBytes(s.sig, true) : null;
      if (sb) {
        try {
          const si = await pdf.embedPng(sb);
          const sh = 38, sw = Math.min(colW - 10, sh * si.width / si.height);
          pg.drawImage(si, { x: x0 + 2, y: sy + 4, width: sw, height: sw * si.height / si.width });
        } catch (e) { /* ignore a bad image */ }
      }
      pg.drawLine({ start: { x: x0, y: sy }, end: { x: x0 + colW, y: sy }, thickness: 0.9, color: rgb(C.ink) });
      text(s.name, x0, sy - 17, F.bold, 12.5, C.ink);
      text(s.title, x0, sy - 31, F.body, 10, C.muted);
    }

    const issued = new Date(d.issuedAt || Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
    text('Issued on ' + issued, L, 26, F.body, 9, C.muted);
    text('www.icyah.org', R - tw('www.icyah.org', F.bold, 9), 26, F.bold, 9, C.green);
    pg.drawRectangle({ x: BW, y: 0, width: W - BW, height: 6, color: rgb(C.green) });
    pg.drawRectangle({ x: BW, y: H - 6, width: W - BW, height: 6, color: rgb(C.green) });

    return pdf.save();
  }

  function download(bytes, filename) {
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return blob;
  }
  window.ICYAHCert = { build, download, SIGNATORIES };
})();
