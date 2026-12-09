"""Trilha original e instrumental para o vídeo da agenda ABEE-MT 2026.
96 BPM, dó maior, 82 s. Tudo sintetizado aqui, sem amostras de terceiros."""
import numpy as np
from scipy.signal import butter, sosfilt, fftconvolve
from scipy.io import wavfile

SR = 44100
T = 82.0
N = int(SR * T)
BPM = 96
BEAT = 60 / BPM          # 0.625 s
BAR = 4 * BEAT           # 2.5 s
rng = np.random.default_rng(7)


def mtof(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def zeros():
    return np.zeros((2, N))


def put(bus, start, sig, pl=1.0, pr=1.0):
    i = int(start * SR)
    if i >= N or i < 0:
        return
    n = min(len(sig), N - i)
    bus[0, i:i + n] += sig[:n] * pl
    bus[1, i:i + n] += sig[:n] * pr


def lp(x, fc, order=2):
    return sosfilt(butter(order, fc, 'low', fs=SR, output='sos'), x)


def hp(x, fc, order=2):
    return sosfilt(butter(order, fc, 'high', fs=SR, output='sos'), x)


def bp(x, lo, hi, order=2):
    return sosfilt(butter(order, [lo, hi], 'band', fs=SR, output='sos'), x)


# ---------------- harmonia ----------------
CH = {  # notas do pad (midi), raiz do baixo (midi)
    'C': ([55, 60, 64, 67], 36),
    'G': ([55, 59, 62, 67], 43),
    'Am': ([57, 60, 64, 69], 45),
    'F': ([57, 60, 65, 69], 41),
    'Em': ([55, 59, 64, 67], 40),
}
prog = (['C', 'G', 'Am', 'F'] * 2 + ['Am', 'F', 'C', 'G'] * 2 +
        ['C', 'G', 'Am', 'F'] * 2 + ['F', 'G', 'C', 'Am', 'F', 'G', 'Em', 'Am'] + ['C'])
NB = len(prog)  # 33 compassos

BREAK = {17, 18}                     # cena da citação: sem bateria
def drums_on(b): return 2 <= b <= 31 and b not in BREAK
def clap_on(b): return 4 <= b <= 31 and b not in BREAK
def bass_on(b): return 1 <= b <= 31 or b == 32

# ---------------- instrumentos ----------------
def pad_chord(notes, dur):
    n = int(dur * SR)
    t = np.arange(n) / SR
    sig = np.zeros(n)
    for m in notes:
        f = mtof(m)
        for det in (-7, 0, 7):
            ff = f * 2 ** (det / 1200)
            sig += 2 * ((ff * t) % 1) - 1
    sig /= len(notes) * 3
    env = np.minimum(1, t / 0.4) * (1 - np.clip((t - (dur - 0.7)) / 0.7, 0, 1))
    return sig * env


def pluck(m, dur=1.3):
    n = int(dur * SR)
    t = np.arange(n) / SR
    f = mtof(m)
    s = (np.sin(2 * np.pi * f * t) +
         0.45 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t * 7) +
         0.2 * np.sin(2 * np.pi * 3 * f * t) * np.exp(-t * 11))
    env = np.minimum(1, t / 0.004) * np.exp(-t * 5.2)
    return s * env * 0.5


def bass_note(m, dur):
    n = int((dur + 0.1) * SR)
    t = np.arange(n) / SR
    f = mtof(m)
    s = (np.sin(2 * np.pi * f * t) + 0.35 * np.sin(2 * np.pi * 2 * f * t) +
         0.12 * np.sin(2 * np.pi * 3 * f * t))
    env = np.minimum(1, t / 0.006) * np.where(t < dur, 1.0, np.exp(-(t - dur) * 55)) * np.exp(-t * 0.9)
    return s * env


def kick():
    n = int(0.45 * SR)
    t = np.arange(n) / SR
    f = 46 + 80 * np.exp(-t * 30)
    ph = 2 * np.pi * np.cumsum(f) / SR
    s = np.sin(ph) * np.exp(-t * 9.5)
    s += 0.25 * np.exp(-t * 400) * rng.standard_normal(n)
    return s * 0.95


def clap():
    n = int(0.35 * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n)
    env = np.zeros(n)
    for off in (0.0, 0.011, 0.023):
        i = int(off * SR)
        env[i:] += np.exp(-(t[:n - i]) * 55) * 0.7
    env += np.exp(-t * 16) * 0.45
    return bp(noise * env, 900, 3800) * 0.9


HAT_NOISE = hp(rng.standard_normal(N), 7000)
def hat(t0, length=0.05, decay=90):
    i = int(t0 * SR)
    n = int(length * SR)
    t = np.arange(n) / SR
    return HAT_NOISE[i:i + n] * np.exp(-t * decay)


# ---------------- barramentos ----------------
pad = np.zeros(N)
arp = zeros()
bass = zeros()
drum = zeros()
kick_times = []

kick_s = kick()
clap_s = clap()
ARP_IDX = [0, 1, 2, 3, 2, 3, 2, 1]
BASS_PAT = [(0.0, 1.0, 0), (1.5, 0.5, 0), (2.0, 1.0, 0), (3.5, 0.5, 12)]

for b, name in enumerate(prog):
    notes, root = CH[name]
    s = b * BAR
    last = (b == NB - 1)
    dur = (BAR + 0.7) if not last else 3.0
    p = pad_chord(notes, dur)
    i = int(s * SR)
    n = min(len(p), N - i)
    pad[i:i + n] += p[:n]

    # arpejo em colcheias
    up = [m + 12 for m in notes]
    steps = 8 if not last else 1
    for k in range(steps):
        m = up[ARP_IDX[k]]
        g = 1.0 if k in (0, 4) else 0.78
        if b < 2:
            g *= 0.8
        pan = 0.5 + (0.22 if k % 2 else -0.22)
        put(arp, s + k * BEAT / 2, pluck(m), g * (1 - pan) * 1.4, g * pan * 1.4)

    # baixo
    if bass_on(b):
        if last:
            put(bass, s, bass_note(root, 2.2), 0.34, 0.34)
        else:
            bg = 0.18 if b in BREAK else 0.34
            for pos, ln, octv in BASS_PAT:
                put(bass, s + pos * BEAT, bass_note(root + octv, ln * BEAT * 0.92), bg, bg)

    # bateria
    if drums_on(b):
        for q in range(4):
            tk = s + q * BEAT
            put(drum, tk, kick_s, 0.9, 0.9)
            kick_times.append(tk)
        if clap_on(b):
            for q in (1, 3):
                put(drum, s + q * BEAT, clap_s, 0.42, 0.42)
        for e in range(8):
            th = s + e * BEAT / 2
            g = 0.34 if e % 2 else 0.17
            h = hat(th)
            put(drum, th, h, g * 0.9, g * 1.1)

# riser antes da volta da bateria (compasso 18) e prato final (compasso 32)
rs, rl = 18 * BAR, BAR
rt = np.arange(int(rl * SR)) / SR
riser = hp(rng.standard_normal(len(rt)), 2500) * (rt / rl) ** 2 * 0.22
put(drum, rs, riser, 1, 1)
cs = 32 * BAR
ct = np.arange(int(3.0 * SR)) / SR
crash = hp(rng.standard_normal(len(ct)), 4500) * np.exp(-ct * 1.7) * 0.32
put(drum, cs, crash, 0.9, 1.0)
put(drum, cs, kick_s, 0.9, 0.9)

# ---------------- processamento ----------------
pad = lp(pad, 1500)
pad_st = np.stack([pad, np.roll(pad, int(0.011 * SR))])

duck = np.ones(N)
for tk in kick_times:
    i = int(tk * SR)
    n = min(int(0.4 * SR), N - i)
    tt = np.arange(n) / SR
    duck[i:i + n] = np.minimum(duck[i:i + n], 1 - 0.5 * np.exp(-tt / 0.15))
pad_st *= duck * 0.34
arp *= (0.55 + 0.45 * duck)
bass *= duck

# eco "ping-pong" no arpejo
arp_e = arp.copy()
for k, g in ((1, 0.35), (2, 0.15)):
    d = int(0.46875 * SR * k)
    arp_e[0, d:] += arp[1, :-d] * g
    arp_e[1, d:] += arp[0, :-d] * g

# reverb simples
rl_ = int(1.6 * SR)
tt = np.arange(rl_) / SR
ir = np.stack([rng.standard_normal(rl_), rng.standard_normal(rl_)]) * np.exp(-tt * 3.4)
ir = np.stack([lp(ir[0], 5000), lp(ir[1], 5000)])
ir /= np.sqrt((ir ** 2).sum(axis=1, keepdims=True))
send = pad_st * 0.7 + arp_e * 0.8
wet = np.stack([fftconvolve(send[0], ir[0])[:N], fftconvolve(send[1], ir[1])[:N]])

mix = pad_st + arp_e * 0.9 + bass + drum * 0.8 + wet * 0.22

# fades e limitação suave
fi = np.minimum(1, np.arange(N) / (0.3 * SR))
fo = np.clip((N - np.arange(N)) / (1.8 * SR), 0, 1)
mix *= fi * fo
mix /= np.max(np.abs(mix)) / 0.9
mix = np.tanh(mix * 1.15) / np.tanh(1.15)

wavfile.write('trilha.wav', SR,
              (mix.T * 32767 * 0.95).astype(np.int16))
print('ok', N / SR, 's', 'pico', float(np.max(np.abs(mix))))
