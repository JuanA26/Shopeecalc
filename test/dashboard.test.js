const { test } = require('node:test');
const assert = require('node:assert/strict');
const { periodeDashboard, ringkasToko } = require('../public/ringkasanToko');

test('Dashboard periods end yesterday and compare with the same length before (or the same dates last month)', () => {
  assert.deepEqual(periodeDashboard('7', '2026-11-23'),
    { dari: '2026-11-16', sampai: '2026-11-22', pembanding: { dari: '2026-11-09', sampai: '2026-11-15' } });
  assert.deepEqual(periodeDashboard('30', '2026-11-23'),
    { dari: '2026-10-24', sampai: '2026-11-22', pembanding: { dari: '2026-09-24', sampai: '2026-10-23' } });
  assert.deepEqual(periodeDashboard('bulan', '2026-11-23'),
    { dari: '2026-11-01', sampai: '2026-11-22', pembanding: { dari: '2026-10-01', sampai: '2026-10-22' } });
  // 31 March: last month has only 28 days → whole February.
  assert.deepEqual(periodeDashboard('bulan', '2027-04-01').pembanding, { dari: '2027-02-01', sampai: '2027-02-28' });
  assert.deepEqual(periodeDashboard('bulan', '2026-03-31').pembanding, { dari: '2026-02-01', sampai: '2026-02-28' });
  // On the 1st: no day of this month yet → all of last month vs the month before.
  assert.deepEqual(periodeDashboard('bulan', '2026-12-01'),
    { dari: '2026-11-01', sampai: '2026-11-30', pembanding: { dari: '2026-10-01', sampai: '2026-10-30' } });
});

test('Dashboard totals: payout − HPP − ads, rows without HPP get the margin of the others, returns count their balance', () => {
  const items = [
    // Day 1: product A with HPP (payout 80k, HPP 50k → profit 30k), order 1.
    { noPesanan: 'o1', idProduk: 'A', namaProduk: 'Kaos', waktuPesanan: '2026-11-01', hargaProduk: 100000, totalPenghasilan: 80000, jumlah: 2, hpp: 25000, untung: 30000 },
    // Day 1: product B without HPP (payout 40k → profit at A's margin 30/80 = 15k), same order.
    { noPesanan: 'o1', idProduk: 'B', namaProduk: 'Rok', waktuPesanan: '2026-11-01', hargaProduk: 50000, totalPenghasilan: 40000, jumlah: 1, hpp: null, untung: null },
    // Day 2: returned row: its balance (−5k) is profit, not sales.
    { noPesanan: 'o2', idProduk: 'A', namaProduk: 'Kaos', waktuPesanan: '2026-11-02', hargaProduk: 50000, totalPenghasilan: -5000, jumlah: 1, hpp: 25000, untung: -5000, dikembalikan: true },
    // Outside the range: ignored.
    { noPesanan: 'o3', idProduk: 'A', namaProduk: 'Kaos', waktuPesanan: '2026-11-03', hargaProduk: 50000, totalPenghasilan: 40000, jumlah: 1, hpp: 25000, untung: 15000 },
  ];
  const r = ringkasToko(items, { '2026-11-01': 10000, '2026-11-02': 4000 }, '2026-11-01', '2026-11-02');
  assert.equal(r.omzet, 150000);
  assert.equal(r.pesanan, 1);
  assert.equal(r.pcs, 3);
  assert.equal(r.danaShopee, 115000); // 80k + 40k − 5k
  assert.equal(r.untungKotor, 40000); // 30k + 15k − 5k
  assert.equal(r.modal, 75000);       // 115k − 40k
  assert.equal(r.biayaIklan, 14000);
  assert.equal(r.untungBersih, 26000);
  assert.equal(r.danaShopee - r.modal - r.biayaIklan, r.untungBersih);
  assert.equal(r.hariTanpaIklan, 0);
  assert.equal(r.pcsTanpaHpp, 1);
  assert.ok(Math.abs(r.bagianTanpaHpp - 1 / 3) < 1e-9);
  assert.ok(Math.abs(r.porsiIklan - 14000 / 150000) < 1e-9);
  assert.deepEqual(r.harian.map((h) => [h.tanggal, h.untungBersih, h.pesanan]), [['2026-11-01', 35000, 1], ['2026-11-02', -9000, 0]]);
  // Products ranked by profit before ads; B has no HPP so it is not ranked.
  assert.deepEqual(r.produk.map((p) => [p.idProduk, p.untung, p.pcs]), [['A', 30000, 2]]);
});

test('Dashboard without ad data shows profit before ads; a day missing from the ad data is counted', () => {
  const items = [{ noPesanan: 'o1', idProduk: 'A', waktuPesanan: '2026-11-01', hargaProduk: 100, totalPenghasilan: 80, jumlah: 1, hpp: 50, untung: 30 }];
  const tanpa = ringkasToko(items, null, '2026-11-01', '2026-11-02');
  assert.equal(tanpa.adaIklan, false);
  assert.equal(tanpa.untungBersih, 30);
  assert.equal(tanpa.hariTanpaIklan, 0);
  const sebagian = ringkasToko(items, { '2026-11-01': 10 }, '2026-11-01', '2026-11-02');
  assert.equal(sebagian.adaIklan, true);
  assert.equal(sebagian.hariTanpaIklan, 1);
  assert.equal(sebagian.untungBersih, 20);
  assert.equal(ringkasToko([], null, '2026-11-01', '2026-11-01').adaPesanan, false);
});
