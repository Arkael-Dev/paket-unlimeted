# paket-unlimeted

Bot Telegram pribadi untuk tembak paket Smartfren: beli dan aktifkan paket
langsung dari Telegram, terutama untuk memperpanjang masa aktif paket
unlimited. Logika API Smartfren diport dari aplikasi web smatpren
(login OTP, cek pulsa dan masa aktif, katalog paket, beli potong pulsa,
dan QRIS).

Bot ini pribadi: hanya satu ID Telegram (pemilik) yang bisa memakainya.
Orang lain yang chat ke bot akan diabaikan.

## Fitur

- Login nomor Smartfren dengan OTP lewat SMS, cukup sekali. Sesi disimpan
  terenkripsi di server dan diperpanjang otomatis; OTP lagi hanya kalau
  sesi benar-benar berakhir.
- Cek pulsa, status, masa aktif, dan paket aktif.
- Tembak Paket dari katalog lengkap 196 SKU (sama seperti menu All SKU di
  aplikasi web smatpren): tombol pintas **Perpanjang Masa Aktif** yang
  otomatis menampilkan paket Unlimited termurah dulu (tinggal tap, tanpa
  ketik kode SKU), **Hot SKU**, **Semua Kategori** (kategori lalu
  subkategori, 8 paket per halaman), **Cari Paket** dengan kata kunci,
  **Paket Rekomendasi Live** dari server, atau ketik kode SKU sendiri
  (boleh juga menempel link checkout berparameter `code=`; kode parsial
  yang unik di katalog dilengkapi otomatis lalu detailnya ditampilkan
  untuk dikonfirmasi). SKU `UNL40K28D5G_CLM` berlabel **Khusus Admin**
  di daftar dan detail paket, sama seperti web Arkael Paket.
  Harga yang dipakai saat checkout adalah harga live dari server
  Smartfren; kalau server tidak menjawab, bot memakai harga katalog dan
  memberi tahu bahwa harga server bisa berbeda.
- Bayar potong pulsa (selalu minta konfirmasi eksplisit dulu sebelum pulsa
  dipotong) atau QRIS (gambar QR dikirim ke Telegram, bot memantau status
  pembayaran dan memberi tahu hasilnya). Bila QRIS Smartfren menolak paket
  (ER 10), bot menjelaskan kemungkinan paket tidak bisa dibayar QRIS dan
  menyarankan potong pulsa, sama seperti web.
- Setelah pembelian berhasil, bot cek ulang dan menampilkan pulsa serta
  masa aktif terbaru.

## Persiapan

Butuh Node.js 18 atau lebih baru. Tidak ada dependensi npm.

1. Buat bot lewat [@BotFather](https://t.me/BotFather), simpan tokennya.
2. Cek ID Telegram kamu lewat bot @userinfobot.
3. Salin contoh konfigurasi lalu isi:

   ```sh
   cp .env.example .env
   nano .env
   ```

   Isi `BOT_TOKEN`, `OWNER_ID`, dan `SESSION_SECRET` (teks acak panjang,
   minimal 16 karakter). `SF_LANG` opsional.

4. Jalankan:

   ```sh
   node bot.js
   ```

   Lalu buka bot kamu di Telegram dan kirim `/start`.

## Jalan sebagai service (systemd)

Contoh unit ada di `paket-unlimeted.service` (folder `/opt/paket-unlimeted`,
user `clip`, sesuaikan bila perlu):

```sh
sudo cp paket-unlimeted.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now paket-unlimeted
sudo systemctl status paket-unlimeted
```

Pastikan file `.env` ada di folder bot dan hanya bisa dibaca pemiliknya:

```sh
chmod 600 /opt/paket-unlimeted/.env
```

## Perintah

| Perintah | Fungsi |
| --- | --- |
| `/start` atau `/menu` | Menu utama |
| `/cek` | Cek pulsa, masa aktif, dan paket aktif |
| `/tembak` | Pilih paket dari katalog lengkap (Perpanjang Masa Aktif, Hot SKU, kategori, cari), lalu bayar |
| `/login` | Login atau ganti nomor Smartfren (OTP lewat SMS) |
| `/batal` | Batalkan proses yang sedang jalan |
| `/bantuan` | Bantuan |

Menu juga tersedia sebagai tombol di bot: Cek Pulsa & Masa Aktif,
Tembak Paket, Paket Aktif Saya, Login / Ganti Nomor, Bantuan.

## Cara pakai

1. Tekan **Login / Ganti Nomor**, kirim nomor Smartfren, lalu kirim kode
   OTP yang masuk lewat SMS.
2. Tekan **Cek Pulsa & Masa Aktif** untuk melihat pulsa dan masa aktif.
3. Tekan **Tembak Paket**. Untuk perpanjang masa aktif, tekan
   **Perpanjang Masa Aktif** lalu tap paket Unlimited-nya. Atau jelajahi
   katalog lewat **Hot SKU**, **Semua Kategori**, dan **Cari Paket**.
   Periksa detail dan harga live-nya, lalu pilih **Bayar Potong Pulsa**
   atau **Bayar QRIS**.
4. Untuk potong pulsa, bot minta konfirmasi sekali lagi
   ("Ya, potong pulsa Rp ..."). Pulsa hanya dipotong setelah tombol itu
   ditekan.
5. Untuk QRIS, scan gambar QR yang dikirim bot. Bot memantau pembayaran
   sampai terbayar, gagal, atau kedaluwarsa.

## Keamanan

- Hanya `OWNER_ID` yang dilayani; chat dari ID lain diabaikan.
- Sesi Smartfren (refresh token) disimpan terenkripsi AES-256-GCM di
  `data/session.enc` dengan izin file `600`. Kuncinya dari
  `SESSION_SECRET`. Token bot, refresh token, dan session tidak pernah
  dicetak ke log atau dikirim ke Telegram.
- Jangan commit file `.env` dan folder `data/` ke repo (sudah masuk
  `.gitignore`).
- Kalau `SESSION_SECRET` diganti, sesi tersimpan tidak bisa dibaca lagi
  dan kamu harus login OTP ulang. Itu normal.
- Pembelian tidak pernah jalan tanpa konfirmasi eksplisit untuk potong
  pulsa, dan QRIS hanya aktif setelah kamu sendiri yang membayar.

## Struktur file

```text
paket-unlimeted/
  bot.js                  # bot Telegram (polling, menu, alur login & beli)
  botutil.js              # util murni: label Khusus Admin, error QRIS, input SKU
  catalog.js              # katalog 196 SKU: Hot SKU, kategori, cari, pagination
  skus.json               # data katalog SKU dari aplikasi web smatpren
  smartfren.js            # klien API Smartfren (auth, akun, katalog, bayar)
  store.js                # penyimpanan sesi terenkripsi
  paket-unlimeted.service # contoh unit systemd
  test/                   # tes node:test dengan fetch tiruan
  .env.example            # contoh konfigurasi
```

## Tes

```sh
node --test
```

Tes memakai fetch tiruan, tidak menghubungi server Smartfren dan tidak
memakai uang sungguhan.
