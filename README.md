# webiko-cursor

`@webiko/swarm-render` — render halaman apa pun jadi MP4 animasi swarm.

Ubah halaman web apa pun menjadi MP4 mulus berisi animasi **Swarm Rebuild** —
overlay tempat sekumpulan kursor agen menggambar setiap kotak dengan crosshair,
mengetik teksnya, lalu memainkan skor piano yang disintesis.

Tanpa dependensi npm. Renderer menjalankan Chrome/Chromium lokal lewat CDP
mentah, menggerakkan jam animasi tepat `1/fps`, mengambil screenshot tiap frame,
menyintesis soundtrack di `OfflineAudioContext` pada jam yang sama, lalu
meng-encode dengan ffmpeg.

Setiap render punya lead-in dan outro. Lead-in adalah slate Webiko — latar kertas
biru, kotak kuning bertanda W, dan nama halaman yang sedang disusun — bukan layar
hitam kosong. Outro mengumpulkan semua kursor ke satu simpul di tengah layar,
lalu overlay memudar ke halaman asli.

```bash
npx @webiko/swarm-render https://example.com out.mp4
```

## Kebutuhan

| Hal | Versi | Catatan |
|---|---|---|
| Node.js | **22+** | memakai `WebSocket` bawaan |
| Chrome / Chromium | 112+ | Chrome, Chromium, Edge juga bisa |
| ffmpeg | versi terbaru | `ffprobe` opsional |

Renderer mencari Chrome di lokasi instalasi umum, lalu jatuh ke `google-chrome`,
`chromium`, `chromium-browser`, dan `$PREFIX/bin` (Termux). ffmpeg dicari di
`PATH`.

Mau menentukan lokasi Chrome/ffmpeg sendiri:

```bash
CHROME_PATH=/path/to/chrome FFMPEG_PATH=/path/to/ffmpeg npx @webiko/swarm-render ...
# atau
npx @webiko/swarm-render --browser=/path/to/chrome --ffmpeg=/path/to/ffmpeg ...
```

## Pemakaian

```bash
# satu baris: default 1080p60, output otomatis dist/<host>-1920x1080.mp4
npx @webiko/swarm-render example.com

# landscape desktop, 1080p60, audio, tahan 2 detik di halaman jadi
npx @webiko/swarm-render \
  --url=https://www.webiko.my.id/ \
  --out=dist/webiko.mp4 \
  --size=1920x1080 --fps=60 --quality=85 \
  --hold=2000 --timeout=600

# pratinjau 720p cepat
npx @webiko/swarm-render --url=./demo/index.html --out=preview.mp4 --size=1280x720 --fps=30

# sekalian bikin salinan vertikal 1080x1920 untuk upload
npx @webiko/swarm-render --url=https://example.com --out=out.mp4 --tiktok
```

Bentuk posisional juga jalan: `swarm-render <url> <out.mp4> <speed>`. Host polos
(`example.com`) dianggap `https://example.com`; path lokal tetap diperlakukan
sebagai file.

Kalau menjalankan langsung dari folder repo (belum lewat registry):

```bash
node bin/swarm-render.js example.com
npm test
```

### Flag

| Flag | Default | Fungsinya |
|---|---|---|
| `--url=` | `demo/index.html` | halaman yang direbuild (URL atau file lokal) |
| `--out=` | `dist/<host>-<W>x<H>.mp4` | file output |
| `--size=WxH` | `1920x1080` | viewport yang dipakai untuk build |
| `--fps=` | `60` | frame rate output |
| `--speed=` | `1` | pengali kecepatan build |
| `--quality=` | `85` | kualitas JPEG per frame (70 sudah cukup) |
| `--hold=` | `1500` | milidetik menahan halaman jadi |
| `--intro=` | `1.6` | detik swarm berputar sebelum build |
| `--outro=` | `1.8` | detik swarm berkumpul di tengah setelah build |
| `--no-intro` | mati | langsung mulai dari build |
| `--no-outro` | mati | tanpa gerakan berkumpul; potong setelah hold |
| `--status-file=` | mati | tulis progres JSON (frame, ETA, layer) |
| `--timeout=` | `300` | detik maksimal menunggu build |
| `--no-hud` | mati | sembunyikan toolbar bawah |
| `--no-tour` | mati | jangan auto-scroll halaman |
| `--no-warm` | mati | lewati pemanasan konten (default: tunggu semua gambar/video) |
| `--blur` | mati | pertahankan `backdrop-filter` (lebih lambat) |
| `--encoder=` | `auto` | `libx264`, `h264_amf`, `h264_nvenc`, `h264_videotoolbox` |
| `--cpu-encode` | mati | paksa `libx264` |
| `--no-sandbox` | otomatis di container/Termux/root | teruskan `--no-sandbox` ke Chrome |
| `--gpu-mode=forced` | mati | paksa ANGLE/D3D11 + rasterisasi GPU |
| `--headless=` | `new` | `new` atau `old` |
| `--cap-size=WxH` | `1280x720` saat 1080p | ukuran tangkapan yang diperkecil (mode live) |
| `--debug` | mati | detail per frame, event suara, long task, dan log ffmpeg |
| `--keep-temp` | mati | simpan frame + audio sementara |
| `--live` | mati | mode screencast real-time lama |
| `--tiktok` | mati | sekalian render salinan vertikal 1080x1920 |

Audio disintesis, bukan sampel: piano kaca di E major pentatonik plus tik kertas
halus untuk mengetik dan klik. Rendering **senyap** — graf audio hanya menuju
tujuan offline/rekaman, tidak pernah ke speaker.

## Log render

Defaultnya log dibuat enak dibaca di terminal: kartu pembuka berisi halaman,
output, dan format; satu baris progres yang diperbarui di tempat (persentase,
frame, layer, fps, ETA); lalu ringkasan durasi, audio, dan ukuran file di akhir.
Kalau stderr dialihkan ke file, barisnya otomatis jadi teks polos tanpa warna
dan tanpa karakter carriage-return, ditulis tiap 15 detik supaya log tidak
membengkak. Set `NO_COLOR=1` untuk mematikan warna, atau `FORCE_COLOR=1` untuk
memaksa warna saat output dipipe. Log ffmpeg disembunyikan; hanya error yang
ditampilkan. Pakai `--debug` untuk detail per frame, event suara, dan log ffmpeg
lengkap.

Gambar dan video ditunggu sampai selesai dimuat sebelum frame pertama diambil,
jadi tidak ada tile blank yang muncul di tengah rekaman. Untuk halaman berat
(gambar 6000px, banyak carousel), pemanasan bisa memakan beberapa menit; itu
lebih baik daripada hasil yang bolong. Pakai `--no-warm` kalau ingin cepat dan
menerima risikonya.

Renderer juga memeriksa hasil tangkapan, bukan cuma jumlah layer. Kalau batas
item terlampaui, muncul peringatan bahwa bagian akhir halaman mungkin hilang —
bukan "selesai" diam-diam. Background yang kebetulan sama dengan warna halaman
tetap dicatat, jadi section gelap di atas body terang tidak berubah transparan.

## Termux (Android)

```bash
pkg update
pkg install nodejs-lts chromium ffmpeg
npm i -g @webiko/swarm-render

swarm-render --url=https://example.com --out=/sdcard/Download/out.mp4 \
  --size=1280x720 --fps=30 --cpu-encode --timeout=900
```

Catatan untuk ponsel:

- Tidak ada encoder H.264 hardware: pakai `--cpu-encode` (libx264). 1080p60 bisa,
  tapi lambat; 720p30 pilihan yang lebih waras di ponsel.
- Chromium di Termux harus jalan dengan `--no-sandbox` (paket ini menambahkannya
  otomatis saat mendeteksi `$PREFIX`).
- Render halaman ~20 detik bisa makan beberapa menit. Tetap colok charger dan
  biarkan Termux di foreground supaya Android tidak membekukannya.
- Kalau Chromium crash `SIGSYS`, jalankan `pkg install chromium` lagi setelah
  `termux-setup-storage`; sebagian perangkat butuh `--disable-gpu`.

## Linux / macOS / Windows

```bash
# Debian/Ubuntu
sudo apt install chromium ffmpeg

# Fedora
sudo dnf install chromium ffmpeg

# macOS
brew install --cask google-chrome
brew install ffmpeg
```

Windows: pasang Chrome dan taruh `ffmpeg.exe` di `PATH` (atau pakai
`--ffmpeg=C:\ffmpeg\bin\ffmpeg.exe`).

### Satu perintah, semua lingkungan

Tidak ada jalur render yang khusus satu OS. Yang berbeda hanya cara menemukan
Chrome/ffmpeg dan flag sandbox:

| Lingkungan | Ditangani otomatis |
|---|---|
| Windows | Chrome dari `Program Files`/`AppData`, `taskkill /T` untuk pohon proses, libx264 |
| macOS | Chrome dari `/Applications`, `SIGKILL`, ffmpeg dari `brew` |
| Linux desktop | `google-chrome`/`chromium` dari `PATH`, `--disable-dev-shm-usage` |
| VPS / Docker / Kubernetes / Podman | deteksi container → `--no-sandbox` + `--disable-dev-shm-usage` |
| WSL | deteksi kernel Microsoft → `--no-sandbox` + `--disable-dev-shm-usage` |
| Termux / Android | deteksi `$PREFIX` → Chromium + `--no-sandbox` + `--disable-dev-shm-usage` |

`--no-sandbox` tetap bisa dipaksa lewat flag kalau deteksinya meleset. `ffprobe`
opsional: tanpa itu render tetap jalan, hanya penyesuaian durasi audio live yang
dilewati. Encoder hardware yang gagal otomatis jatuh ke libx264.

Di VPS tanpa GPU, Chrome memakai software rendering; hasilnya sama, hanya lebih
lambat. Di ponsel, 720p30 jauh lebih nyaman daripada 1080p60 — frame 1080p
disimpan ke folder temp sebelum di-encode, jadi sisakan ruang beberapa GB.

## Pasang animasinya di situs sendiri

Animasi itu sendiri adalah content script biasa — tidak perlu instal ekstensi:

```html
<script src="https://cdn.jsdelivr.net/npm/@webiko/swarm-render/extensions/swarm-rebuild/swarm.js"></script>
```

Ia mulai saat load, menggambar di atas halaman, dan membiarkan halaman tetap utuh
saat selesai. Versi ekstensi di `extensions/swarm-rebuild/` menambahkan tombol toolbar,
shortcut keyboard, dan screenshot untuk iframe cross-origin.

## Cara kerjanya

1. Menjalankan Chrome headless **pribadi** (`--user-data-dir` di folder temp).
   Renderer hanya mematikan proses anak itu, tidak pernah browser pribadimu.
   Semua kode yang berjalan di halaman tinggal di `scripts/page-runtime.js` dan
   dipasang sebagai satu antarmuka `window.__swarmPage`; renderer tidak lagi
   menulis potongan JS ke dalam string.
2. Scroll halaman, paksa semua gambar/background jadi eager, lalu tunggu sampai
   semuanya selesai diunduh — termasuk slide di carousel tersembunyi dan video
   hero — baru menyuntikkan `swarm.js`.
3. Menahan `engine.start()`, mengganti `requestAnimationFrame`, lalu menggerakkan
   jam animasi tepat `1/fps` dan mengambil screenshot tiap frame: lead-in (swarm
   mengelilingi slate Webiko), rebuild, lalu outro tempat swarm berputar masuk
   membentuk simpul di tengah layar dan overlay memudar. Auto-scroll memakai
   langkah piksel bulat; scroll anchoring dan `scroll-behavior: smooth` dimatikan
   dulu supaya browser tidak menggeser halaman sendiri di tengah rekaman.
   Transisi CSS diskalakan dengan `Animation.setPlaybackRate` supaya mengikuti
   waktu video, bukan waktu dinding.
4. Mencatat setiap event suara beserta waktu animasinya selama frame direkam,
   lalu memutar ulang log itu ke `OfflineAudioContext` per potongan 20 detik
   (dengan lookback 5 detik untuk ekor piano/reverb) dan menyambung PCM-nya jadi
   satu WAV sepanjang klip. Potongan kecil menghindari timeout/memori pada
   halaman panjang. Suara mengetik jatuh tepat di frame yang menampilkan
   karakternya.
5. Meng-encode frame + audio dengan ffmpeg (BT.709, yuv420p, AAC 192k), memudarkan
   ekor, dan membersihkan folder temp.

Mode lama `--live` merekam tab secara real-time. Masih disimpan untuk halaman
yang menolak stepping deterministik, tapi bisa kehilangan frame di mesin lambat.

## Batasan

- Chrome headless tidak bisa melewati bot challenge atau login untukmu.
- Iframe cross-origin digambar dari screenshot saat klik; ekstensi butuh gesture
  pengguna untuk itu.
- Embed YouTube (`youtube.com`, `youtube-nocookie.com`, `youtu.be`) sengaja
  dilewati. Tangkapan cross-origin-nya biasanya consent wall atau halaman
  "configuration error", jadi section-nya dibiarkan bersih daripada menampilkan
  kotak rusak.
- Font berasal dari halaman. Di Linux/Termux polos, pasang `fontconfig` + paket
  font kalau teks tampil sebagai kotak.
- Halaman dengan `prefers-reduced-motion: reduce` bisa mematikan animasinya
  sendiri; overlay tidak bergantung pada itu.

## Tes

```bash
npm test
```

Tes berjalan tanpa browser dan tanpa dependensi: `scripts/page-runtime.js`
diuji dengan window tiruan. Yang dicek antara lain scroll lock, pemanasan media,
jam deterministik, gesture build, gather/fade outro, event suara, dan potongan
audio offline.

## Publish

Paket ini dipublikasikan sebagai `@webiko/swarm-render`. Scope `webiko` harus
dimiliki akun/org npm yang sama.

```bash
npm login                      # sekali saja
npm publish                    # prepublishOnly menjalankan npm test
npm view @webiko/swarm-render  # cek hasil
npm i -g @webiko/swarm-render  # uji dari registry
swarm-render --help
```

Versi dinaikkan dulu (`npm version patch|minor|major`) sebelum publish ulang.
Kalau scope `webiko` tidak bisa diklaim, ganti nama paket ke scope akunmu
(`@<username>/swarm-render`) di `package.json`.

## Kredit

Ide dan motion design aslinya bukan milik proyek ini. Animasi di
`extensions/swarm-rebuild/swarm.js` diadaptasi dari:

- **Swarm** — [Joel Califa](https://joelcalifa.com) ([@califa](https://github.com/califa),
  [demo](https://califa.github.io/swarm-site/),
  [source](https://github.com/califa/swarm-site)). Konsep asli: set kursor
  multiplayer, fisika swarm/flocking, koreografi build (kotak, mengetik, guides,
  duplikat), ruler, dan tampilan keseluruhan.
- **Swarm Rebuild / swarm-cursors** — [Dhvanil Patel](https://github.com/DhvanilPatel/swarm-cursors).
  Ekstensi Chrome yang membawa engine animasi itu ke halaman mana pun;
  `extensions/swarm-rebuild/swarm.js` di repo ini berasal dari sana.

Yang ditambahkan proyek ini: renderer headless deterministik, penyiapan
gambar/video sebelum rekaman, sintesis audio offline frame-locked, encoding
ffmpeg, dan CLI tanpa dependensi.

Proyek lain yang mirip tapi **tidak** dipakai di sini:
[Ricco-Mallick/Swarm-Cursor-component](https://github.com/Ricco-Mallick/Swarm-Cursor-component)
(implementasi ulang independen sebagai web component).

## Lisensi

Kode renderer, CLI, dan tooling di repo ini: **MIT**.

Engine animasi di `extensions/swarm-rebuild/swarm.js` berasal dari karya Joel Califa dan
Dhvanil Patel yang **tidak menyertakan lisensi eksplisit**. Kalau kamu ingin
memakai ulang bagian animasi itu di luar proyek ini, tanyakan dulu ke kedua
penulisnya.
