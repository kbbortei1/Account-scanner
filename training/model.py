"""The amount reader: a small CRNN (convolutions + bidirectional LSTM) read with CTC.

Input: grey image 1 x 32 x W (W a multiple of 4, normally 192), values scaled to -1..1.
Output: per time step (W/4 steps) scores over blank + "0123456789.-".
Small enough to run in the phone's browser (about 0.5 M weights).
"""
from __future__ import annotations

import torch
from torch import nn

from .synth import ALPHABET

N_CLASSES = 1 + len(ALPHABET)   # 0 = CTC blank


def _block(cin: int, cout: int) -> list[nn.Module]:
    return [nn.Conv2d(cin, cout, 3, padding=1, bias=False), nn.BatchNorm2d(cout), nn.ReLU(inplace=True)]


class AmountReader(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.cnn = nn.Sequential(
            *_block(1, 16), nn.MaxPool2d(2, 2),            # 16 x W/2
            *_block(16, 32), nn.MaxPool2d(2, 2),           # 8 x W/4
            *_block(32, 64), *_block(64, 64), nn.MaxPool2d((2, 1), (2, 1)),      # 4 x W/4
            *_block(64, 96), nn.MaxPool2d((2, 1), (2, 1)),                       # 2 x W/4
            nn.Conv2d(96, 128, (2, 1), bias=False), nn.BatchNorm2d(128), nn.ReLU(inplace=True),  # 1 x W/4
            nn.Dropout(0.1),
        )
        self.rnn = nn.LSTM(128, 96, num_layers=2, bidirectional=True, batch_first=True, dropout=0.1)
        self.head = nn.Linear(192, N_CLASSES)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """x: N x 1 x 32 x W  ->  N x T x C log-probabilities (T = W/4)."""
        f = self.cnn(x).squeeze(2).transpose(1, 2)     # N x T x 256
        f, _ = self.rnn(f)
        return self.head(f).log_softmax(-1)


def greedy_decode(logp: torch.Tensor) -> list[tuple[str, float]]:
    """Best path: drop repeats and blanks. Returns (text, mean confidence of kept steps)."""
    best = logp.argmax(-1)
    probs = logp.exp().max(-1).values
    out = []
    for seq, pr in zip(best.tolist(), probs.tolist()):
        text, conf, prev = [], [], 0
        for k, p in zip(seq, pr):
            if k != 0 and k != prev:
                text.append(ALPHABET[k - 1])
                conf.append(p)
            prev = k
        out.append(("".join(text), sum(conf) / len(conf) if conf else 0.0))
    return out
