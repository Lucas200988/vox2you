# Vídeo animado: Agenda de eventos ABEE-MT 2026

Vídeo vertical (1080x1920, 82 s, sem áudio) para compartilhar no WhatsApp.

- `agenda-abee-mt-2026.mp4`: arquivo pronto (cerca de 3 MB).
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
