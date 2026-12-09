# Vídeo animado: Agenda de eventos ABEE-MT 2026

Vídeo vertical (1080x1920, 82 s, sem áudio) para compartilhar no WhatsApp.

- `capa-agenda-abee-mt-2026.png`: capa em 1080x1920. O vídeo já começa com esta capa pronta,
  então a miniatura do WhatsApp (primeiro quadro) sai com ela.
- `agenda-abee-mt-2026-com-musica.mp4`: versão final com trilha (cerca de 5 MB).
- `agenda-abee-mt-2026.mp4`: a mesma versão, sem áudio (cerca de 3 MB).
- `musica/compose.py`: trilha original sintetizada em Python (numpy e scipy), 96 BPM, dó maior.
  Sem amostras de terceiros, então não há direitos autorais a conferir.
- `index.html`: as cenas e a coreografia. Para ajustar textos, edite aqui.
  A duração de cada cena está na lista `D` no final do arquivo.
- `render.js`: gera os quadros em JPEG com Playwright.
- `assets/`: logos e QR code usados.

Como gerar de novo:

```bash
node render.js /tmp/quadros
ffmpeg -framerate 30 -i /tmp/quadros/%05d.jpg -c:v libx264 -preset slow -crf 26 \
  -pix_fmt yuv420p -profile:v high -level 4.0 -movflags +faststart -an agenda-abee-mt-2026.mp4
```

Os patrocinadores vêm do site do FMEES (forumbess.abeemt.org.br).

Como juntar a trilha ao vídeo:

```bash
cd musica && python3 compose.py   # gera trilha.wav
ffmpeg -i ../agenda-abee-mt-2026.mp4 -i trilha.wav -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 160k \
  -af "loudnorm=I=-16:TP=-1.5:LRA=7" -shortest -movflags +faststart ../agenda-abee-mt-2026-com-musica.mp4
```
