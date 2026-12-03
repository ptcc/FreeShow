# Acoustic model of "LyricsAlignment-Multilingual" (Huang & Benetos, ISMIR 2025 LBD; trained on singing),
# re-implemented here; only the weights are loaded from the checkpoint (weights_only, no code from the repo).
import sys, subprocess, time, numpy as np, torch, torch.nn as nn, torch.nn.functional as F, torchaudio

PHONES = ['a', 'aɪ', 'aʊ', 'b', 'd', 'dʒ', 'e', 'ee', 'eɪ', 'eː', 'f', 'h', 'i', 'iː', 'j',
          'k', 'l', 'm', 'n', 'o', 'oʊ', 'oː', 'p', 'r', 's', 'ss', 't', 'ts', 'tʃ', 'tː',
          'u', 'uː', 'v', 'w', 'x', 'y', 'z', 'æ', 'ç', 'ð', 'ŋ', 'ɐ', 'ɑː', 'ɑːɹ', 'ɑ̃',
          'ɔ', 'ɔː', 'ɔ̃', 'ə', 'ɚ', 'ɛ', 'ɛ̃', 'ɜ', 'ɜː', 'ɡ', 'ɣ', 'ɪ', 'ɲ', 'ɹ', 'ɾ', 'ʁ',
          'ʃ', 'ʊ', 'ʊɹ', 'ʌ', 'ʒ', 'ʝ', 'β', 'θ', ' ']  # 70 = unknown, 71 = blank
SPACE, UNK, BLANK = 69, 70, 71
RES = 256 / 22050 * 3

class LN(nn.Module):
    def __init__(s, n): super().__init__(); s.layer_norm = nn.LayerNorm(n)
    def forward(s, x): return s.layer_norm(x.transpose(2, 3)).transpose(2, 3)

class ResCNN(nn.Module):
    def __init__(s, c):
        super().__init__()
        s.cnn1 = nn.Conv2d(c, c, 3, 1, 1); s.cnn2 = nn.Conv2d(c, c, 3, 1, 1)
        s.layer_norm1 = LN(128); s.layer_norm2 = LN(128)
    def forward(s, x):
        r = x
        x = s.cnn1(F.gelu(s.layer_norm1(x)))
        x = s.cnn2(F.gelu(s.layer_norm2(x)))
        return x + r

class BiLSTM(nn.Module):
    def __init__(s, i, h, bf): super().__init__(); s.BiLSTM = nn.LSTM(i, h, 1, batch_first=bf, bidirectional=True)
    def forward(s, x): return s.BiLSTM(x)[0]

class Acoustic(nn.Module):
    def __init__(s, rnn=256, feats=32, ncls=72):
        super().__init__()
        s.cnn_layers = nn.Sequential(nn.Conv2d(1, feats, 3, 1, 1), nn.ReLU())
        s.rescnn_layers = nn.Sequential(ResCNN(feats))
        s.maxpooling = nn.MaxPool2d((2, 3))
        s.fully_connected = nn.Linear(feats * 64, rnn)
        # (the original passes batch_first=False to the 2nd and 3rd layers; kept as trained)
        s.bilstm = nn.Sequential(BiLSTM(rnn, rnn, True), BiLSTM(rnn * 2, rnn, False), BiLSTM(rnn * 2, rnn, False))
        s.classifier = nn.Sequential(nn.Linear(rnn * 2, ncls))
    def forward(s, x):
        x = s.maxpooling(s.rescnn_layers(s.cnn_layers(x)))
        b, c, f, t = x.size()
        x = s.fully_connected(x.view(b, c * f, t).transpose(1, 2))
        return s.classifier(s.bilstm(x))

def load(checkpoint):
    m = Acoustic()
    ck = torch.load(checkpoint, map_location="cpu", weights_only=True)
    m.load_state_dict(ck["model_state_dict"])
    m.eval()
    return m, torchaudio.transforms.MelSpectrogram(sample_rate=22050, n_mels=128, n_fft=512)

def emissions(m, mel, audio16k):
    x = torchaudio.functional.resample(torch.from_numpy(audio16k.copy())[None], 16000, 22050)
    with torch.no_grad():
        lp = torch.log_softmax(m(mel(x).unsqueeze(1)), 2)[0].numpy()
    return lp[: int(x.shape[1] / 22050 // RES)]

if __name__ == "__main__":
    m, mel = load(sys.argv[1])
    pcm = subprocess.run(["ffmpeg", "-v", "quiet", "-i", sys.argv[2], "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], capture_output=True).stdout
    a = np.frombuffer(pcm, np.float32)
    t0 = time.time(); lp = emissions(m, mel, a)
    print(f"{len(a)/16000:.0f}s audio -> {time.time()-t0:.1f}s, frames {lp.shape}")
    ids = lp.argmax(1); prev = -1; line = ''; t = 0
    for i, x in enumerate(ids):
        if x != prev and x != BLANK:
            if i * RES - t > 10: print('%5.0f %s' % (t, line)); line = ''; t = i * RES
            line += '_' if x == SPACE else PHONES[x] if x < UNK else '?'
        prev = x
    print('%5.0f %s' % (t, line))
