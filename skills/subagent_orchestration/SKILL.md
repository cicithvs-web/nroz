---
name: subagent_orchestration
description: Panduan orkestrasi & pendelegasian tugas ke Subagent mandiri dengan peran dinamis (Pola Orkestrasi ala Antigravity).
---

# Panduan Keahlian: Orkestrasi Subagent Mandiri (Pola Antigravity)

Skill ini digunakan ketika user memberikan tugas besar, kompleks, berdurasi panjang, atau membutuhkan banyak langkah teknis beruntun (multi-turn loop). Sebagai Lead Agent, kamu tidak perlu mengerjakan semua langkah sendirian di chat utama.

## Mengapa Menggunakan Subagent?
1. **Context Window Terisolasi & Hemat Token:**
   Loop coding, trial-and-error debugging, atau riset web mendalam terjadi di sandbox subagent. Chat utama kamu dengan user tetap bersih, padat, dan hemat token.
2. **Keahlian Khusus & Persona Ahli:**
   Subagent beroperasi dengan fokus 100% pada perannya tanpa terdistraksi oleh riwayat chat lain.

## Cara Menggunakan Tool `delegate_task`, `delegate_parallel_tasks`, & `manage_worktree`
Panggil tool `delegate_task` dengan parameter:
- `role`: Nama peran subagent.
  - Preset standar: `"coder"`, `"researcher"`, `"tester"`, `"general"`.
  - **Peran Kustom Dinamis (Bebas):** Kamu bebas menciptakan peran baru apa pun sesuai kebutuhan (contoh: `"Cybersecurity Auditor"`, `"Data Analyst"`, `"Game Story Writer"`, `"DevOps Specialist"`, `"UI Designer"`, dll).
- `role_description`: Deskripsi persona, keahlian khusus, dan standar output subagent (sangat disarankan diisi jika membuat peran kustom).
- `task`: Instruksi tugas lengkap dan spesifik.
- `resume_id`: ID subagent sebelumnya (`sub_xxxxxx`) bila ingin meminta revisi tanpa mengulang konteks dari nol.
- `use_worktree`: Set `true` bila menugaskan beberapa coder di repo yang sama (`delegate_parallel_tasks`) agar masing-masing bekerja di Git Worktree terisolasi (`/workspace/.worktrees/<id>`).
- `max_rounds`: Batas ronde tool subagent (default: 50, maksimal: 300, atau `0` untuk unlimited dengan Doom-Loop Guard).

Setelah subagent yang memakai `use_worktree: true` selesai:
1. Periksa daftar atau diff perubahan dengan `manage_worktree({ action: "list" })` atau `manage_worktree({ action: "diff", agent_id: "sub_xxxxxx" })`.
2. Gabungkan otomatis ke repo utama sekaligus bersihkan worktree & branch sementara dengan `manage_worktree({ action: "merge", agent_id: "sub_xxxxxx" })`.

## Konvensi Folder Kerja Subagent
- Seluruh eksperimen, source code, dan draft subagent ditaruh di:
  `/workspace/work/<nama_proyek>/`
- Hasil akhir (artefak siap pakai atau deliverable) ditaruh di:
  `/workspace/artifacts/`

## Alur Setelah Menerima Laporan Subagent
1. Subagent akan mengembalikan laporan ringkas hasil pekerjaannya ke Lead Agent.
2. Lead Agent membaca laporan tersebut, menyimpulkannya dengan ramah kepada user Telegram, dan mengambil tindakan lanjutan yang relevan (misalnya menyalakan web preview dengan `start_web_preview` atau mengirimkan file artefak dengan `send_file`/`send_photo`).
