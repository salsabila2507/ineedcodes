# HOME-17: matriks perbaikan dan bukti

Dasar `f564e44`, versi paket tetap `1.13.5`. Nomor mengikuti urutan laporan, bukan urutan commit. **Teruji** berarti kontrak tertentu teramati dengan fixture, bukan jaminan semua kombinasi. `npm test` menjalankan smoke, instalasi tarball offline, lalu `node --test` atas berkas `test/*.test.mjs`. `npm run test:audit` mengulang bagian terakhir. `npm run syntax` memeriksa seluruh modul, termasuk fixture. Tidak ada skrip lint terpisah.

| ID | Bukti sebelum | Sesudah / cara membuktikan |
|---|---|---|
| H1 | Grant sesi tetap berlaku sesudah `/perm safe` | `audit-permissions`: edit kedua dan MCP perlu keputusan baru; jawaban dini maupun parsial tidak berlaku untuk pertanyaan berikutnya, pertanyaan batal tidak menggantung. |
| H2 | Jawaban sekali bisa memilih opsi `allow_always` | `audit-permissions`: hanya pilih cakupan yang diminta. Jika agen tidak menawarkan izin sekali, tolak. |
| H3 | Ringkasan ACP bisa masuk endpoint API | `audit-acp-privacy`: batas rute pada pemadatan, pemulihan, memori dan kunci. Kontrol positif riwayat pada rute asal. `audit-provider-boundary`: permintaan tidak mengikuti pengalihan HTTP. |
| H4 | Model `personOnly` terpilih atau diprobe tanpa sesi manual | `audit-acp-privacy`: tanpa proses agen pada jalur otomatis; jalur manual CLI dipisahkan. Tidak mencoba akun atau login sungguhan. |
| H5 | Batal pada wizard sesudah reset menghilangkan dua profil | `audit-reset`: bandingkan byte config sebelum/sesudah batal, jawaban lama, EOF, kegagalan rename; hanya ganti sesudah wizard sukses. CLI dan sesi; tambah provider juga transaksional. |
| H6 | `/init` kedua menghapus aturan setelah judul umum | `audit-init`: fixture dokumen pengguna dibandingkan per byte, dua kali pada CLI/sesi; hanya rentang penanda generator diperbarui. Penanda ambigu ditolak. |
| H7 | README menyebut seluruh proses terkurung dan rahasia mustahil terkirim | **Koreksi batas produk**, bukan sandbox baru. File tools menolak path di luar proyek dan path kredensial; shell/proses memiliki hak OS dan env pengguna. Smoke menguji file ditolak, shell fixture bisa berjalan; tanpa pengujian pengelakan. |
| M1 | Stream tugas live tidak mendapat EOF | `audit-host`: terminal dan EOF sebelum/saat/sesudah pekerjaan; stream global tetap terbuka. |
| M2 | ID ulang, antrean batal tanpa terminal, submit saat shutdown | `audit-host`: ID unik antarhost, antre sah vs tak dikenal/kedaluwarsa, replay terbatas, 503 setelah shutdown, hasil akhir saat SIGTERM. |
| M3 | `é` terbelah antar-chunk menjadi dua karakter pengganti | `audit-host`: body diukur per byte dan didekode satu kali; string pada antrean cocok persis. |
| M4 | Dua proses diklaim berbagi antrean | **Batas produk**: antrean per host di memori, bukan lock lintas proses. README menganjurkan folder berbeda. `audit-host` menguji host independen. |
| M5 | 160 token fixture dilaporkan 80 | `audit-workers`: 3 respons × 40 terhitung 120 pada batas 100, tidak ada permintaan keempat. Humanizer terhitung. Bukan plafon tagihan keras; usage dapat hilang. |
| M6 | Ketiga permintaan worker terpotong menjadi dua | `audit-workers`: alpha, beta, gamma selesai dan kembali ke ID yang benar; puncak dua worker. |
| M7 | Harga atau tautan berubah diam-diam | `audit-humanize`: harga hilang/ditukar, mata uang dan URL salah ditolak pada Markdown/HTML. Markdown bertautan tidak ditulis ulang. Bukan pemeriksa kebenaran semua prosa. |
| M8 | Mode plan dari menu kembali build pada proses baru | `audit-config`: pilihan menu, restart, JSON dan efek runtime. |
| M9 | Membaca `/config searchurl` menghapus nilai | `audit-config`: baca tidak menulis; `off` menghapus secara eksplisit. |
| M10 | Switch profil menyalin alias sumber ke tujuan | `audit-config`: dua profil, dua alias, switch ulang; override env profil sumber tidak tersimpan. |
| M11 | Handshake ACP tidak merespons stop, `cancelled` menjadi Done | `audit-acp-lifecycle`: tenggat, abort selama handshake, hasil batal dan proses fixture berhenti. |
| M12 | File kotor yang berubah lagi atau `??` hilang tidak dilaporkan | `audit-acp-lifecycle`: cek gabungan path dan sidik file pada probe repositori sementara. |
| M13 | 24.000 karakter menjadi 20.000 tanpa pemberitahuan | `audit-read`: periksa isi yang diterima provider; baca lanjut dari offset termasuk baris panjang. |
| M14 | Dua nama MCP dinormalisasi sama, alat kedua hilang | `audit-mcp`: benturan setelah normalisasi/pemotongan; 8 rute tetap mengarah ke alat asli. |
| M15 | Boost/worker menyimpan hasil sementara | `audit-workers`: dua recall/store dalam kontrol, nol tambahan dengan `skipMemory` pada induk dan anak. Smoke menjalankan boost di repositori fixture. |
| M16 | Executable `./…` dicari dari cwd induk | `audit-process-cwd`: mulai executable relatif di folder proyek, baca hasil aktual, hentikan. |
| M17 | 100 checkpoint per menit hanya 99 ID | `audit-session-id`: 105 penyimpanan, ID menunjuk konten sendiri; kegagalan alokasi bukan ID sukses. |
| M18 | Sinkronisasi menimpa direktori pengguna | **Parsial**. `audit-skills`: bila konflik dengan nama apa pun, semua ditolak sebelum tujuan berubah. Smoke sumber Git lokal netral untuk instalasi awal. `audit-skill-transaction`: staging gagal atau publikasi gagal setelah file pertama: byte pribadi tetap, file baru dibersihkan. Publikasi atomik per file, bukan seluruh direktori. Direktori lama tidak diambil alih atau diperbarui; rollback tidak dijamin saat proses mati atau filesystem rusak. Tidak menguji sumber eksternal. |
| M19 | Generator menulis ke HOME, tanpa gate atau berkas pendamping | **Parsial**. Keluaran inspeksi ke staging temporer di luar HOME dengan `gated: true`. `audit-skills` memeriksa guard statis dan loader pada fixture. Output generator ditandai `inspectionOnly` agar tidak dapat diinstal. Manifes yang disediakan diverifikasi sebelum publikasi: jalur hilang, tambahan, atau hash berbeda ditolak. Sumber legacy tanpa manifes tidak memiliki jaminan kelengkapan. Tidak menjalankan konversi materi operasional. |

| ID | Temuan dokumentasi, paket, dan harness | Cakupan |
|---|---|---|
| L1 | Skema HTTP | README: contoh, `text` wajib string, batas body 100.000 byte, cuplikan `accepted`, event `ready/text`, retensi dan status. `audit-host`/smoke. |
| L2 | Pengaturan tidak seluruhnya lewat menu; `/config maxSteps` bukan setter | README membedakan menu, setter, JSON dan env. `audit-config`: 11 pilihan, 15 ejaan setter, 32 field, restart dan efek runtime. |
| L3 | Status kunci "saved" tanpa kunci | `audit-config`: cek status tanpa kunci, nilai rahasia tidak dicetak. |
| L4 | Salah kategori MCP dan kebijakan remote `ask` | MCP memakai izin shell, bukan net. `audit-host`: remote `ask` nol tulis/jalankan, `allow` satu file dan satu perintah. One-shot non-TTY berbeda, diungkap sebelum mulai. |
| L5 | `tui` seolah mengalahkan TTY/NO_COLOR, warna mati bukan log bersih | README: kedua stream harus TTY, gunakan pipe untuk log. `audit-cli`: periksa sel terminal, alternate screen, paste/delete, `/help`, provider batal/sukses dan izin. |
| L6 | Tautan relatif README tidak ada dalam paket | `test:pack`: instal tarball, verifikasi target seluruh tautan relatif, isi allowlist, import, bin, help dan versi. Tidak menambahkan pack opsional. |
| L7 | Sumber kosong dianggap sukses | `audit-skills`: sumber kosong ditolak sebelum menulis; fixture netral dan target lama dibandingkan. |
| L8 | Fuzz mengabaikan exit nonnol/signal/efek | `audit-fuzz` menguji CLI palsu exit 7 dan exit 0 tanpa efek. `FUZZ_SEED=6135 FUZZ_ITERATIONS=120 FUZZ_WORKERS=2 npm run fuzz`: setiap proses harus exit 0, tanpa signal/timeout, config + marker file benar. |
| L9 | `.pathname` tidak portabel | `fileURLToPath`; direktori fixture mengandung spasi dalam `audit-fuzz`. |
| L10 | CI memeriksa sintaks CLI saja dan PTY `--version` saja; tanpa fuzz | Workflow Node 20: `npm run syntax`, `npm test`, `npm run fuzz` pada Ubuntu/macOS/Windows. PTY Unix; Windows CI bukan uji manusia di cmd.exe. |

**Tambahan yang ditemukan saat validasi:** perbaiki alias model/reason dan input picker agar tidak menjadi tugas provider; repaint `/help` terminal polos agar semua baris tetap terlihat; `parallelReads:1` benar-benar serial. Uji: `audit-cli`, `audit-config`. Setup semula tidak memuat harness tertelusur untuk semua alur ini: seluruh fixture baru ada di repo.

**Batas pengukuran:** fixture lokal terisolasi, bukan uji provider, login, bot Telegram, billing, installer, registry npm, Antigravity, atau kualitas/kelengkapan isi skill operasional. Matriks ini tidak menyiratkan semua kombinasi pengaturan × OS × terminal, isolasi proses, serialisasi dua CLI, atau keamanan absolut. Hasil CI harus diambil dari SHA PR yang akan ditinjau, bukan dari daftar pekerjaan workflow.
