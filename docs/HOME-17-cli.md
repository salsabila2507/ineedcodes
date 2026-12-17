# HOME-18 — matriks harness CLI dan PTY (subagent 7)

**Sesudah integrasi:** `node --test test/audit-cli.test.mjs` pada arsip gabungan `5316e85`: **60/60 hijau, 0 skip**, 15,9 dtk. Pembanding `6dba766`: 59/60 hijau, satu merah (reset belum masuk). Semua baris bertanda R di bawah menunjukkan kondisi sebelumnya.

Perintah: `node --test test/audit-cli.test.mjs`. Dasar produk `f564e44`, harness `b984750` + `f4a4fb5`, Linux Node 24. Hasil dasar **52/60 hijau, 8 merah**, 0 skip. Nama subtes memuat perintah atau alias secara harfiah. Setiap alias pipe dasar berjalan dalam proses sendiri; keluaran atau efek dari perintah lain tidak bisa menggantikan buktinya. `R` = merah pada dasar, bukan status hasil integrasi.

| ID | Perintah dan alias | Bukti hasil/efek yang diperiksa |
|---|---|---|
| C01 | `--version`, `-v`, `version`; `--help`, `-h`, `help`; flag salah | Versi persis dari package.json, pilihan serve/provider, status keluar 1 untuk flag salah. |
| C02 | CLI `--reset`, CLI tanpa config | Tolak penghapusan: byte config tetap; `q` setup pertama: exit 1, tidak membuat config. |
| C03 | CLI `provider`, `provider list/add/use/remove`; subperintah salah | Profil aktif bertanda; CRUD dan model dari disk; subperintah salah exit 1. |
| C04 | Tugas satu kali dan `--child` | Dua prompt fixture tiba dengan isi tepat, dua jawaban `PAPER-REPLY`, exit 0. |
| C05 | `--resume`, `-r`; `/resume`, `/resume <id>`, `resume <id>`; `/copy all` | Satu giliran dibaca dari disk, kode sesi benar, `last-copy.txt` berisi dua pesan. |
| C06 | `acp`, `acp list`, agen tidak ada/tidak dikenal | Katalog di HOME kosong; tidak memulai installer. |
| C07 | `acp opencode`, `acp oc`, `-m/--model`, `--mode` | Agen sintetis mendapat `session/set_config_option`, isi tugas bukan flag, jawaban echo, izin pipe ditolak. |
| C08 | `skills-sync`, `unlock` | Sumber lokal tidak ada: gagal tanpa skill terpasang. Keyword kosong tidak menulis; keyword sintetis tersimpan. Jalur sync positif milik suite skill, bukan tes ini. |
| C09 | `serve --port=… --dir …`, `telegram --token fixture --chats=11 --dir=…` | CLI mengikat loopback, `/health` tanpa cwd/model; stub Telegram menerima polling. POSIX memastikan SIGTERM + `Stopped.` + exit 0; Windows hanya terminasi proses. |
| S01 | `/help`, `/bantuan`, `bantuan`, `help`, `help2`, `?`, `tolong`; `/menu`, `menu` | Bagian getting started dan `/compact`, pilihan menu ke-12 membuka help. |
| S02 | `/status`, `status`; `/plan`, `plan`; `/build`, `build` | Status menyebut provider fixture; pesan mode baca/tulis. |
| S03 | `/clear`, `/cls`, `cls`, `clear`, `bersihkan`; `/new`, `new` | Konfirmasi lupa percakapan dan sesi baru tanpa tugas provider. |
| S04 | `/perm`, `perm`, `permission`, `izin`; `perm auto`, `permission shell allow`, `izin edit allow` | Daftar grant kosong; izin berubah di JSON. Penegakan runtime milik suite izin. |
| S05 | `/reason`, `reason`, `reason high`; `/depth`, `depth`, `depth deep` | Toggle low/high; kedalaman disimpan. **R: `reason high`** terkirim ke provider, seharusnya lokal. |
| S06 | `/memory`, `memory`, `memory on`; `/humanizer`, `humanizer`, `humanizer off` | Status awal dan flag tersimpan; tidak memakai layanan memori. |
| S07 | `/theme`, `theme`, `tema`, `theme light`, `tema nord` | Nama terpilih dari menu atau perubahan tema di JSON. |
| S08 | `/config`, `/config show`, `config`, `setting`, `settings`, `atur`, `pengaturan`, `/config-menu` | Opsi menu nyata, batal; tidak ada completion. |
| S09 | `/config model/models/modelsuffix/mode/depth/reasoning/edit/shell/net/theme/humanizer/memory/baseurl/url/searchurl`; `config modelsuffix` | Membaca field JSON dari proses terpisah sesudah setiap setter. Pengujian field lanjutan JSON/env milik suite konfigurasi. |
| S10 | `/model`, `model`, `models`, `ganti model`, `pilih model`; `model paper-two`, `models paper-three` | Pilih item 1 dari katalog. **R:** pipe buffered `1` dijadikan steer, bukan jawaban picker. **R×2:** alias berargumen menjadi prompt provider. |
| S11 | `/provider`, `provider`, `providers`, `ganti provider`, `pilih provider`, `provider use paperlab`, `providers 1`, `/provider new unmade` | Daftar menyebut profil aktif; pemilihan nama/nomor; wizard alias `new` batal. Alur tambah sukses ada di P03. |
| S12 | `/acp`; `/mouse`; `/copy`, `/copy all`; `/compact`, `compact` | Daftar agen, perubahan capture, respons tanpa riwayat (berkas salinan positif C05), menolak kompaksi kosong. |
| S13 | `/boost`, `boost`, `/boost cancel`, `boost cancel`; `/init`, `init` | Petunjuk isolasi, tidak ada run yang dibatalkan; AGENTS.md dibuat di folder fixture. Run boost nyata diuji suite boost. |
| S14 | `/skills`, `skills`, `skills stationery`; `/mcp`, `mcp`, `/mcp reload` | Daftar/lookup dalam HOME kosong, tidak mengunduh apa pun; tidak ada server MCP. Protokol positif ada di smoke mini-mcp. |
| S15 | `/setup`, `setup`, `/reset`, `reset`; `/stop`, `stop`; `/unknown-fixture` | Setup batal; **R:** reset kehilangan config saat ditolak; stop idle dan slash tak dikenal tidak dikirim ke model. |
| S16 | `/exit`, `/quit`, `/keluar`, `exit`, `quit`, `q`, `:q`, `:q!`, `bye`, `keluar` | `Goodbye.` + perintah `/init` berikutnya tidak membuat AGENTS.md. |
| P01 | PTY plain `NO_COLOR=1`: `/helpx`, Backspace, Enter | X hilang dari sel terminal. **R:** layar akhir hanya berisi satu baris bantuan. Dikonfirmasi terpisah dengan `tmux capture-pane -p`. Tanpa alternate screen. |
| P02 | PTY TUI: bracketed paste dua baris + Backspace + Enter, `/help` | Dua baris nyata di composer, penghapusan X, nol chat sebelum Enter, tepat satu body dengan newline, jawaban terlihat; help awal–akhir tampak bersamaan. Transisi `1049h,l`. |
| P03 | PTY TUI `/provider add trial` batal/sukses | Wizard di layar normal, batal mempertahankan byte config. Sukses setelah `models` + `chat/completions`, profil aktif di `/status` dan JSON, teks kunci sintetis tidak tercetak. Tiga pasang transisi alt-screen. |
| P04 | PTY TUI: persetujuan awal `y`, kemudian baru `n` atau `y` setelah pertanyaan spesifik `write_file paper.txt` | **R×2:** basis menulis `paper.txt` dengan jawaban awal. Tes menunggu request terblokir, input awal diproses, dan baru kemudian melepaskan respons stub. Sesudah fix, hanya y segar boleh menghasilkan isi `fixture note`. |
| P05 | PTY ACP palsu `/model 2`, `/mode fixture`, `/thinking`, `quit` | Ubah model yang didukung, dua kali laporan opsi tak tersedia; tidak memakai API, tidak membuka sesi Antigravity. |

**Batas:** ini bukan produk kartesius semua UI × semua opsi × semua OS. Setup pertama positif, penghapusan provider sesi positif, alias keluar lain dari shell ACP, credential/installer/billing, cmd.exe interaktif, proses produksi tidak diklaim oleh tes khusus ini. Python bawaan + POSIX PTY diperlukan hanya untuk enam tes PTY; tes lain tetap berjalan di Windows. Seluruh HOME/config/cwd sementara, PATH dibatasi, fetch anak diganti stub, nol rahasia environment diinformasikan ke proses CLI. Jalur tarball, fuzz, CI dan verifikasi lintas platform milik induk.
