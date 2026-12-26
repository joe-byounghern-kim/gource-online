import math
import os
import random
import struct
import wave
import zlib
from collections import defaultdict

# --- Configuration (Must match your Gource CLI flags) ---
LOG_FILE = "gource.log"
OUTPUT_WAV = "soundtrack.wav"
SECONDS_PER_DAY = 0.1   # Matches Gource: -s 0.1
AUTO_SKIP_SECONDS = 1.0 # Matches Gource: -a 1
SAMPLE_RATE = 44100

# C Major Pentatonic frequencies (prevents dissonance during fast bursts)
PENTATONIC_HZ = [261.63, 293.66, 329.63, 392.00, 440.00, 523.25, 587.33, 659.25, 783.99, 880.00]


def parse_gource_timeline(log_path, sec_per_day, auto_skip):
    events = []
    with open(log_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.strip().split("|")
            if len(parts) >= 4:
                ts = int(parts[0])
                user = parts[1]
                action = parts[2]
                filepath = parts[3]
                events.append((ts, user, action, filepath))

    events.sort(key=lambda x: x[0])
    if not events:
        return [], 0.0

    # Replicate Gource's timeline compression (-s and -a flags)
    sec_per_unix_sec = sec_per_day / 86400.0
    video_time = 0.0
    prev_ts = events[0][0]
    timed_events = []

    for ts, user, action, filepath in events:
        dt_real = ts - prev_ts
        dt_video = dt_real * sec_per_unix_sec
        if auto_skip > 0 and dt_video > auto_skip:
            dt_video = auto_skip
        video_time += dt_video
        prev_ts = ts
        timed_events.append((video_time, user, action, filepath))

    total_duration = video_time + 2.5  # Extra tail for final reverb/decay
    return timed_events, total_duration


def get_pan(username):
    # Deterministic stereo pan between -0.75 (left) and +0.75 (right)
    h = zlib.crc32(username.encode("utf-8")) & 0xFFFFFFFF
    return ((h / 0xFFFFFFFF) * 1.5) - 0.75


def get_pitch(filepath):
    ext = os.path.splitext(filepath)[1].lower()
    h = zlib.crc32(ext.encode("utf-8")) & 0xFFFFFFFF
    return PENTATONIC_HZ[h % len(PENTATONIC_HZ)]


def mix_tone(left_buf, right_buf, start_sec, duration, freq, action, pan, gain):
    start_idx = int(start_sec * SAMPLE_RATE)
    num_samples = int(duration * SAMPLE_RATE)
    end_idx = min(start_idx + num_samples, len(left_buf))

    pan_l = math.cos((pan + 1.0) * math.pi / 4.0)
    pan_r = math.sin((pan + 1.0) * math.pi / 4.0)

    for i in range(start_idx, end_idx):
        t = (i - start_idx) / SAMPLE_RATE
        progress = t / duration

        # Fast attack (5ms) + exponential decay
        attack = min(1.0, t / 0.005)
        env = attack * math.exp(-5.5 * progress)

        if action == "A":
            # Added: Rising harmonic chime (firework spark)
            sweep = freq * (1.0 + 0.15 * progress)
            sample = math.sin(2.0 * math.pi * sweep * t) + 0.3 * math.sin(4.0 * math.pi * sweep * t)
        elif action == "D":
            # Deleted: Falling low thud
            drop = (freq * 0.4) * (1.0 - 0.5 * progress)
            sample = math.sin(2.0 * math.pi * drop * t)
        else:
            # Modified: Crisp percussive pop
            pop = freq * (1.0 - 0.25 * progress)
            sample = math.sin(2.0 * math.pi * pop * t)

        val = sample * env * gain
        left_buf[i] += val * pan_l
        right_buf[i] += val * pan_r


def mix_burst_boom(left_buf, right_buf, start_sec, intensity):
    # Low-pass filtered white noise burst for large commits (CodeFireworks boom)
    duration = 0.65
    start_idx = int(start_sec * SAMPLE_RATE)
    num_samples = int(duration * SAMPLE_RATE)
    end_idx = min(start_idx + num_samples, len(left_buf))

    rng = random.Random(int(start_sec * 1000))
    lp_state = 0.0
    gain = min(0.35, 0.08 + intensity * 0.01)

    for i in range(start_idx, end_idx):
        t = (i - start_idx) / SAMPLE_RATE
        env = min(1.0, t / 0.02) * math.exp(-4.0 * (t / duration))
        white = rng.uniform(-1.0, 1.0)
        lp_state = 0.88 * lp_state + 0.12 * white  # Simple 1-pole low-pass filter
        val = lp_state * env * gain
        left_buf[i] += val
        right_buf[i] += val


def render_wav():
    print(f"Parsing {LOG_FILE}...")
    timed_events, duration = parse_gource_timeline(LOG_FILE, SECONDS_PER_DAY, AUTO_SKIP_SECONDS)
    if not timed_events:
        print("No events found in log.")
        return

    total_samples = int(duration * SAMPLE_RATE)
    left_buf = [0.0] * total_samples
    right_buf = [0.0] * total_samples

    # Group events into 50ms buckets to manage polyphony and detect big bursts
    buckets = defaultdict(list)
    for ev in timed_events:
        bucket_key = int(ev[0] * 20)
        buckets[bucket_key].append(ev)

    print(f"Synthesizing {len(timed_events)} events over {duration:.2f}s...")
    for _, group in buckets.items():
        # If more than 8 files change at once, trigger a firework boom
        if len(group) >= 8:
            mix_burst_boom(left_buf, right_buf, group[0][0], len(group))

        # Cap simultaneous voices per 50ms window to avoid muddiness
        active = group[:12]
        gain = 0.22 / math.sqrt(len(active))

        for v_time, user, action, filepath in active:
            pitch = get_pitch(filepath)
            pan = get_pan(user)
            tone_len = 0.22 if action == "A" else 0.12
            mix_tone(left_buf, right_buf, v_time, tone_len, pitch, action, pan, gain)

    print(f"Writing {OUTPUT_WAV}...")
    with wave.open(OUTPUT_WAV, "w") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)

        frames = bytearray()
        for l_val, r_val in zip(left_buf, right_buf):
            # Soft-clip limiter (tanh) prevents distortion during heavy merges
            l_int = int(math.tanh(l_val) * 32767)
            r_int = int(math.tanh(r_val) * 32767)
            frames.extend(struct.pack("<hh", l_int, r_int))
        wf.writeframes(frames)

    print("Done!")


if __name__ == "__main__":
    render_wav()
