// HPP per baris. Satu tempat untuk semua yang memakai HPP: untung per pesanan (server.js hitungMargin),
// iklan (petaHppUntukIklan), stok (sinkronStok.js / stokSaran.js) dan Excel. Kode/jenis dibaca dari nama
// varian (public/kodeVarian.js).
// - Listing dengan ≥ 2 kode barang ("multi jenis", user 23/11): TIAP jenis diisi sendiri (tabel hpp_kode,
//   kunci = kode, atau nama varian kalau tidak ada kodenya). HPP produk tidak pernah dipakai; jenis yang
//   belum diisi = belum ada HPP.
// - Listing lain: HPP kode kalau ada (mis. satu kode diisi khusus), kalau tidak HPP produk (product_hpp).
const { kodeVarian, kunciJenis } = require('./public/kodeVarian');

// Semua nama varian yang pernah tercatat per produk: stok sekarang + semua pesanan tersimpan.
function namaVarianPerProduk(db) {
  const hasil = new Map();
  const rows = db.prepare(`SELECT DISTINCT id_produk, nama_varian AS nama FROM stok_varian
    UNION SELECT DISTINCT id_produk, nama_model FROM api_order_item
    UNION SELECT DISTINCT id_produk, nama_model FROM api_pesanan_item`).all();
  for (const r of rows) {
    if (!r.id_produk) continue;
    if (!hasil.has(r.id_produk)) hasil.set(r.id_produk, new Set());
    hasil.get(r.id_produk).add(r.nama || '');
  }
  return hasil;
}

// Peta HPP dari database. hppVarian(idProduk, namaVarian) → HPP per pcs atau null (belum diisi).
function bacaPetaHpp(db) {
  const produk = new Map(db.prepare('SELECT id_produk, hpp FROM product_hpp').all().map((r) => [r.id_produk, r.hpp]));
  const kode = new Map();
  for (const r of db.prepare('SELECT id_produk, kode, hpp FROM hpp_kode').all()) {
    if (!kode.has(r.id_produk)) kode.set(r.id_produk, new Map());
    kode.get(r.id_produk).set(r.kode, r.hpp);
  }
  // Jenis per produk (kunci → true kalau kunci itu kode barang). Multi jenis = ≥ 2 kode barang.
  const jenisSemua = new Map();
  const tambah = (id, kunci, adalahKode) => {
    if (!kunci) return;
    if (!jenisSemua.has(id)) jenisSemua.set(id, new Map());
    const m = jenisSemua.get(id);
    m.set(kunci, m.get(kunci) || adalahKode);
  };
  for (const [id, nama] of namaVarianPerProduk(db)) for (const n of nama) tambah(id, kunciJenis(n), !!kodeVarian(n));
  for (const [id, m] of kode) for (const k of m.keys()) tambah(id, k, kodeVarian(k) === k);
  const multiJenis = new Set([...jenisSemua].filter(([, m]) => [...m.values()].filter(Boolean).length >= 2).map(([id]) => id));
  const multi = (id) => multiJenis.has(id);

  function hppVarian(idProduk, namaVarian) {
    const perKode = kode.get(idProduk);
    if (multi(idProduk)) {
      const k = kunciJenis(namaVarian);
      return k && perKode && perKode.has(k) ? perKode.get(k) : null;
    }
    const k = kodeVarian(namaVarian);
    if (k && perKode && perKode.has(k)) return perKode.get(k);
    return produk.has(idProduk) ? produk.get(idProduk) : null;
  }
  // Jenis listing multi: [{ kunci, kode: true/false, hpp }] (urut kode dulu, lalu nama). Kosong untuk listing biasa.
  const jenis = (idProduk) => (multi(idProduk)
    ? [...jenisSemua.get(idProduk)].map(([kunci, adalahKode]) => ({ kunci, kode: adalahKode, hpp: (kode.get(idProduk) || new Map()).get(kunci) ?? null }))
      .sort((a, b) => (b.kode - a.kode) || a.kunci.localeCompare(b.kunci))
    : []);
  return {
    produk,
    kode,
    hppVarian,
    multi,
    multiJenis,
    jenis,
    // Ada HPP apa pun yang dipakai — untuk daftar "belum ada HPP". Listing multi: semua jenis terisi.
    adaHpp: (idProduk) => (multi(idProduk) ? jenis(idProduk).every((j) => j.hpp !== null) : produk.has(idProduk) || kode.has(idProduk)),
  };
}

module.exports = { bacaPetaHpp, kodeVarian, kunciJenis };
