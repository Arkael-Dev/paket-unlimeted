# paket-unlimeted

Bot Telegram @unlimitedpaket_bot untuk tembak paket Smartfren: beli dan
aktifkan paket langsung dari Telegram, terutama untuk memperpanjang masa
aktif paket unlimited. Logika API Smartfren diport dari aplikasi web
smatpren (login OTP, cek pulsa dan masa aktif, katalog paket, beli potong
pulsa, dan QRIS).

Menu dan katalog bisa dipakai owner dan pengguna biasa; setiap pengguna
Telegram login nomor Smartfren-nya sendiri dan sesinya terpisah per
pengguna (tembak paket, paket aktif, poin, klaim poin harian, riwayat).
Paket khusus admin tetap lewat bukti biaya admin dari web Arkael Paket
(arkaelpaket.us.ci): pengguna mengirim screenshot bukti beserta kode
ordernya, bukti diteruskan ke pemilik dengan tombol Setujui/Tolak.
Sesudah disetujui, pembeli mengaktifkan paketnya sendiri dari bot dengan
potong pulsa (login OTP nomornya sendiri, sekali pakai).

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
- **Bayar Digital Admin (Smartfren + XL)**: harga paket + markup Rp1.500,
  pembeli memilih QRIS dinamis GoPay/ShopeePay (payload statis dari env
  `QRIS_GOPAY`/`QRIS_SHOPEE`, `QRIS_STATIC` lama dikenali; env kosong =
  bot bilang QRIS dinamis belum diaktifkan, tidak fallback foto statis).
  Nominal unik total+1..99, QR berlaku 15 menit. Pembeli mengirim
  screenshot bukti berkode order; vision (Arkael AI, `ARKAEL_AI_API_KEY`,
  model `ARKAEL_AI_VISION_MODEL` opsional) membaca nominal unik, merchant
  tujuan, status berhasil, dan waktu. Cocok persis = otomatis disetujui
  lalu QRIS paket operator dibuat dari sesi pembeli dan dikirim ke admin
  untuk dibayar dari uang pembeli (pulsa pembeli tidak dipotong, pembeli
  tidak bayar dua kali); ragu/tidak cocok/kedaluwarsa diteruskan ke admin
  dengan tombol Setujui/Tolak. Hash screenshot anti pakai ulang, order
  satu kali pakai.
- **Bukti biaya admin paket khusus admin**: pengguna web Arkael Paket yang
  membeli paket khusus admin membayar biaya admin (default Rp5.000) ke
  QRIS owner, lalu mengirim screenshot bukti + kode order (`AP-XXXXXX`)
  sebagai caption foto ke bot ini. Bukti diteruskan ke owner dengan
  keterangan kode order, nomor Smartfren, SKU, biaya, dan pengirim, plus
  tombol **Setujui** / **Tolak**. Setelah disetujui, pembeli menerima
  tombol **Aktifkan Paket (Potong Pulsa)** di bot ini (juga tampil di menu
  utama pembeli selama order masih approved): pembeli login nomor
  Smartfren-nya sendiri lewat OTP (nomor
  harus sama dengan nomor di order), melihat paket, harga, dan pulsanya,
  lalu konfirmasi eksplisit sebelum pulsa dipotong. Aktivasi sukses
  menandai order `used` dan owner dinotifikasi; aktivasi gagal (pulsa
  kurang / ditolak Smartfren) tidak menghanguskan persetujuan. Persetujuan
  hanya sekali pakai: order `used` tidak ditawari tombol lagi dan
  aktivasi kedua ditolak, membeli lagi harus bayar biaya admin lagi dan
  disetujui lagi. Pembeli juga tetap bisa bayar potong pulsa di web.
  Bila ditolak, pengguna diminta membuat order baru. Kode salah,
  kedaluwarsa (bukti maks 2 jam), atau sudah diproses dibalas pesan jelas
  dan tidak diteruskan ke owner. Order disimpan bersama web di file
  `ORDERS_FILE`.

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
   minimal 16 karakter). `SF_LANG` opsional. Untuk alur biaya admin, isi
   `ORDERS_FILE` menunjuk file order milik web Arkael Paket, contoh
   `/opt/paketan-arkael/data/orders.json`, supaya bot dan web membaca
   order yang sama.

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
| `/komplain` | Kirim keluhan ke admin (chat pribadi); admin membalas lewat bot dengan tombol Balas pada komplain itu. Menu Axis di bot masih tahap percobaan |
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

- Menu dan katalog untuk semua pengguna di chat pribadi, masing-masing
  dengan sesi nomornya sendiri. Paket khusus admin tidak bisa langsung
  dibeli pengguna biasa dari menu; jalurnya tetap order web + bukti biaya
  admin + persetujuan owner + aktivasi sekali pakai. Tombol
  Setujui/Tolak hanya bisa ditekan owner, tombol aktivasi hanya bisa
  dipakai pemilik order.
- Sesi Smartfren owner (refresh token) disimpan terenkripsi AES-256-GCM di
  `data/session.enc` dengan izin file `600`. Sesi pengguna biasa disimpan
  terpisah per pengguna Telegram di `data/buyer-sessions.enc` (enkripsi
  dan izin yang sama, file yang sama dengan sesi aktivasi pembeli), jadi
  sesi antar pengguna tidak pernah tertimpa.
  Kuncinya dari `SESSION_SECRET`. Token bot, OTP, refresh token, dan
  session tidak pernah dicetak ke log atau dikirim ke Telegram.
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
  adminfee.js             # alur bukti biaya admin: terima bukti, tombol owner
  digitalpay.js           # bayar digital markup: nominal unik, nilai bukti
  qrisdyn.js              # QRIS dinamis GoPay/ShopeePay dari env (pola Clipper)
  proofvision.js          # vision pembaca screenshot bukti via Arkael AI
  buyer.js                # aktivasi pembeli disetujui: OTP, konfirmasi, potong pulsa
  complaint.js            # komplain pengguna ke owner + balasan admin lewat bot
  orders.js               # order biaya admin bersama web (salinan identik)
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

Menu semua pengguna: Tembak Paket, Paket Aktif Saya, Poin (SmartPoin + katalog hadiah + tukar poin), Klaim Poin Harian, Riwayat Transaksi (filter Paket/Pulsa/Poin), Login/Ganti Nomor, Bantuan. Perintah: /poin, /klaim, /riwayat.
