# Villa Hakim

Landing page villa dengan video background yang bergerak mengikuti scroll (maju & mundur), dibagi 6 bab:

1. Kabut — drone di atas kabut
2. Tiba — drone mendekat ke villa
3. Ruang — interior
4. Istirahat — kamar
5. Alam — fasilitas outdoor
6. Senja — drone menjauh + form reservasi

## Struktur

```
index.html
css/style.css
js/main.js
assets/videos/01-fog.mp4 … 06-evening-aerial.mp4
```

## Menjalankan

Harus lewat web server (bukan dibuka langsung sebagai file), misalnya:

```
python -m http.server 5500
```

Lalu buka http://localhost:5500/

## Catatan

- Frame video di-decode di browser (WebCodecs) lalu digambar ke `<canvas>` sesuai posisi scroll. Browser tanpa WebCodecs memakai fallback seek video biasa.
- Harga, alamat, kontak, dan angka statistik masih contoh.
- Form reservasi belum terhubung ke backend (lihat `TODO` di `js/main.js`).
