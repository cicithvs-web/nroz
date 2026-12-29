---
name: web_preview
description: Panduan menjalankan aplikasi web lokal di sandbox dan membuka link preview publik (Cloudflare Tunnel) untuk user.
---

# Panduan Keahlian: Instant Web Preview & Server Lokal

Skill ini digunakan setiap kali user meminta membuat aplikasi web interaktif, landing page, dashboard, game HTML5 canvas, REST API, atau layanan backend yang perlu dibuka langsung di browser oleh user.

## Alur Kerja Cepat (Fast Shipping) Web App & Preview Publik

1. **Langkah 1: Tulis File Web Sekaligus di `/workspace/work/<proyek>/`**
   - Langsung buat file web (`index.html`, `styles.css`, `script.js`, atau backend Node/Python) secara paralel dalam **1 ronde** (tidak perlu `mkdir` terpisah atau membaca `/opt/templates`).
   - Pastikan server mendengarkan host `0.0.0.0` pada port tertentu (mis. `3000`, `8080`, atau `8137`).

2. **Langkah 2: Verifikasi Singkat & Nyalakan Server di Background**
   - Jalankan cek sintaks (`node --check`) + server background lewat `bash` dengan `run_in_background: true`:
     ```json
     {
       "command": "python3 -m http.server 8080 --bind 0.0.0.0",
       "workdir": "/workspace/work/myapp",
       "run_in_background": true
     }
     ```
   - Jika ingin mengambil screenshot cepat via Playwright, langsung pakai path terpasang: `executablePath: '/usr/local/bin/chromium'` dan `import { chromium } from '/usr/lib/node_modules/playwright-core/index.mjs'` — cukup **1× pass** (jangan mengulang skrip screenshot berkali-kali).

3. **Langkah 3: Buka Tunnel Publik dengan `start_web_preview`**
   - Panggil `start_web_preview({ port: 8080 })` untuk langsung mendapatkan link publik HTTPS (`https://*.trycloudflare.com`).

4. **Langkah 4: Kirim Hasil ke User**
   - Kirim link HTTPS publik (dan jika mengirim foto/ZIP, panggil `send_photo` / `send_file` sekaligus dalam 1 ronde paralel).
