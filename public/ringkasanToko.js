/* Dashboard numbers for one date range: totals, one row per day, products ranked by profit.
   Pure (loads in Node for tests and in the browser). Maths: notes/calculations.md "Dashboard". */
(function (root) {
  const geser = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

  // Periods end yesterday (today is still running). kode: '7' | '30' | 'bulan'.
  // Pembanding: the same number of days just before; for 'bulan' the same dates of last month.
  // On the 1st there is no day of this month yet, so 'bulan' shows all of last month.
  function periodeDashboard(kode, hariIni) {
    const sampai = geser(hariIni, -1);
    if (kode === 'bulan') {
      const awal = `${sampai.slice(0, 7)}-01`;
      const awalLalu = `${geser(awal, -1).slice(0, 7)}-01`;
      const hari = Number(sampai.slice(8, 10));
      const akhirLalu = geser(awal, -1);
      const sampaiLalu = Number(akhirLalu.slice(8, 10)) < hari ? akhirLalu : `${awalLalu.slice(0, 8)}${sampai.slice(8, 10)}`;
      return { dari: awal, sampai, pembanding: { dari: awalLalu, sampai: sampaiLalu } };
    }
    const n = kode === '30' ? 30 : 7;
    const dari = geser(sampai, 1 - n);
    return { dari, sampai, pembanding: { dari: geser(dari, -n), sampai: geser(dari, -1) } };
  }

  // items: order rows from /api/pesanan (hitungMargin). biayaHarian: { iso: store ad spend } (all ads).
  // Rows without HPP get the margin of the rows with HPP in the same range (like the weekly card).
  // Returned rows: their payout balance counts as profit, their HPP is assumed back in stock.
  function ringkasToko(items, biayaHarian, dari, sampai) {
    const hari = new Map();
    for (let d = dari; d <= sampai; d = geser(d, 1)) {
      hari.set(d, { tanggal: d, omzet: 0, penghasilan: 0, penghasilanDiketahui: 0, untungDiketahui: 0, retur: 0,
        biayaIklan: 0, pesanan: new Set(), pcs: 0, perkiraan: false });
    }
    const produk = new Map();
    const semuaPesanan = new Set();
    let pcsTanpaHpp = 0, adaPesanan = false;
    for (const it of items || []) {
      const h = hari.get(String(it.waktuPesanan || '').slice(0, 10));
      if (!h) continue;
      adaPesanan = true;
      const bayar = it.totalPenghasilan || 0;
      if (it.dikembalikan) { h.retur += bayar; continue; }
      h.omzet += it.hargaProduk || 0;
      h.pcs += it.jumlah || 0;
      h.penghasilan += bayar;
      h.pesanan.add(it.noPesanan);
      semuaPesanan.add(it.noPesanan);
      if (it.perkiraan) h.perkiraan = true;
      const punyaHpp = it.hpp !== null && it.hpp !== undefined && it.untung !== null && it.untung !== undefined;
      if (punyaHpp) { h.penghasilanDiketahui += bayar; h.untungDiketahui += it.untung; } else pcsTanpaHpp += it.jumlah || 0;
      let p = produk.get(it.idProduk);
      if (!p) { p = { idProduk: it.idProduk, nama: it.namaProduk || it.idProduk, pcs: 0, omzet: 0, untung: 0, tanpaHpp: 0 }; produk.set(it.idProduk, p); }
      p.pcs += it.jumlah || 0;
      p.omzet += it.hargaProduk || 0;
      if (punyaHpp) p.untung += it.untung; else p.tanpaHpp += it.jumlah || 0;
    }
    let adaIklan = false, hariTanpaIklan = 0;
    for (const h of hari.values()) {
      const b = biayaHarian && biayaHarian[h.tanggal];
      if (Number.isFinite(b)) { h.biayaIklan = b; adaIklan = true; } else hariTanpaIklan += 1;
    }
    const t = { omzet: 0, penghasilan: 0, penghasilanDiketahui: 0, untungDiketahui: 0, retur: 0, biayaIklan: 0, pcs: 0 };
    for (const h of hari.values()) for (const f of Object.keys(t)) t[f] += h[f];
    const margin = t.penghasilanDiketahui ? t.untungDiketahui / t.penghasilanDiketahui : 0;
    const untungKotor = (h) => h.untungDiketahui + (h.penghasilan - h.penghasilanDiketahui) * margin + h.retur;
    const harian = [...hari.values()].map((h) => {
      const kotor = untungKotor(h);
      return { tanggal: h.tanggal, omzet: h.omzet, penghasilan: h.penghasilan, pesanan: h.pesanan.size, pcs: h.pcs, biayaIklan: h.biayaIklan,
        untungKotor: kotor, untungBersih: kotor - h.biayaIklan, perkiraan: h.perkiraan };
    });
    const kotor = untungKotor(t);
    const danaShopee = t.penghasilan + t.retur;
    return {
      dari, sampai, adaPesanan, adaIklan, hariTanpaIklan: adaIklan ? hariTanpaIklan : 0, harian,
      omzet: t.omzet, pesanan: semuaPesanan.size, pcs: t.pcs,
      danaShopee, modal: danaShopee - kotor, biayaIklan: t.biayaIklan, untungKotor: kotor, untungBersih: kotor - t.biayaIklan,
      // Share of payout whose profit is estimated (no HPP); shown as a note when large.
      bagianTanpaHpp: t.penghasilan ? (t.penghasilan - t.penghasilanDiketahui) / t.penghasilan : 0, pcsTanpaHpp,
      adaPerkiraan: harian.some((h) => h.perkiraan),
      porsiIklan: t.omzet > 0 ? t.biayaIklan / t.omzet : null,
      produk: [...produk.values()].filter((p) => !p.tanpaHpp).sort((a, b) => b.untung - a.untung),
    };
  }

  const api = { periodeDashboard, ringkasToko };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RingkasanToko = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
