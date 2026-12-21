/* ICYAH 2027 e-certificate builder (runs in the browser).
   Needs: /assets/pt/vendor/pdf-lib.min.js, fontkit.umd.min.js, qrcode.js
   Usage: const bytes = await ICYAHCert.build({ name, role, certNo, verifyUrl, issuedAt }); */
(function () {
  const BASE = '/assets/pt/';
  // Signatories printed on the certificate. A signature image is used when `sig` is set and the file exists.
  const SIGNATORIES = [
    { name: 'Dr. Prema Bali', title: 'Founder & President, IAAH', sig: 'img/sig-1.png' },
    { name: 'Dr. Jugal Kishore', title: 'Organising Chairperson, ICYAH 2027', sig: 'img/sig-2.png' },
    { name: 'Mrs. Sarita Shokandha', title: 'Organising Co-Chairperson, ICYAH 2027', sig: 'img/sig-3.png' },
  ];
  const C = {
    paper: [251, 248, 241], green: [30, 74, 56], green2: [46, 106, 80], ochre: [212, 151, 42], ink: [21, 36, 29], muted: [76, 90, 82],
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

  function qrMatrix(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q;
  }

  async function build(d) {
    const { PDFDocument, degrees } = PDFLib;
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    pdf.setTitle('ICYAH 2027 Certificate - ' + d.name);
    pdf.setAuthor('Indian Association for Adolescent Health');
    pdf.setSubject('Certificate ' + d.certNo);
    pdf.setCreator('www.icyah.org');
    const [fSemi, fBold, fItal, fBody, fBodyB, iaah, rak, emblem] = await Promise.all([
      fetchBytes('fonts/Fraunces_600SemiBold.ttf'), fetchBytes('fonts/Fraunces_700Bold.ttf'), fetchBytes('fonts/Fraunces_400Regular_Italic.ttf'),
      fetchBytes('fonts/Manrope_500Medium.ttf'), fetchBytes('fonts/Manrope_700Bold.ttf'),
      fetchBytes('img/iaah.png'), fetchBytes('img/rak.png'), fetchBytes('img/emblem.png'),
    ]);
    const F = {
      semi: await pdf.embedFont(fSemi, { subset: true }), bold: await pdf.embedFont(fBold, { subset: true }),
      ital: await pdf.embedFont(fItal, { subset: true }), body: await pdf.embedFont(fBody, { subset: true }),
      bodyB: await pdf.embedFont(fBodyB, { subset: true }),
    };
    const W = 841.89, H = 595.28;
    const pg = pdf.addPage([W, H]);
    const center = (text, font, size, y, color = C.ink, opts = {}) => {
      const w = font.widthOfTextAtSize(text, size) + (opts.spacing || 0) * (text.length - 1);
      if (opts.spacing) {
        let x = (W - w) / 2;
        for (const ch of text) { pg.drawText(ch, { x, y, size, font, color: rgb(color) }); x += font.widthOfTextAtSize(ch, size) + opts.spacing; }
      } else pg.drawText(text, { x: (W - w) / 2, y, size, font, color: rgb(color) });
      return w;
    };
    const fit = (text, font, max, maxW) => { let s = max; while (s > 10 && font.widthOfTextAtSize(text, s) > maxW) s -= 0.5; return s; };

    // paper and frame
    pg.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(C.paper) });
    pg.drawRectangle({ x: 16, y: 16, width: W - 32, height: H - 32, borderColor: rgb(C.green), borderWidth: 3 });
    pg.drawRectangle({ x: 25, y: 25, width: W - 50, height: H - 50, borderColor: rgb(C.ochre), borderWidth: 0.8 });
    for (const [x, y] of [[25, 25], [W - 25, 25], [25, H - 25], [W - 25, H - 25]]) {
      pg.drawRectangle({ x: x - 5, y: y - 5, width: 10, height: 10, color: rgb(C.ochre), rotate: degrees(45), xSkew: degrees(0) });
    }
    // soft corner bands
    pg.drawRectangle({ x: 25, y: H - 31, width: W - 50, height: 6, color: rgb(C.green) });
    pg.drawRectangle({ x: 25, y: 25, width: W - 50, height: 6, color: rgb(C.green) });

    // logos
    const img = async (bytes) => pdf.embedPng(bytes);
    const [iI, iR, iE] = [await img(iaah), await img(rak), await img(emblem)];
    const lh = 66;
    pg.drawImage(iI, { x: 62, y: H - 50 - lh, width: lh * iI.width / iI.height, height: lh });
    const rw = lh * 1.15 * iR.width / iR.height;
    pg.drawImage(iR, { x: W - 62 - rw, y: H - 50 - lh * 1.0, width: rw, height: lh * 1.0 * 1 });
    const eh = 62, ew = eh * iE.width / iE.height;
    pg.drawImage(iE, { x: (W - ew) / 2, y: H - 46 - eh, width: ew, height: eh });

    center('INDIAN ASSOCIATION FOR ADOLESCENT HEALTH', F.bodyB, 10.5, H - 128, C.green, { spacing: 1.6 });
    center('in collaboration with Rajkumari Amrit Kaur College of Nursing, New Delhi', F.body, 9.5, H - 143, C.muted);

    center('Certificate of Participation', F.semi, 36, H - 190, C.green);
    pg.drawRectangle({ x: W / 2 - 40, y: H - 204, width: 80, height: 1.6, color: rgb(C.ochre) });

    center('This is to certify that', F.ital, 14, H - 232, C.muted);
    const name = String(d.name || '').trim();
    const ns = fit(name, F.bold, 30, 560);
    const nw = center(name, F.bold, ns, H - 270, C.ink);
    pg.drawLine({ start: { x: (W - Math.max(nw + 60, 320)) / 2, y: H - 280 }, end: { x: (W + Math.max(nw + 60, 320)) / 2, y: H - 280 }, thickness: 0.7, color: rgb(C.ochre) });

    const role = String(d.role || 'Delegate').trim();
    const a1 = 'has participated as a' + (/^[aeiou]/i.test(role) ? 'n ' : ' '), a2 = ' in the';
    const s1 = 12.5;
    const w1 = F.body.widthOfTextAtSize(a1, s1), w2 = F.bodyB.widthOfTextAtSize(role, s1), w3 = F.body.widthOfTextAtSize(a2, s1);
    let x = (W - (w1 + w2 + w3)) / 2;
    const y1 = H - 304;
    pg.drawText(a1, { x, y: y1, size: s1, font: F.body, color: rgb(C.ink) }); x += w1;
    pg.drawText(role, { x, y: y1, size: s1, font: F.bodyB, color: rgb(C.green) }); x += w2;
    pg.drawText(a2, { x, y: y1, size: s1, font: F.body, color: rgb(C.ink) });

    const ev = d.eventTitle || '2nd International Conference on Youth & Adolescent Health (ICYAH 2027)';
    center(ev, F.semi, fit(ev, F.semi, 17, 700), H - 328, C.green);
    center('\u201CHealthy Adolescents for Sustainable Future: Integrating Health, Culture & Society\u201D', F.ital, 12, H - 348, C.ink);
    center('held on ' + (d.eventDates || '8\u20139 January 2027') + ' at Rajkumari Amrit Kaur College of Nursing, Lajpat Nagar IV, New Delhi.', F.body, 11.5, H - 372, C.muted);

    // signatures
    const n = SIGNATORIES.length, colW = 190, gap = (W - 2 * 150 - n * colW) / Math.max(1, n - 1);
    const sy = 146;
    for (let i = 0; i < n; i++) {
      const s = SIGNATORIES[i];
      const cx = 150 + i * (colW + gap) + colW / 2;
      const sb = s.sig ? await fetchBytes(s.sig, true) : null;
      if (sb) {
        try {
          const si = await pdf.embedPng(sb);
          const sh = 34, sw = Math.min(150, sh * si.width / si.height);
          pg.drawImage(si, { x: cx - sw / 2, y: sy + 4, width: sw, height: sw * si.height / si.width });
        } catch (e) { /* ignore a bad image */ }
      }
      pg.drawLine({ start: { x: cx - 78, y: sy }, end: { x: cx + 78, y: sy }, thickness: 0.6, color: rgb(C.ink) });
      const nm = s.name, tt = s.title;
      pg.drawText(nm, { x: cx - F.bodyB.widthOfTextAtSize(nm, 10.5) / 2, y: sy - 14, size: 10.5, font: F.bodyB, color: rgb(C.ink) });
      pg.drawText(tt, { x: cx - F.body.widthOfTextAtSize(tt, 8.6) / 2, y: sy - 26, size: 8.6, font: F.body, color: rgb(C.muted) });
    }

    // verification QR and certificate number
    const q = qrMatrix(d.verifyUrl || ('https://www.icyah.org/verify/?c=' + d.certNo));
    const cnt = q.getModuleCount(), qs = 50, cell = qs / cnt, qx = 44, qy = 40;
    pg.drawRectangle({ x: qx - 3, y: qy - 3, width: qs + 6, height: qs + 6, color: PDFLib.rgb(1, 1, 1) });
    for (let r = 0; r < cnt; r++) for (let c = 0; c < cnt; c++) {
      if (q.isDark(r, c)) pg.drawRectangle({ x: qx + c * cell, y: qy + qs - (r + 1) * cell, width: cell + 0.05, height: cell + 0.05, color: rgb(C.ink) });
    }
    pg.drawText('Certificate no. ' + d.certNo, { x: qx + qs + 10, y: qy + 30, size: 8.5, font: F.bodyB, color: rgb(C.ink) });
    pg.drawText('Verify at www.icyah.org/verify', { x: qx + qs + 10, y: qy + 18, size: 8, font: F.body, color: rgb(C.muted) });
    const issued = new Date(d.issuedAt || Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
    const it = 'Issued on ' + issued;
    pg.drawText(it, { x: W - 44 - F.body.widthOfTextAtSize(it, 8.5), y: qy + 24, size: 8.5, font: F.body, color: rgb(C.muted) });
    pg.drawText('www.icyah.org', { x: W - 44 - F.bodyB.widthOfTextAtSize('www.icyah.org', 8.5), y: qy + 12, size: 8.5, font: F.bodyB, color: rgb(C.green) });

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
