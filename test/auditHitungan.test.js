// Regression tests for the calculation audit of 23/11 (orders, stock, Excel, ad suggestions).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Real schema (db.js) in a throwaway folder; no credentials, no network.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-hitungan-'));
process.env.DATA_DIR = dataDir;
const db = require('../db');
const { bacaItemPesanan, rasioPencairanToko } = require('../sinkronShopee');
const { saranBeliLagi } = require('../stokSaran');
const { kelompokkan } = require('../eksporData');
const { saranIklan } = require('../public/saranIklan');
const { geserHari, hariIniWib } = require('../util');

after(() => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

test('a paid-out order that is now cancelled counts like a return and stays out of the shop payout ratio', () => {
  const hariIni = hariIniWib(), kemarin = geserHari(hariIni, -1);
  const pesanan = db.prepare('INSERT INTO api_pesanan (order_sn, shop_id, waktu_pesanan, tanggal_dilepaskan, escrow_amount) VALUES (?, ?, ?, ?, ?)');
  const item = db.prepare(`INSERT INTO api_pesanan_item (order_sn, baris, id_produk, nama_produk, nama_model, jumlah, harga_produk, total_penghasilan)
    VALUES (?, 0, 'P', 'Produk', '', 1, 100000, ?)`);
  const order = db.prepare('INSERT INTO api_order (order_sn, shop_id, tanggal_pesanan, status) VALUES (?, ?, ?, ?)');
  pesanan.run('A', '1', kemarin, kemarin, 0); item.run('A', 0); order.run('A', '1', kemarin, 'CANCELLED');
  pesanan.run('B', '1', kemarin, kemarin, 80000); item.run('B', 80000); order.run('B', '1', kemarin, 'COMPLETED');
  const rows = bacaItemPesanan(db, '1', kemarin, kemarin, 0.8);
  assert.deepEqual(rows.map((r) => [r.noPesanan, r.dikembalikan]).sort(), [['A', true], ['B', false]]);
  assert.equal(rasioPencairanToko(db, '1'), 0.8); // was 0.4 with the cancelled order inside
  for (const t of ['api_pesanan', 'api_pesanan_item', 'api_order']) db.prepare(`DELETE FROM ${t}`).run();
});

test('Beli lagi profit includes return balances, like the Kalkulator, Dashboard and Excel', () => {
  const hariIni = '2026-11-17';
  const produk = [{ idProduk: 'R', nama: 'Rok', status: 'NORMAL', dihitung: 'dihitung', hpp: 50000 }];
  const varianStok = [{ id_produk: 'R', model_id: 'a', nama_varian: 'Hitam', stok: 1, status: 'MODEL_NORMAL' }];
  const baris = (dikembalikan, bayar) => ({ idProduk: 'R', modelId: 'a', namaModel: 'Hitam', jumlah: 1, waktuPesanan: '2026-11-10',
    totalPenghasilan: bayar, dikembalikan });
  const items = [...Array(6)].map(() => baris(false, 60000)).concat([baris(true, -40000), baris(true, -40000)]);
  const h = saranBeliLagi({ produk, varianStok, items, petaHpp: new Map([['R', 50000]]), hariIni });
  // 6 × (60 rb − 50 rb) − 2 × 40 rb = −20 rb in 30 days: a loss, so "jangan beli lagi".
  assert.deepEqual([h.beli.length, h.jangan.length], [0, 1]);
});

test('Excel groups without any HPP row use the overall margin, not 0%', () => {
  const it = (d, bayar, hpp) => ({ waktuPesanan: d, noPesanan: d, jumlah: 1, hargaProduk: bayar, totalPenghasilan: bayar,
    hpp, hppTotal: hpp, untung: hpp === null ? null : bayar - hpp, dikembalikan: false, perkiraan: false });
  const items = [it('2026-11-01', 100000, 70000), it('2026-11-02', 100000, null)];
  const perHari = kelompokkan(items, (d) => d, 0.3);
  assert.equal(perHari.get('2026-11-01').untungPerkiraan, 30000);
  assert.equal(perHari.get('2026-11-02').untungPerkiraan, 30000); // was 0
  assert.equal(kelompokkan(items, (d) => d.slice(0, 7)).get('2026-11').untungPerkiraan, 60000); // daily rows now add up to this
});

test('Ganti counts spend dates once even when one product runs two ads on the same days', () => {
  const hariIni = '2026-11-20';
  const perHari = (n) => Object.fromEntries([...Array(n)].map((_, i) => [geserHari(hariIni, -8 - i), { biaya: 30000, omzetLangsung: 10000 }]));
  const ekonomi = { P: { roasImpas: 4, marginPerRp: 0.25, tingkatCair: 1 } };
  const iklan = (id, n) => ({ kodeProduk: 'P', namaProduk: 'Produk', status: 'Berjalan', targetRoas: 5, perHari: perHari(n), idKampanye: id });
  // Two ads on the same 5 dates = 5 spend days, below the 10-day minimum.
  assert.equal(saranIklan([], [iklan(1, 5), iklan(2, 5)], hariIni, ekonomi).ganti.length, 0);
  // One ad with 10 spend days and a big loss is replaced.
  assert.equal(saranIklan([], [iklan(1, 10)], hariIni, ekonomi).ganti.length, 1);
});
