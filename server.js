require('dotenv').config();
// Node mencetak "ExperimentalWarning: SQLite ..." tiap start dan log server menghitungnya sebagai error.
// Buang hanya peringatan itu (harus sebelum node:sqlite dimuat oleh ./db); peringatan lain tetap tampil.
const emitWarningAsli = process.emitWarning;
process.emitWarning = function (peringatan, ...args) {
  const jenis = typeof args[0] === 'string' ? args[0] : args[0] && args[0].type;
  if (jenis === 'ExperimentalWarning' && /SQLite/i.test(String(peringatan && peringatan.message || peringatan))) return;
  return emitWarningAsli.call(process, peringatan, ...args);
};
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');

const db = require('./db');
// Pasang paling awal supaya semua console.* (termasuk saat start) ikut tersimpan.
const logServer = require('./logServer').pasangLogServer(db);
const { parseCsvLine, parseShopeeAdsCsv, hitungAnalisisIklan, RASIO_PENCAIRAN_DEFAULT, TINGKAT_CAIR_DEFAULT } = require('./analisisIklan');
const shopeeApi = require('./shopeeApi');
const { sinkronkan, bacaItemPesanan, rasioPencairanToko, tingkatCairTerukur, modeEscrow, isiAntreanUlang, STATUS_BUKAN_PENJUALAN } = require('./sinkronShopee');
const { sinkronIklan, kampanyeDariDb } = require('./sinkronIklan');
const { sinkronStok, BATAS_STOK_TIDAK_WAJAR } = require('./sinkronStok');
const { hitungStokLengkap, ATURAN_STOK } = require('./stokSaran');
const { susunEkspor } = require('./eksporData');
const { perkiraanMingguTerakhir, gagalSetelahTujuhHari, cekHargaMultiPcs } = require('./cekData');
const { buatXlsx } = require('./xlsx');
const { bacaPetaHpp, kodeVarian, kunciJenis } = require('./hppKode');
const { namaJenis } = require('./public/kodeVarian');
const SesiSqlite = require('./sesiSqlite');
const { hariIniWib, geserHari, tanggalValid, escapeHtml, angkaHpp } = require('./util');

const app = express();
const PORT = process.env.PORT || 3000;
const VERSI = (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || 'lokal').slice(0, 7);
// Akun "baca saja" (mis. untuk agen/Claude): bisa melihat semua, tidak bisa mengubah apa pun.
// Env AKUN_BACA_SAJA = daftar username dipisah koma; akunnya sendiri dibuat lewat ADMIN_ACCOUNTS.
const AKUN_BACA_SAJA = new Set(String(process.env.AKUN_BACA_SAJA || '').split(',').map((u) => u.trim()).filter(Boolean));
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

if (!process.env.SESSION_SECRET) {
  console.warn(
    '[PERINGATAN] SESSION_SECRET tidak diset di .env — memakai kunci acak sementara.\n' +
    'Ini artinya semua orang akan ter-logout setiap kali server di-restart.\n' +
    'Set SESSION_SECRET di file .env untuk produksi.'
  );
}

app.set('trust proxy', 1); // satu hop: cloudflared di juserver. req.ip = entri terakhir X-Forwarded-For (IP pengunjung asli), https dari X-Forwarded-Proto

// Bikin akun-akun login otomatis dari environment variable, kalau di-set dan akunnya
// belum ada. Berguna waktu deploy ke hosting yang tidak kasih akses shell/terminal
// (jadi tidak perlu jalankan scripts/add-user.js secara manual di server).
// Aman dijalankan berkali-kali tiap start — hanya bikin akun yang BELUM ada, tidak
// pernah menimpa password akun yang sudah ada (supaya ganti password lewat web/CLI
// tidak keindus balik oleh env var lama setiap restart).
//
// Dua cara pakai (boleh salah satu, boleh dua-duanya):
//   ADMIN_USERNAME=aaron / ADMIN_PASSWORD=... untuk satu akun
//   ADMIN_ACCOUNTS="aaron:passwordA,ibu:passwordB" untuk beberapa akun sekaligus
(function bootstrapAdmin() {
  const daftarAkun = [];

  if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
    daftarAkun.push([process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD]);
  }

  if (process.env.ADMIN_ACCOUNTS) {
    for (const pasangan of process.env.ADMIN_ACCOUNTS.split(',')) {
      const idx = pasangan.indexOf(':');
      if (idx === -1) continue;
      const username = pasangan.slice(0, idx).trim();
      const password = pasangan.slice(idx + 1).trim();
      if (username && password) daftarAkun.push([username, password]);
    }
  }

  for (const [username, password] of daftarAkun) {
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) continue;
    const hash = bcrypt.hashSync(password, 12);
    db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, hash);
    console.log(`[SETUP] Akun "${username}" dibuat otomatis dari environment variable.`);
  }
})();

// Header keamanan untuk semua respons. CSP: hanya skrip dari situs ini sendiri (tidak ada
// skrip inline), font dari Google Fonts; halaman tidak boleh dibingkai situs lain.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com', "img-src 'self' data: blob:", "connect-src 'self'", "object-src 'none'",
    "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '));
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// Permintaan yang mengubah data harus datang dari halaman aplikasi ini sendiri (lapisan tambahan
// di atas cookie SameSite=Lax). Permintaan tanpa header Origin (curl, skrip) tetap butuh login.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  let host = null;
  try { host = new URL(origin).host; } catch (_) { /* Origin "null" atau rusak */ }
  const hostKita = [req.get('host'), req.get('x-forwarded-host')].filter(Boolean);
  if (!host || !hostKita.includes(host)) return res.status(403).json({ error: 'Permintaan ditolak (bukan dari halaman aplikasi ini).' });
  next();
});

// Batas dinaikkan dari 100 kb bawaan: /api/iklan/hitung-ulang mengirim balik semua baris
// kampanye (ratusan baris × ~0,5 kb) supaya tidak perlu unggah ulang file.
app.use(express.json({ limit: '2mb' }));
// Halaman utama dengan ?v=<sidik isi file> di tiap script/stylesheet lokal. Cloudflare menyimpan JS/CSS
// di browser 4 jam; tanpa ini, setelah deploy browser bisa memakai app.js lama dengan halaman baru.
// File yang berubah → alamat baru → langsung diambil ulang. Dihitung per permintaan (murah, selalu benar).
const DIR_PUBLIK = path.join(__dirname, 'public');
function indexBerversi() {
  const html = fs.readFileSync(path.join(DIR_PUBLIK, 'index.html'), 'utf8');
  return html.replace(/(<(?:script|link)\b[^>]*?\b(?:src|href)=")([\w.-]+\.(?:js|css))(")/g, (asli, depan, file, belakang) => {
    try {
      const sidik = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR_PUBLIK, file))).digest('hex').slice(0, 10);
      return `${depan}${file}?v=${sidik}${belakang}`;
    } catch (_) {
      return asli; // file tidak ada: biarkan seperti semula
    }
  });
}
app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(indexBerversi());
});
app.use(express.static(DIR_PUBLIK));

app.use(
  session({
    name: 'smc.sid',
    secret: SESSION_SECRET,
    // Disimpan di SQLite: login tetap berlaku walau server restart (setiap deploy).
    store: new SesiSqlite(db),
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      // 'auto' = aman untuk kedua kasus: menandai cookie "Secure" saat koneksi benar-benar
      // HTTPS (langsung atau lewat reverse proxy, berkat `trust proxy` di atas), tapi tidak
      // memblokir cookie saat masih dites lokal lewat http://localhost.
      secure: 'auto',
      maxAge: 1000 * 60 * 60 * 12, // 12 jam
    },
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  // fieldSize: field teks "produkIncome" (harga & penjualan harian per produk dari file
  // Income, dikirim bersama CSV iklan) bisa beberapa ratus KB — default multer 1 MB.
  limits: { fileSize: 25 * 1024 * 1024, fieldSize: 8 * 1024 * 1024 }, // 25 MB / 8 MB
});

// ---------- Auth middleware ----------
// Selain GET, akun baca-saja hanya boleh memanggil rute yang menghitung/membaca tanpa menyimpan.
const BACA_SAJA_BOLEH_POST = new Set(['/api/ekspor', '/api/iklan/dari-shopee', '/api/iklan/hitung-ulang', '/api/iklan/upload']);
const bacaSaja = (req) => !!(req.session && AKUN_BACA_SAJA.has(req.session.username));

function requireLogin(req, res, next) {
  if (!(req.session && req.session.userId)) return res.status(401).json({ error: 'Belum login.' });
  // Termasuk memicu sinkron Shopee dan menghubungkan ulang toko (/auth/shopee/*).
  if (bacaSaja(req) && ((req.method !== 'GET' && !BACA_SAJA_BOLEH_POST.has(req.path)) || req.path.startsWith('/auth/'))) {
    return res.status(403).json({ error: 'Akun ini hanya bisa melihat (baca saja).' });
  }
  return next();
}

// ---------- Rute Auth ----------
// Batas tebak password: 10 kali gagal per IP dalam 15 menit → tunggu dulu.
const BATAS_GAGAL_LOGIN = 10;
const JEDA_GAGAL_LOGIN_MS = 15 * 60 * 1000;
const gagalLogin = new Map(); // ip → { n, sejak }
// Username salah dicek terhadap hash palsu supaya lamanya sama dengan password salah
// (tidak bisa menebak username mana yang ada dari waktu respons).
const HASH_PALSU = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const catatan = gagalLogin.get(ip);
  if (catatan && Date.now() - catatan.sejak > JEDA_GAGAL_LOGIN_MS) gagalLogin.delete(ip);
  else if (catatan && catatan.n >= BATAS_GAGAL_LOGIN) {
    return res.status(429).json({ error: 'Terlalu banyak percobaan login. Coba lagi 15 menit lagi.' });
  }

  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
  const cocok = bcrypt.compareSync(password, user ? user.password_hash : HASH_PALSU);
  if (!user || !cocok) {
    if (gagalLogin.size > 5000) gagalLogin.clear(); // jangan tumbuh tanpa batas
    const c = gagalLogin.get(ip) || { n: 0, sejak: Date.now() };
    c.n += 1;
    gagalLogin.set(ip, c);
    return res.status(401).json({ error: 'Username atau password salah.' });
  }
  gagalLogin.delete(ip);

  // Sesi baru setiap login (mencegah session fixation).
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Gagal membuat sesi login.' });
    req.session.userId = user.id;
    req.session.username = user.username;
    res.json({ ok: true, username: user.username, bacaSaja: bacaSaja(req) });
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('smc.sid');
    res.json({ ok: true });
  });
});

app.get('/api/me', (req, res) => {
  if (req.session && req.session.userId) {
    return res.json({ loggedIn: true, username: req.session.username, bacaSaja: bacaSaja(req) });
  }
  res.json({ loggedIn: false });
});

// ---------- Rute HPP (Harga Pokok Penjualan) ----------
// Simpan satu HPP; nama kosong tidak menimpa nama yang sudah ada.
const simpanHpp = db.prepare(
  `INSERT INTO product_hpp (id_produk, nama_produk, hpp, updated_at, updated_by)
   VALUES (?, ?, ?, datetime('now'), ?)
   ON CONFLICT(id_produk) DO UPDATE SET
     hpp = excluded.hpp,
     nama_produk = COALESCE(NULLIF(excluded.nama_produk, ''), product_hpp.nama_produk),
     updated_at = excluded.updated_at,
     updated_by = excluded.updated_by`
);

app.get('/api/hpp', requireLogin, (req, res) => {
  const rows = db.prepare('SELECT * FROM product_hpp ORDER BY updated_at DESC').all();
  res.json(rows);
});

app.put('/api/hpp/:idProduk', requireLogin, (req, res) => {
  const idProduk = String(req.params.idProduk || '').trim();
  const { hpp, namaProduk } = req.body || {};

  if (!idProduk) return res.status(400).json({ error: 'ID Produk wajib diisi.' });
  const hppNum = Number(hpp);
  if (!Number.isFinite(hppNum) || hppNum < 0) {
    return res.status(400).json({ error: 'Nilai HPP harus berupa angka dan tidak boleh negatif.' });
  }

  simpanHpp.run(idProduk, typeof namaProduk === 'string' ? namaProduk : '', hppNum, req.session.username);

  const row = db.prepare('SELECT * FROM product_hpp WHERE id_produk = ?').get(idProduk);
  res.json(row);
});

app.delete('/api/hpp/:idProduk', requireLogin, (req, res) => {
  const idProduk = String(req.params.idProduk || '').trim();
  db.prepare('DELETE FROM product_hpp WHERE id_produk = ?').run(idProduk);
  res.json({ ok: true });
});

// HPP per kode barang / jenis di dalam satu listing (hppKode.js). GET juga mengirim kode yang ada di stok
// sekarang (stok_varian), dan untuk listing multi jenis daftar semua jenisnya (stok sekarang, terakhir laku),
// supaya jenis yang belum laku di periode Kalkulator tetap bisa diisi.
const simpanHppKode = db.prepare(
  `INSERT INTO hpp_kode (id_produk, kode, hpp, updated_at, updated_by) VALUES (?, ?, ?, datetime('now'), ?)
   ON CONFLICT(id_produk, kode) DO UPDATE SET hpp = excluded.hpp, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
);
// Kunci dari URL/CSV: kode barang ("2190.2") atau nama jenis tanpa kode ("HITAM"), dirapikan dengan aturan
// yang sama dengan nama varian; teks lain (mis. berisi koma) ditolak.
const kunciBersih = (teks) => {
  const rapi = namaJenis(teks);
  return rapi && kunciJenis(rapi) === rapi && rapi === String(teks || '').trim().toUpperCase().replace(/\s+/g, ' ') ? rapi : null;
};

app.get('/api/hpp-kode', requireLogin, (req, res) => {
  const kode = db.prepare('SELECT * FROM hpp_kode ORDER BY id_produk, kode').all();
  const stok = {};
  const stokJenis = new Map(); // `${id}|${kunci}` → pcs di stok sekarang
  for (const v of db.prepare('SELECT id_produk, nama_varian, stok FROM stok_varian').all()) {
    const kj = kunciJenis(v.nama_varian);
    if (kj) stokJenis.set(`${v.id_produk}|${kj}`, (stokJenis.get(`${v.id_produk}|${kj}`) || 0) + (v.stok || 0));
    const k = kodeVarian(v.nama_varian);
    if (!k) continue;
    const p = stok[v.id_produk] || (stok[v.id_produk] = {});
    p[k] = (p[k] || 0) + (v.stok || 0);
  }
  const peta = bacaPetaHpp(db);
  const terakhir = new Map(); // `${id}|${kunci}` → tanggal pesanan terakhir
  if (peta.multiJenis.size) {
    const rows = db.prepare(`SELECT i.id_produk, i.nama_model, MAX(o.tanggal_pesanan) AS t FROM api_order_item i
        JOIN api_order o ON o.order_sn = i.order_sn GROUP BY i.id_produk, i.nama_model
      UNION ALL SELECT i.id_produk, i.nama_model, MAX(substr(p.waktu_pesanan, 1, 10)) FROM api_pesanan_item i
        JOIN api_pesanan p ON p.order_sn = i.order_sn GROUP BY i.id_produk, i.nama_model`).all();
    for (const r of rows) {
      if (!peta.multi(r.id_produk)) continue;
      const kk = `${r.id_produk}|${kunciJenis(r.nama_model)}`;
      if (r.t && r.t > (terakhir.get(kk) || '')) terakhir.set(kk, r.t);
    }
  }
  const jenis = {};
  for (const id of peta.multiJenis) {
    jenis[id] = peta.jenis(id).map((j) => ({ ...j, stok: stokJenis.get(`${id}|${j.kunci}`) ?? null, terakhirLaku: terakhir.get(`${id}|${j.kunci}`) || null }));
  }
  res.json({ kode, stok, jenis });
});

app.put('/api/hpp-kode/:idProduk/:kode', requireLogin, (req, res) => {
  const idProduk = String(req.params.idProduk || '').trim();
  const kode = kunciBersih(req.params.kode);
  const hppNum = Number((req.body || {}).hpp);
  if (!idProduk || !kode) return res.status(400).json({ error: 'ID Produk dan kode wajib diisi.' });
  // Nama jenis tanpa kode ("HITAM") hanya untuk listing multi jenis; listing biasa memakai HPP produk.
  if (!kodeVarian(kode) && !bacaPetaHpp(db).multi(idProduk)) return res.status(400).json({ error: 'Kode barang tidak dikenali.' });
  if (!Number.isFinite(hppNum) || hppNum < 0) return res.status(400).json({ error: 'Nilai HPP harus berupa angka dan tidak boleh negatif.' });
  simpanHppKode.run(idProduk, kode, hppNum, req.session.username);
  res.json(db.prepare('SELECT * FROM hpp_kode WHERE id_produk = ? AND kode = ?').get(idProduk, kode));
});

app.delete('/api/hpp-kode/:idProduk/:kode', requireLogin, (req, res) => {
  db.prepare('DELETE FROM hpp_kode WHERE id_produk = ? AND kode = ?').run(String(req.params.idProduk || '').trim(), namaJenis(req.params.kode) || '');
  res.json({ ok: true });
});

// Bungkus satu nilai jadi field CSV yang aman (tanda kutip kalau perlu, sesuai
// format CSV standar) — dipakai saat mengekspor.
function csvField(nilai) {
  const teks = String(nilai ?? '');
  if (/[",\n\r]/.test(teks)) {
    return '"' + teks.replace(/"/g, '""') + '"';
  }
  return teks;
}

// Ekspor semua data HPP jadi file CSV — untuk cadangan/backup atau kalau perlu
// dipindah/diperiksa di luar aplikasi (mis. dibuka di Excel).
app.get('/api/hpp/export-csv', requireLogin, (req, res) => {
  const rows = db.prepare('SELECT * FROM product_hpp ORDER BY id_produk').all();
  const nama = new Map(rows.map((r) => [r.id_produk, r.nama_produk || '']));
  const perKode = db.prepare('SELECT * FROM hpp_kode ORDER BY id_produk, kode').all();

  // Kolom Kode kosong = HPP produk (semua varian tanpa HPP kode sendiri).
  const header = ['ID Produk', 'Nama Produk', 'Kode', 'Harga Modal (HPP)', 'Terakhir Diubah'];
  const baris = [
    ...rows.map((r) => [r.id_produk, r.nama_produk || '', '', r.hpp, r.updated_at]),
    ...perKode.map((r) => [r.id_produk, nama.get(r.id_produk) || '', r.kode, r.hpp, r.updated_at]),
  ].sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2])))
    .map((r) => r.map(csvField).join(','));
  const csv = '﻿' + [header.join(','), ...baris].join('\r\n') + '\r\n';

  const tanggal = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="harga-modal-shopee-${tanggal}.csv"`);
  res.send(csv);
});

// Impor massal dari file CSV dengan format yang sama dengan ekspor di atas (kolom: ID Produk,
// Nama Produk, Harga Modal (HPP), ...). parseCsvLine() sama dengan pembaca CSV iklan. Excel berbahasa
// Indonesia menyimpan CSV dengan pemisah ";": dikenali dari baris judul.
// Satu transaksi: ratusan baris tersimpan sekaligus (cepat), atau tidak sama sekali.
app.post('/api/hpp/import-csv', requireLogin, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada file yang diunggah.' });
  }

  const teks = req.file.buffer.toString('utf8').replace(/^﻿/, '');
  const baris = teks.split(/\r\n|\r|\n/).filter((b) => b.trim() !== '');
  if (baris.length < 2) {
    return res.status(400).json({ error: 'File CSV kosong atau tidak punya baris data.' });
  }

  const pemisah = parseCsvLine(baris[0]).length < 2 && baris[0].includes(';') ? ';' : ',';
  const header = parseCsvLine(baris[0], pemisah).map((h) => h.trim().toLowerCase());
  const idxId = header.findIndex((h) => h.includes('id produk'));
  const idxNama = header.findIndex((h) => h.includes('nama produk'));
  const idxHpp = header.findIndex((h) => h.includes('harga modal'));
  const idxKode = header.findIndex((h) => h === 'kode'); // opsional (file lama tanpa kolom ini tetap bisa)

  if (idxId === -1 || idxHpp === -1) {
    return res.status(400).json({
      error: 'Format CSV tidak dikenali. Pastikan ada kolom "ID Produk" dan "Harga Modal (HPP)".',
    });
  }

  const sudahAda = db.prepare('SELECT 1 FROM product_hpp WHERE id_produk = ?');
  const sudahAdaKode = db.prepare('SELECT 1 FROM hpp_kode WHERE id_produk = ? AND kode = ?');
  const petaHpp = bacaPetaHpp(db);
  let ditambahkan = 0;
  let diperbarui = 0;
  let dilewati = 0;

  db.exec('BEGIN');
  try {
    for (let i = 1; i < baris.length; i++) {
      const kolom = parseCsvLine(baris[i], pemisah);
      const idProduk = String(kolom[idxId] || '').trim();
      const namaProduk = idxNama !== -1 ? String(kolom[idxNama] || '').trim() : '';
      const hppNum = angkaHpp(kolom[idxHpp]); // kosong → dilewati, HPP lama tetap

      if (!idProduk || hppNum === null) {
        dilewati += 1;
        continue;
      }

      const kodeMentah = idxKode !== -1 ? String(kolom[idxKode] || '').trim() : '';
      if (kodeMentah) {
        const kode = kunciBersih(kodeMentah);
        if (!kode || (!kodeVarian(kode) && !petaHpp.multi(idProduk))) { dilewati += 1; continue; }
        if (sudahAdaKode.get(idProduk, kode)) diperbarui += 1; else ditambahkan += 1;
        simpanHppKode.run(idProduk, kode, hppNum, req.session.username);
        continue;
      }
      if (sudahAda.get(idProduk)) diperbarui += 1; else ditambahkan += 1;
      simpanHpp.run(idProduk, namaProduk, hppNum, req.session.username);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  res.json({ ok: true, ditambahkan, diperbarui, dilewati });
});

// ---------- Hitung Margin ----------
// Gabungkan HPP ke baris-baris pesanan (dari sinkronShopee.js bacaItemPesanan()) lalu hitung
// untung/margin. Baris perkiraan (dana belum cair) ikut dihitung, tapi totalnya juga
// dilaporkan terpisah supaya UI bisa bilang berapa bagian yang masih perkiraan.
function hitungMargin(items, infoTambahan) {
  const peta = bacaPetaHpp(db); // HPP kode barang dulu (nama varian), lalu HPP produk

  let totalPenghasilan = 0;
  let totalHpp = 0;
  let totalUntung = 0;
  let penghasilanDenganHpp = 0; // pendapatan dari baris yang punya HPP — penyebut margin
  // Dihitung sebagai jumlah PRODUK / PESANAN berbeda (tile menulis "N produk" / "N pesanan"),
  // bukan jumlah baris — satu produk tanpa HPP yang terjual 10 kali tetap 1 produk.
  const produkBelumAdaHpp = new Set();
  const pesananDikembalikan = new Set();
  let penghasilanPerkiraan = 0;
  let totalOmzet = 0; // Σ harga jual (sebelum potongan Shopee), tanpa yang dikembalikan
  let totalPcs = 0;
  const pesananLaku = new Set();
  const pesananPerkiraan = new Set();

  const hasil = items.map((item) => {
    const hpp = peta.hppVarian(item.idProduk, item.namaModel);
    const punyaHpp = hpp !== null;
    item = { ...item, kode: kodeVarian(item.namaModel), jenis: peta.multi(item.idProduk) ? kunciJenis(item.namaModel) : null };

    totalPenghasilan += item.totalPenghasilan;
    if (item.perkiraan) { penghasilanPerkiraan += item.totalPenghasilan; pesananPerkiraan.add(item.noPesanan); }

    // Asumsi stok retur kembali layak jual: HPP tidak dibebankan lagi.
    // Tetap hitung saldo pencairan (misalnya potongan ongkir retur) sebagai untung/rugi.
    if (item.dikembalikan) {
      pesananDikembalikan.add(item.noPesanan);
      totalUntung += item.totalPenghasilan;
      penghasilanDenganHpp += item.totalPenghasilan;
      return { ...item, hpp, hppTotal: 0, untung: item.totalPenghasilan, marginPersen: null };
    }

    totalOmzet += item.hargaProduk || 0;
    totalPcs += item.jumlah || 0;
    pesananLaku.add(item.noPesanan);

    // HPP dikali jumlah pcs dulu sebelum dikurangkan — HPP yang disimpan selalu per 1 pcs.
    const hppTotal = punyaHpp ? hpp * item.jumlah : null;
    const untung = punyaHpp ? item.totalPenghasilan - hppTotal : null;
    const marginPersen =
      punyaHpp && item.totalPenghasilan > 0 ? (untung / item.totalPenghasilan) * 100 : null; // penghasilan ≤ 0: tanda % terbalik

    if (punyaHpp) {
      totalHpp += hppTotal;
      totalUntung += untung;
      penghasilanDenganHpp += item.totalPenghasilan;
    } else {
      produkBelumAdaHpp.add(item.idProduk);
    }

    return { ...item, hpp, hppTotal, untung, marginPersen };
  });

  // Rasio pencairan untuk halaman Analisis Iklan: Σ Total Penghasilan ÷ Σ Harga Produk
  // (nilai jual sebelum potongan Shopee) — hanya dari baris yang SUDAH cair & tidak
  // dikembalikan (baris perkiraan justru dihitung pakai rasio ini, jadi tidak boleh ikut).
  const cair = hasil.filter((it) => !it.dikembalikan && !it.perkiraan);
  const hargaCair = cair.reduce((t, it) => t + (it.hargaProduk || 0), 0);

  const ringkasan = {
    jumlahBaris: hasil.length,
    totalPenghasilan,
    totalHpp,
    totalUntung,
    // Untung ÷ pendapatan dari produk yang SUDAH ada HPP-nya saja: produk tanpa HPP tidak punya
    // untung yang diketahui, jadi pendapatannya juga tidak ikut penyebut (dulu ikut → margin terbaca rendah).
    marginRataRataPersen: penghasilanDenganHpp > 0 ? (totalUntung / penghasilanDenganHpp) * 100 : null,
    penghasilanDenganHpp,
    jumlahBelumAdaHpp: produkBelumAdaHpp.size,
    jumlahDikembalikan: pesananDikembalikan.size,
    totalOmzet,
    totalPcs,
    jumlahPesanan: pesananLaku.size,
    penghasilanPerkiraan,
    jumlahPesananPerkiraan: pesananPerkiraan.size,
    totalHargaProduk: hargaCair,
    rasioPencairan: hargaCair ? cair.reduce((t, it) => t + it.totalPenghasilan, 0) / hargaCair : null,
    ...infoTambahan,
  };

  return { items: hasil, ringkasan };
}

// ---------- Data pesanan dari sinkron Shopee API ----------

// Token toko untuk environment yang sedang aktif (production di Render, bisa sandbox di lokal).
function barisTokenAktif() {
  return db.prepare('SELECT * FROM shopee_token WHERE env = ? ORDER BY updated_at DESC LIMIT 1').get(shopeeApi.getEnv());
}

// Pesanan per TANGGAL PESANAN [dari, sampai]. Kosong bukan error (mis. "Hari ini" pagi-pagi).
app.get('/api/pesanan', requireLogin, (req, res) => {
  const { dari, sampai } = req.query;
  if (!tanggalValid(dari) || !tanggalValid(sampai)) {
    return res.status(400).json({ error: 'Tanggal "dari" dan "sampai" wajib diisi (format YYYY-MM-DD).' });
  }
  const token = barisTokenAktif();
  if (!token) return res.status(400).json({ error: 'Toko belum terhubung ke Shopee.' });

  const rasioToko = rasioPencairanToko(db, token.shop_id);
  const rasioPerkiraan = rasioToko || RASIO_PENCAIRAN_DEFAULT;
  const items = bacaItemPesanan(db, token.shop_id, dari, sampai, rasioPerkiraan);
  res.json(hitungMargin(items, { sumber: 'api', periode: { dari, sampai }, rasioPerkiraan, sumberRasioPerkiraan: rasioToko ? 'toko' : 'default' }));
});

// ---------- Sinkron otomatis ----------
let sinkronBerjalan = null; // Promise sinkron yang sedang jalan — cegah dua sinkron bersamaan
let progresSinkron = null;   // { tahap: 'pesanan'|'dana', selesai, total } untuk UI

function jalankanSinkron(opsi = {}) {
  if (sinkronBerjalan) return sinkronBerjalan;
  const token = barisTokenAktif();
  if (!token) return Promise.reject(new Error('Toko belum terhubung ke Shopee.'));
  const shopId = token.shop_id;

  const tulisStatus = (kolom) => {
    const nama = Object.keys(kolom);
    db.prepare(
      `INSERT INTO sinkron_shopee (shop_id, ${nama.join(', ')}) VALUES (?, ${nama.map(() => '?').join(', ')})
       ON CONFLICT(shop_id) DO UPDATE SET ${nama.map((n) => `${n} = excluded.${n}`).join(', ')}`
    ).run(shopId, ...Object.values(kolom));
  };
  tulisStatus({ terakhir_mulai: new Date().toISOString(), status: 'berjalan', pesan: null });

  // Token diambil ulang tiap panggilan: sinkron panjang bisa melewati batas 4 jam token.
  const panggil = async (path, o) => {
    const t = await ambilTokenAktif(shopId);
    return shopeeApi.callShopApi(path, { shopId: t.shop_id, accessToken: t.access_token, ...o });
  };

  progresSinkron = null;
  // Iklan disinkron SETELAH pesanan, berhasil atau tidak; statusnya dicatat terpisah (kolom
  // iklan_*) supaya iklan yang gagal tidak membuat sinkron pesanan dianggap gagal, dan sebaliknya.
  const lanjutIklan = async () => {
    progresSinkron = { tahap: 'iklan', selesai: null, total: null };
    const lama = db.prepare('SELECT iklan_sampai FROM sinkron_shopee WHERE shop_id = ?').get(shopId) || {};
    try {
      const h = await sinkronIklan({ db, panggil, shopId, iklanSampai: lama.iklan_sampai || null });
      tulisStatus({ iklan_sampai: h.sampai, iklan_status: 'sukses', iklan_pesan: null, iklan_selesai: new Date().toISOString() });
      console.log(`[SINKRON IKLAN] Selesai: ${h.kampanyeBaru} kampanye baru, ${h.kampanyeDiperbarui} setelan dibaca, ${h.barisHarian} baris harian (${h.dari} s/d ${h.sampai}).`);
    } catch (err) {
      console.error('[SINKRON IKLAN] Gagal:', err.message);
      tulisStatus({ iklan_status: 'gagal', iklan_pesan: err.message, iklan_selesai: new Date().toISOString() });
    }
    await lanjutStok();
  };
  // Stok (halaman Stok) paling akhir, juga dengan status sendiri.
  const lanjutStok = async () => {
    progresSinkron = { tahap: 'stok', selesai: null, total: null };
    const mulai = Math.floor(Date.now() / 1000);
    try {
      const h = await sinkronStok({ db, panggil, shopId, sekarang: mulai });
      tulisStatus({ stok_status: 'sukses', stok_pesan: null, stok_selesai: new Date().toISOString(), stok_ts: mulai });
      console.log(`[SINKRON STOK] Selesai: ${h.produk} produk, stok varian dibaca ulang untuk ${h.varianDibaca}.`);
    } catch (err) {
      console.error('[SINKRON STOK] Gagal:', err.message);
      tulisStatus({ stok_status: 'gagal', stok_pesan: err.message, stok_selesai: new Date().toISOString() });
    }
  };

  sinkronBerjalan = sinkronkan({ db, panggil, shopId, hariMundur: opsi.hariMundur, onProgres: (p) => { progresSinkron = p; } })
    .then(async (hasil) => { await lanjutIklan(); return hasil; }, async (err) => { await lanjutIklan(); throw err; })
    .then((hasil) => {
      const lama = db.prepare('SELECT sampai_ts, dari_ts FROM sinkron_shopee WHERE shop_id = ?').get(shopId) || {};
      tulisStatus({
        sampai_ts: Math.max(lama.sampai_ts || 0, hasil.sampai),
        dari_ts: lama.dari_ts ? Math.min(lama.dari_ts, hasil.dari) : hasil.dari,
        terakhir_selesai: new Date().toISOString(),
        status: 'sukses',
        pesan: null,
        jumlah_baru: hasil.baru,
        order_ts: hasil.orderSampai,
        order_berubah: hasil.orderBerubah,
      });
      console.log(`[SINKRON] Selesai: ${hasil.orderBerubah} dari ${hasil.orderDiperiksa} pesanan baru/berubah, ${hasil.baru} dana cair baru dari ${hasil.dilihat} (escrow: ${modeEscrow()}); diambil ulang nanti: ${hasil.orderTerlewat} pesanan, ${hasil.returTertunda} retur.`);
      return hasil;
    })
    .catch((err) => {
      console.error('[SINKRON] Gagal:', err.message);
      tulisStatus({ terakhir_selesai: new Date().toISOString(), status: 'gagal', pesan: err.message });
      throw err;
    })
    .finally(() => { sinkronBerjalan = null; progresSinkron = null; });
  return sinkronBerjalan;
}

function statusSinkron() {
  const token = barisTokenAktif();
  if (!token) return { terhubung: false, env: shopeeApi.getEnv() };
  const s = db.prepare('SELECT * FROM sinkron_shopee WHERE shop_id = ?').get(token.shop_id) || {};
  const agg = db.prepare(
    // Semua pesanan per tanggal dibuat (api_order) + yang cair tapi belum ada di api_order
    // (dari sinkron sebelum langkah pesanan ada).
    `SELECT COUNT(*) AS jumlah, MIN(tgl) AS terlama, MAX(tgl) AS terbaru FROM (
       SELECT order_sn, tanggal_pesanan AS tgl FROM api_order WHERE shop_id = ?1
       UNION SELECT order_sn, waktu_pesanan AS tgl FROM api_pesanan WHERE shop_id = ?1 AND waktu_pesanan <> ''
     )`
  ).get(token.shop_id);
  const antrean = isiAntreanUlang(db, token.shop_id);
  return {
    terhubung: true,
    env: shopeeApi.getEnv(),
    shopId: token.shop_id,
    sedangBerjalan: !!sinkronBerjalan,
    progres: progresSinkron,
    status: s.status || null,
    pesan: s.pesan || null,
    terakhirSelesai: s.terakhir_selesai || null,
    jumlahBaru: s.jumlah_baru ?? null,
    jumlahOrderBerubah: s.order_berubah ?? null,
    ulangTertunda: antrean.menunggu,
    ulangMacet: antrean.macet,
    modeEscrow: modeEscrow(),
    iklan: { status: s.iklan_status || null, pesan: s.iklan_pesan || null, terakhirSelesai: s.iklan_selesai || null, sampai: s.iklan_sampai || null },
    stok: { status: s.stok_status || null, pesan: s.stok_pesan || null, terakhirSelesai: s.stok_selesai || null },
    jumlahPesanan: agg.jumlah,
    tanggalTerlama: agg.terlama,
    tanggalTerbaru: agg.terbaru,
  };
}

app.get('/api/sinkron/status', requireLogin, (req, res) => res.json(statusSinkron()));

// Halaman Stok: semua produk (stok × HPP, terjual 30 hari) + ringkasan semua/aktif/tersembunyi
// + saran Beli lagi / Cuci gudang (stokSaran.js).
app.get('/api/stok', requireLogin, (req, res) => {
  const token = barisTokenAktif();
  if (!token) return res.status(400).json({ error: 'Toko belum terhubung ke Shopee.' });
  const shop = String(token.shop_id);
  const s = statusSinkron().stok;
  if (!db.prepare('SELECT 1 FROM stok_produk WHERE shop_id = ? LIMIT 1').get(shop)) return res.json({ kosong: true, status: s });
  const h = hitungStokLengkap(db, shop, hariIniWib(), { bacaItemPesanan, rasio: rasioPencairanToko(db, shop) || RASIO_PENCAIRAN_DEFAULT });
  res.json({ status: s, batasTidakWajar: BATAS_STOK_TIDAK_WAJAR, aturan: ATURAN_STOK, ...h });
});

// Cek kesehatan PUBLIK (tanpa login) untuk debugging dari luar: versi, status sinkron + pesan
// errornya, antrean ambil-ulang, jumlah peringatan/error 24 jam. SENGAJA tanpa angka penjualan,
// nama produk, nomor pesanan, atau isi log.
app.get('/api/kesehatan', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = barisTokenAktif();
  const s = token ? db.prepare('SELECT * FROM sinkron_shopee WHERE shop_id = ?').get(token.shop_id) || {} : {};
  res.json({
    ok: true, versi: VERSI, waktuServer: new Date().toISOString(), terhubungShopee: !!token, sinkronBerjalan: !!sinkronBerjalan,
    pesanan: { status: s.status || null, terakhirSelesai: s.terakhir_selesai || null, pesan: s.pesan || null },
    iklan: { status: s.iklan_status || null, terakhirSelesai: s.iklan_selesai || null, pesan: s.iklan_pesan || null },
    stok: { status: s.stok_status || null, terakhirSelesai: s.stok_selesai || null, pesan: s.stok_pesan || null },
    antreanUlang: token ? isiAntreanUlang(db, token.shop_id) : null,
    // Hanya ya/tidak (tanpa angka): ada pesanan yang kena biaya iklan per pesanan (pay-per-sale)?
    adaBiayaPerPesanan: token ? !!db.prepare('SELECT 1 FROM api_pesanan WHERE shop_id = ? AND pay_per_sale <> 0 LIMIT 1').get(String(token.shop_id)) : null,
    log24Jam: logServer.ringkas24Jam(),
  });
});

// Log server terbaru (butuh login): sinkron selesai/gagal, penolakan Shopee, error server.
app.get('/api/log', requireLogin, (req, res) => res.json(logServer.terbaru(Number(req.query.n) || 100)));

// ---------- Pengaturan: diagnostik + unduh data untuk analisis ----------
const BUKAN_PENJUALAN_SQL = [...STATUS_BUKAN_PENJUALAN].map((x) => `'${x}'`).join(', ');
function produkTanpaHppTerjual(shopId, dari, sampai) {
  const items = bacaItemPesanan(db, shopId, dari, sampai, rasioPencairanToko(db, shopId) || RASIO_PENCAIRAN_DEFAULT);
  const peta = bacaPetaHpp(db);
  const tanpa = new Set();
  let total = 0, kosong = 0;
  for (const it of items) {
    if (it.dikembalikan) continue;
    total += it.totalPenghasilan || 0;
    if (peta.hppVarian(it.idProduk, it.namaModel) === null) { tanpa.add(it.idProduk); kosong += it.totalPenghasilan || 0; }
  }
  return { dari, sampai, produk: tanpa.size, penghasilan: kosong, bagian: total ? kosong / total : null };
}
function ringkasDiagnostik(token) {
  const s = statusSinkron();
  const shop = String(token.shop_id);
  const angka = (sql, ...p) => Object.values(db.prepare(sql).get(...p) || {})[0] ?? null;
  const terukur = tingkatCairTerukur(db, token.shop_id, hariIniWib());
  return {
    versi: VERSI,
    sinkron: { status: s.status, pesan: s.pesan, terakhirSelesai: s.terakhirSelesai, ulangTertunda: s.ulangTertunda, ulangMacet: s.ulangMacet,
      iklanStatus: s.iklan.status, iklanPesan: s.iklan.pesan, iklanTerakhirSelesai: s.iklan.terakhirSelesai,
      stokStatus: s.stok.status, stokPesan: s.stok.pesan, stokTerakhirSelesai: s.stok.terakhirSelesai },
    pesanan: { jumlah: s.jumlahPesanan, dari: s.tanggalTerlama, sampai: s.tanggalTerbaru,
      // Belum cair = pesanan sah yang dananya belum dilepas; batal/belum dibayar dihitung terpisah.
      belumCair: angka(`SELECT COUNT(*) FROM api_order o WHERE o.shop_id = ? AND o.status NOT IN (${BUKAN_PENJUALAN_SQL})
        AND NOT EXISTS (SELECT 1 FROM api_pesanan p WHERE p.order_sn = o.order_sn)`, shop),
      batal: angka(`SELECT COUNT(*) FROM api_order o WHERE o.shop_id = ? AND o.status IN (${BUKAN_PENJUALAN_SQL})
        AND NOT EXISTS (SELECT 1 FROM api_pesanan p WHERE p.order_sn = o.order_sn)`, shop) },
    // Sama dengan tab HPP (periode 30 hari): produk yang laku (tidak batal/retur) tanpa HPP.
    tanpaHpp30: produkTanpaHppTerjual(token.shop_id, geserHari(hariIniWib(), -29), hariIniWib()),
    iklan: { kampanyeBerjalan: angka("SELECT COUNT(*) FROM iklan_kampanye WHERE shop_id = ? AND status = 'ongoing'", shop),
      dari: angka('SELECT MIN(tanggal) FROM iklan_toko_harian WHERE shop_id = ?', shop), sampai: angka('SELECT MAX(tanggal) FROM iklan_toko_harian WHERE shop_id = ?', shop),
      perubahanTercatat: angka('SELECT COUNT(*) FROM iklan_riwayat_setelan WHERE shop_id = ?', shop) },
    tingkatCairTerukur: terukur ? terukur.toko : null,
    perkiraanMinggu: perkiraanMingguTerakhir(db, token.shop_id, hariIniWib()),
    gagalSetelah7Hari: gagalSetelahTujuhHari(db, token.shop_id, hariIniWib()),
    hargaMultiPcs: cekHargaMultiPcs(db, token.shop_id),
    // Biaya iklan per pesanan (pay-per-sale): harusnya 0 karena toko tidak memakainya. Kalau ada,
    // untung toko tetap benar (sudah dipotong di escrow_amount), tapi hitungan iklan belum.
    payPerSale: db.prepare(`SELECT COUNT(pay_per_sale) dicek, COALESCE(SUM(pay_per_sale <> 0), 0) pesanan,
      COALESCE(SUM(ABS(pay_per_sale)), 0) total, MIN(CASE WHEN pay_per_sale <> 0 THEN tanggal_dilepaskan END) sejak
      FROM api_pesanan WHERE shop_id = ?`).get(shop),
  };
}

app.get('/api/diagnostik', requireLogin, (req, res) => {
  const token = barisTokenAktif();
  if (!token) return res.status(400).json({ error: 'Toko belum terhubung ke Shopee.' });
  res.json(ringkasDiagnostik(token));
});

// Body opsional { keputusan: [...] } = saran iklan yang sedang tampil (dihitung di browser).
app.post('/api/ekspor', requireLogin, (req, res) => {
  const token = barisTokenAktif();
  if (!token) return res.status(400).json({ error: 'Toko belum terhubung ke Shopee.' });
  try {
    const d = ringkasDiagnostik(token);
    const sinkron = { 'sinkron.status': d.sinkron.status, 'sinkron.pesan': d.sinkron.pesan, 'sinkron.terakhir_selesai': d.sinkron.terakhirSelesai,
      'sinkron.ulang_menunggu': d.sinkron.ulangTertunda, 'sinkron.ulang_macet': d.sinkron.ulangMacet, 'sinkron.iklan_status': d.sinkron.iklanStatus,
      'sinkron.iklan_pesan': d.sinkron.iklanPesan, 'sinkron.iklan_terakhir_selesai': d.sinkron.iklanTerakhirSelesai,
      'sinkron.stok_status': d.sinkron.stokStatus, 'sinkron.stok_pesan': d.sinkron.stokPesan, 'sinkron.stok_terakhir_selesai': d.sinkron.stokTerakhirSelesai,
      tingkat_bayar_pesanan_iklan_terukur: d.tingkatCairTerukur,
      'cek.perkiraan_minggu_terakhir': d.perkiraanMinggu.bagian,
      'cek.gagal_setelah_7_hari_maks': d.gagalSetelah7Hari.bagian,
      'cek.harga_multi_pcs': `${d.hargaMultiPcs.cocok}/${d.hargaMultiPcs.dicek} cocok, ${d.hargaMultiPcs.perPcs} per pcs, ${d.hargaMultiPcs.lain} lain; 1 pcs ${d.hargaMultiPcs.satuCocok}/${d.hargaMultiPcs.satuDicek} cocok` };
    const hariIni = hariIniWib();
    const sheets = susunEkspor(db, token.shop_id, {
      margin: (items) => hitungMargin(items, {}), bacaItemPesanan, rasioPerkiraan: rasioPencairanToko(db, token.shop_id) || RASIO_PENCAIRAN_DEFAULT,
      hariIni, keputusan: req.body && req.body.keputusan, versi: d.versi, sinkron,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="happyshop-data-${hariIni}.xlsx"`);
    res.send(buatXlsx(sheets));
  } catch (err) {
    console.error('[EKSPOR]', err);
    res.status(500).json({ error: `Gagal membuat file: ${err.message}` });
  }
});

// Sinkron sekarang (tombol di UI). Body opsional { hariMundur: N } untuk menarik ulang
// riwayat N hari ke belakang (maks. 365).
app.post('/api/sinkron', requireLogin, async (req, res) => {
  const n = Number(req.body && req.body.hariMundur);
  const hariMundur = Number.isInteger(n) && n > 0 ? Math.min(n, 365) : undefined;
  if (hariMundur && sinkronBerjalan) return res.status(409).json({ error: 'Sinkron masih berjalan. Coba periksa ulang setelah selesai.' });
  // Baru saja sinkron (< 1 menit): jangan tanya Shopee lagi — klik berulang memicu "rate limit".
  const token = barisTokenAktif();
  const terakhir = token && (db.prepare('SELECT terakhir_selesai, status FROM sinkron_shopee WHERE shop_id = ?').get(token.shop_id) || {});
  if (!hariMundur && !sinkronBerjalan && terakhir && terakhir.status === 'sukses' && Date.now() - Date.parse(terakhir.terakhir_selesai || 0) < JEDA_SINKRON_MANUAL_MS) {
    return res.json({ ...statusSinkron(), dilewati: true });
  }
  try {
    await jalankanSinkron({ hariMundur });
    res.json(statusSinkron());
  } catch (err) {
    res.status(500).json({ error: `Sinkron gagal: ${err.message}`, ...statusSinkron() });
  }
});

// Jadwal: sekali 20 detik setelah server nyala, lalu tiap 30 menit (sinkron lanjutan cuma
// beberapa panggilan API, jadi murah; penjualan hari ini jadi hampir langsung terlihat). Diam saja kalau toko
// belum terhubung atau partner key belum diisi (mis. lokal tanpa .env Shopee).
const JEDA_SINKRON_MS = 30 * 60 * 1000;
const JEDA_SINKRON_MANUAL_MS = 60 * 1000;
function sinkronTerjadwal() {
  if (!process.env.SHOPEE_PARTNER_ID || !process.env.SHOPEE_PARTNER_KEY || !barisTokenAktif()) return;
  jalankanSinkron().catch(() => { /* sudah dicatat di sinkron_shopee + log */ });
}
if (process.env.SINKRON_OTOMATIS !== 'off') {
  setTimeout(sinkronTerjadwal, 20 * 1000);
  setInterval(sinkronTerjadwal, JEDA_SINKRON_MS);
}

// ---------- Rute Analisis Iklan ----------
// Ambil semua HPP tersimpan dalam bentuk Map<idProduk, { hpp, namaProduk }> untuk digabung
// dengan data iklan. Nama produk dari tabel HPP lebih rapi daripada "Nama Iklan" Shopee.
// Listing multi jenis: HPP produk tidak dipakai; yang dipakai rata-rata HPP jenis menurut pcs terjual
// (semua pesanan tersimpan), hanya kalau semua jenis yang pernah terjual sudah diisi (tanpa penjualan:
// semua jenis terisi → rata-rata biasa). Halaman mengirim rata-rata dari penjualan periodenya sendiri
// (produkIncome.hpp), yang lebih diutamakan (analisisIklan.js).
function petaHppUntukIklan() {
  const peta = bacaPetaHpp(db);
  const rows = db.prepare('SELECT id_produk, nama_produk, hpp FROM product_hpp WHERE hpp IS NOT NULL').all();
  const hasil = new Map(rows.map((r) => [r.id_produk, { hpp: peta.multi(r.id_produk) ? null : r.hpp, namaProduk: r.nama_produk || '' }]));
  if (!peta.multiJenis.size) return hasil;
  const pcs = new Map(); // id → Map(kunci → pcs)
  for (const r of db.prepare('SELECT id_produk, nama_model, SUM(jumlah) AS n FROM api_order_item GROUP BY id_produk, nama_model').all()) {
    if (!peta.multi(r.id_produk)) continue;
    const k = kunciJenis(r.nama_model);
    if (!k) continue;
    if (!pcs.has(r.id_produk)) pcs.set(r.id_produk, new Map());
    pcs.get(r.id_produk).set(k, (pcs.get(r.id_produk).get(k) || 0) + (r.n || 0));
  }
  for (const id of peta.multiJenis) {
    const jenis = peta.jenis(id);
    const hpp = new Map(jenis.map((j) => [j.kunci, j.hpp]));
    const laku = [...(pcs.get(id) || new Map())].filter(([, n]) => n > 0);
    let rata = null;
    if (laku.length) {
      if (laku.every(([k]) => hpp.get(k) !== null && hpp.get(k) !== undefined)) {
        const n = laku.reduce((t, [, x]) => t + x, 0);
        rata = laku.reduce((t, [k, x]) => t + hpp.get(k) * x, 0) / n;
      }
    } else if (jenis.length && jenis.every((j) => j.hpp !== null)) {
      rata = jenis.reduce((t, j) => t + j.hpp, 0) / jenis.length;
    }
    hasil.set(id, { hpp: rata, namaProduk: (hasil.get(id) || {}).namaProduk || '' });
  }
  return hasil;
}

// Rasio pencairan dikirim klien dari file Income yang sedang diunggah di sesi itu
// (ringkasan.totalPenghasilan ÷ ringkasan.totalHargaProduk). Server tidak menyimpan
// data penjualan, jadi kalau tidak ada, pakai default dan beri tahu klien sumbernya.
function rasioDariPermintaan(nilaiMentah) {
  const n = Number(nilaiMentah);
  if (Number.isFinite(n) && n > 0 && n <= 1) return { rasio: n, sumberRasio: 'upload' };
  return { rasio: RASIO_PENCAIRAN_DEFAULT, sumberRasio: 'default' };
}

// Harga & rasio pencairan per produk dari file Income di sesi klien: objek
// { idProduk: { harga, rasio, pcs } }. Di multipart dikirim sebagai string JSON.
function produkIncomeDariPermintaan(mentah) {
  if (!mentah) return {};
  try {
    const obj = typeof mentah === 'string' ? JSON.parse(mentah) : mentah;
    return obj && typeof obj === 'object' ? obj : {};
  } catch (_) {
    return {};
  }
}

// ---------- Pengaturan toko (satu angka per kunci) ----------
const KUNCI_PENGATURAN = new Set(['tingkat_cair']);

function bacaPengaturan(kunci) {
  const row = db.prepare('SELECT nilai FROM pengaturan WHERE kunci = ?').get(kunci);
  return row ? row.nilai : null;
}

// Tingkat pesanan iklan yang dibayar (0–1). Urutan: angka yang diisi sendiri di halaman
// (pengaturan, menimpa semuanya) → diukur dari status pesanan Shopee (toko + per produk) →
// default 85%. tingkatCairTerukur ikut dikirim ke klien supaya kotak isian bisa menunjukkannya.
function tingkatCairSaatIni() {
  const token = barisTokenAktif();
  const terukur = token ? tingkatCairTerukur(db, token.shop_id, hariIniWib()) : null;
  const tingkatCairTerukurToko = terukur ? terukur.toko : null;
  const n = Number(bacaPengaturan('tingkat_cair'));
  if (Number.isFinite(n) && n > 0 && n <= 1) return { tingkatCair: n, sumberTingkatCair: 'pengaturan', tingkatCairTerukurToko };
  if (terukur) return { tingkatCair: terukur.toko, tingkatCairPerProduk: terukur.perProduk, sumberTingkatCair: 'terukur', tingkatCairTerukurToko };
  return { tingkatCair: TINGKAT_CAIR_DEFAULT, sumberTingkatCair: 'default', tingkatCairTerukurToko };
}

function opsiAnalisisIklan(tanggalLaporanIso, tanggalRilisTerakhir, tanggalDataMulai) {
  const iso = (v) => (tanggalValid(v) ? String(v) : '');
  return { ...tingkatCairSaatIni(), tanggalLaporanIso: iso(tanggalLaporanIso), tanggalRilisTerakhir: iso(tanggalRilisTerakhir), tanggalDataMulai: iso(tanggalDataMulai) };
}

app.get('/api/pengaturan', requireLogin, (req, res) => {
  const rows = db.prepare('SELECT kunci, nilai FROM pengaturan').all();
  res.json(Object.fromEntries(rows.map((r) => [r.kunci, r.nilai])));
});

// Simpan satu pengaturan; nilai null/kosong = hapus (kembali ke default).
app.put('/api/pengaturan/:kunci', requireLogin, (req, res) => {
  const kunci = String(req.params.kunci || '');
  if (!KUNCI_PENGATURAN.has(kunci)) return res.status(400).json({ error: 'Pengaturan tidak dikenal.' });
  const mentah = req.body ? req.body.nilai : null;
  if (mentah === null || mentah === undefined || mentah === '') {
    db.prepare('DELETE FROM pengaturan WHERE kunci = ?').run(kunci);
    return res.json({ kunci, nilai: null });
  }
  const n = Number(mentah);
  if (kunci === 'tingkat_cair' && !(Number.isFinite(n) && n > 0 && n <= 1)) {
    return res.status(400).json({ error: 'Tingkat pesanan dibayar harus antara 1 dan 100 persen.' });
  }
  db.prepare(
    `INSERT INTO pengaturan (kunci, nilai, updated_at, updated_by) VALUES (?, ?, datetime('now'), ?)
     ON CONFLICT(kunci) DO UPDATE SET nilai = excluded.nilai, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  ).run(kunci, String(n), req.session.username);
  res.json({ kunci, nilai: String(n) });
});

// Unggah CSV "Data Keseluruhan Iklan" dari Seller Centre → analisis per produk + per kampanye.
// Semuanya diproses di memori — tidak ada yang disimpan ke database.
app.post('/api/iklan/upload', requireLogin, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada file yang diunggah.' });
  }

  let hasilParse;
  try {
    hasilParse = parseShopeeAdsCsv(req.file.buffer);
  } catch (err) {
    console.error(err);
    const message = err.userFacing
      ? err.message
      : 'Gagal membaca file ini. Pastikan ini file CSV "Data Keseluruhan Iklan" asli dari Seller Centre Shopee.';
    return res.status(400).json({ error: message });
  }

  const { rasio, sumberRasio } = rasioDariPermintaan(req.body && req.body.rasioPencairan);
  const produkIncome = produkIncomeDariPermintaan(req.body && req.body.produkIncome);
  const opsi = opsiAnalisisIklan(hasilParse.tanggalLaporanIso, req.body && req.body.tanggalRilisTerakhir, req.body && req.body.tanggalDataMulai);
  const analisis = hitungAnalisisIklan(hasilParse.kampanye, petaHppUntukIklan(), rasio, produkIncome, opsi);
  res.json({ ...analisis, sumberRasio, sumberTingkatCair: opsi.sumberTingkatCair, tingkatCairTerukurToko: opsi.tingkatCairTerukurToko, periode: hasilParse.periode, namaToko: hasilParse.namaToko, tanggalLaporanIso: hasilParse.tanggalLaporanIso });
});

// Analisis iklan dari data Shopee Ads API yang tersimpan (sinkronIklan.js) — pengganti unggah CSV.
// Body sama dengan hitung-ulang (rasio & harga per produk dari data penjualan halaman) + dari/sampai.
app.post('/api/iklan/dari-shopee', requireLogin, (req, res) => {
  const token = barisTokenAktif();
  if (!token) return res.status(400).json({ error: 'Toko belum terhubung ke Shopee.' });
  const body = req.body || {};
  const sampai = tanggalValid(body.sampai) ? body.sampai : hariIniWib();
  const dari = tanggalValid(body.dari) ? body.dari : sampai;
  const { kampanye, setelan, rekomendasiProduk, adaData, riwayatSetelan, biayaTokoHarian } = kampanyeDariDb(db, token.shop_id, dari, sampai);
  const s = db.prepare('SELECT status, terakhir_selesai, iklan_status, iklan_pesan, iklan_selesai, iklan_sampai FROM sinkron_shopee WHERE shop_id = ?').get(token.shop_id) || {};
  const statusIklan = { status: s.iklan_status || null, pesan: s.iklan_pesan || null, terakhirSelesai: s.iklan_selesai || null };
  if (!adaData && !kampanye.length) return res.json({ kosong: true, statusIklan });
  const { rasio, sumberRasio } = rasioDariPermintaan(body.rasioPencairan);
  const opsi = opsiAnalisisIklan(sampai, body.tanggalRilisTerakhir, body.tanggalDataMulai);
  opsi.setelanApi = setelan;
  const antrean = isiAntreanUlang(db, token.shop_id);
  const segar = iso => !!iso && Date.now() - Date.parse(iso) < 24 * 3600e3;
  const dataSiapEvaluasi = s.status === 'sukses' && s.iklan_status === 'sukses' &&
    segar(s.terakhir_selesai) && segar(s.iklan_selesai) && !antrean.menunggu && !antrean.macet;
  // Why not ready, so the page can say it once in plain words.
  const sinkronBelumSiap = dataSiapEvaluasi ? null
    : s.status !== 'sukses' || s.iklan_status !== 'sukses' ? { jenis: 'gagal' }
    : !segar(s.terakhir_selesai) || !segar(s.iklan_selesai) ? { jenis: 'lama' }
    : { jenis: 'antrean', menunggu: antrean.menunggu || 0, macet: antrean.macet || 0 };
  const analisis = hitungAnalisisIklan(kampanye, petaHppUntukIklan(), rasio, produkIncomeDariPermintaan(body.produkIncome), opsi);
  const tampil = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  res.json({
    ...analisis, sumber: 'api', setelanApi: setelan, rekomendasiProduk, rentangData: { dari, sampai }, statusIklan,
    riwayatSetelan, biayaTokoHarian, dataSiapEvaluasi, sinkronBelumSiap,
    sumberRasio, sumberTingkatCair: opsi.sumberTingkatCair, tingkatCairTerukurToko: opsi.tingkatCairTerukurToko,
    periode: `${tampil(dari)} - ${tampil(sampai)}`, namaToko: '', tanggalLaporanIso: sampai,
  });
});

// Hitung ulang dengan HPP terbaru dari database, tanpa unggah ulang file — dipakai klien
// setelah pengguna mengisi HPP produk yang tadinya kuning ("belum ada HPP").
app.post('/api/iklan/hitung-ulang', requireLogin, (req, res) => {
  const kampanye = req.body && Array.isArray(req.body.kampanye) ? req.body.kampanye : null;
  if (!kampanye || !kampanye.length) {
    return res.status(400).json({ error: 'Tidak ada data kampanye untuk dihitung ulang.' });
  }
  const { rasio, sumberRasio } = rasioDariPermintaan(req.body.rasioPencairan);
  const opsi = opsiAnalisisIklan(req.body.tanggalLaporanIso, req.body.tanggalRilisTerakhir, req.body.tanggalDataMulai);
  const analisis = hitungAnalisisIklan(kampanye, petaHppUntukIklan(), rasio, produkIncomeDariPermintaan(req.body.produkIncome), opsi);
  res.json({ ...analisis, sumberRasio, sumberTingkatCair: opsi.sumberTingkatCair, tingkatCairTerukurToko: opsi.tingkatCairTerukurToko, periode: req.body.periode || '', namaToko: req.body.namaToko || '', tanggalLaporanIso: req.body.tanggalLaporanIso || '' });
});

// ---------- Setelan iklan per produk (Target ROAS & Modal Harian yang dipasang di Seller Centre) ----------
app.get('/api/iklan/setelan', requireLogin, (req, res) => {
  res.json(db.prepare('SELECT id_produk, target_roas, modal_harian, updated_at, updated_by FROM iklan_setelan').all());
});

// Simpan salah satu / keduanya. Kirim null (atau kosong) untuk menghapus nilai.
app.put('/api/iklan/setelan/:idProduk', requireLogin, (req, res) => {
  const idProduk = String(req.params.idProduk || '').trim();
  if (!idProduk) return res.status(400).json({ error: 'ID Produk wajib diisi.' });
  const angkaAtauNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const body = req.body || {};
  const target = angkaAtauNull(body.targetRoas);
  const modal = angkaAtauNull(body.modalHarian);
  if (target === undefined || modal === undefined) {
    return res.status(400).json({ error: 'Target ROAS dan Modal Harian harus berupa angka (tidak boleh minus).' });
  }
  const lama = db.prepare('SELECT target_roas, modal_harian FROM iklan_setelan WHERE id_produk = ?').get(idProduk) || {};
  const targetBaru = 'targetRoas' in body ? target : lama.target_roas ?? null;
  const modalBaru = 'modalHarian' in body ? modal : lama.modal_harian ?? null;
  db.prepare(
    `INSERT INTO iklan_setelan (id_produk, target_roas, modal_harian, updated_at, updated_by)
     VALUES (?, ?, ?, datetime('now'), ?)
     ON CONFLICT(id_produk) DO UPDATE SET
       target_roas = excluded.target_roas,
       modal_harian = excluded.modal_harian,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`
  ).run(idProduk, targetBaru, modalBaru, req.session.username);
  res.json(db.prepare('SELECT id_produk, target_roas, modal_harian, updated_at, updated_by FROM iklan_setelan WHERE id_produk = ?').get(idProduk));
});

// ---------- Shopee Open Platform API — OAuth + token ----------
// Signing/endpoint: shopeeApi.js. Produksi (Render) memakai SHOPEE_ENV=production; lokal tanpa
// partner key tidak bisa menghubungi Shopee sama sekali.

function redirectUriDariRequest(req) {
  return process.env.SHOPEE_REDIRECT_URL || `${req.protocol}://${req.get('host')}/auth/shopee/callback`;
}

// Refresh yang sedang berjalan per shop_id. Refresh token Shopee sekali pakai (tiap refresh
// memberi yang baru dan mematikan yang lama), jadi panggilan paralel (sinkron menjalankan 4
// sekaligus) harus menunggu SATU refresh yang sama — kalau tidak, yang kedua gagal.
const refreshBerjalan = new Map();

// Access_token yang masih berlaku untuk satu shop_id, di-refresh dulu ke Shopee kalau sudah
// (atau hampir) kedaluwarsa. Error kalau toko ini belum pernah diotorisasi.
async function ambilTokenAktif(shopId) {
  const baris = db.prepare('SELECT * FROM shopee_token WHERE shop_id = ?').get(String(shopId));
  if (!baris) throw new Error('Belum ada toko yang diotorisasi. Buka /auth/shopee/authorize dulu.');

  const umurDetik = Math.floor(Date.now() / 1000) - baris.obtained_at;
  const masihSegar = umurDetik < baris.expire_in - 300; // beri jeda 5 menit sebelum benar-benar kedaluwarsa
  if (masihSegar) return baris;

  if (!refreshBerjalan.has(baris.shop_id)) {
    const janji = (async () => {
      const hasil = await shopeeApi.refreshAccessToken({ refreshToken: baris.refresh_token, shopId: baris.shop_id });
      if (hasil.error) throw new Error(`Gagal refresh token: ${hasil.error} — ${hasil.message || ''}`);
      db.prepare(
        `UPDATE shopee_token SET access_token = ?, refresh_token = ?, expire_in = ?, obtained_at = ?, updated_at = datetime('now')
         WHERE shop_id = ?`
      ).run(hasil.access_token, hasil.refresh_token, hasil.expire_in, Math.floor(Date.now() / 1000), baris.shop_id);
      return { ...baris, access_token: hasil.access_token, refresh_token: hasil.refresh_token, expire_in: hasil.expire_in };
    })().finally(() => refreshBerjalan.delete(baris.shop_id));
    refreshBerjalan.set(baris.shop_id, janji);
  }
  return refreshBerjalan.get(baris.shop_id);
}

// Langkah 1: buka ini di browser (harus sudah login ke app dulu) untuk diarahkan ke halaman
// otorisasi Shopee. Sandbox: login pakai Sandbox Shop Account (dibuat di Console > Test
// Account-Sandbox v2), BUKAN akun Shopee asli.
app.get('/auth/shopee/authorize', requireLogin, (req, res) => {
  try {
    const url = shopeeApi.buildAuthUrl(redirectUriDariRequest(req), req.session.userId);
    res.redirect(url);
  } catch (err) {
    res.status(500).send(`Gagal bikin link otorisasi: ${escapeHtml(err.message)}`);
  }
});

// Langkah 2: Shopee redirect balik ke sini dengan ?code=...&shop_id=... setelah seller
// menyetujui otorisasi. Tukar code jadi access_token/refresh_token dan simpan per shop_id.
app.get('/auth/shopee/callback', requireLogin, async (req, res) => {
  const { code, shop_id: shopId } = req.query;
  if (!code || !shopId) {
    return res.status(400).send('Callback tidak lengkap — code atau shop_id tidak ada di URL.');
  }
  // shop_id Shopee selalu angka; tolak yang lain — nilainya ikut ditulis ke halaman balasan (cegah XSS).
  if (!/^\d+$/.test(String(shopId))) return res.status(400).send('shop_id tidak valid.');
  try {
    const hasil = await shopeeApi.getAccessToken({ code: String(code), shopId: String(shopId) });
    if (hasil.error) {
      return res.status(400).send(`Shopee menolak tukar token: ${escapeHtml(hasil.error)} — ${escapeHtml(hasil.message || '')}`);
    }
    db.prepare(
      `INSERT INTO shopee_token (shop_id, env, access_token, refresh_token, expire_in, obtained_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(shop_id) DO UPDATE SET
         env = excluded.env, access_token = excluded.access_token, refresh_token = excluded.refresh_token,
         expire_in = excluded.expire_in, obtained_at = excluded.obtained_at, updated_at = excluded.updated_at`
    ).run(String(shopId), shopeeApi.getEnv(), hasil.access_token, hasil.refresh_token, hasil.expire_in, Math.floor(Date.now() / 1000));
    jalankanSinkron().catch(() => { /* status gagal tercatat, terlihat di halaman Kalkulator */ });
    res.send(`Otorisasi berhasil untuk shop_id ${shopId} (environment: ${shopeeApi.getEnv()}). Data penjualan sedang diambil otomatis — <a href="/">kembali ke aplikasi</a>.`);
  } catch (err) {
    res.status(500).send(`Gagal tukar code jadi token: ${escapeHtml(err.message)}`);
  }
});

// Error yang tidak tertangkap (JSON rusak, file terlalu besar, bug): balas JSON singkat, bukan
// halaman HTML berisi detail teknis.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : err.status || err.statusCode || 500;
  if (status >= 500) console.error('[SERVER]', err);
  res.status(status).json({ error: status === 413 ? 'File atau data terlalu besar.' : status < 500 ? 'Permintaan tidak valid.' : 'Terjadi kesalahan di server.' });
});

app.listen(PORT, () => {
  console.log(`Shopee Margin Calc jalan di http://localhost:${PORT}`);
});
