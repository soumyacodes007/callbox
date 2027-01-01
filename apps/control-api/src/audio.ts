const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

const decodeTable = new Int16Array(256);
for (let index = 0; index < 256; index++) {
  const value = ~index & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  decodeTable[index] = sign ? -sample : sample;
}

function encodeSample(sample: number): number {
  let sign = 0;
  let magnitude = sample;
  if (magnitude < 0) {
    sign = 0x80;
    magnitude = -magnitude;
  }
  if (magnitude > MULAW_CLIP) magnitude = MULAW_CLIP;
  magnitude += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent--;
  }
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function buildLowPassKernel(taps: number, cutoffRatio: number): Float64Array {
  const kernel = new Float64Array(taps);
  const center = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - center;
    const sinc = n === 0 ? 2 * cutoffRatio : Math.sin(2 * Math.PI * cutoffRatio * n) / (Math.PI * n);
    const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    kernel[i] = sinc * hamming;
    sum += kernel[i]!;
  }
  for (let i = 0; i < taps; i++) kernel[i] = kernel[i]! / sum;
  return kernel;
}

const fir24to8 = buildLowPassKernel(15, 3600 / 24000);

export function mulawToPcm16(mulaw: Uint8Array): Int16Array {
  const pcm = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) pcm[i] = decodeTable[mulaw[i]!]!;
  return pcm;
}

export function pcm16ToMulaw(pcm: Int16Array): Uint8Array {
  const mulaw = new Uint8Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) mulaw[i] = encodeSample(pcm[i]!);
  return mulaw;
}

export function resamplePcm16(input: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (!input.length || fromRate === toRate) return input;
  if (fromRate === 24000 && toRate === 8000) {
    const half = (fir24to8.length - 1) >> 1;
    const outLength = Math.max(1, Math.floor(input.length / 3));
    const output = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const center = i * 3;
      let acc = 0;
      for (let t = 0; t < fir24to8.length; t++) {
        const idx = Math.min(input.length - 1, Math.max(0, center + t - half));
        acc += input[idx]! * fir24to8[t]!;
      }
      output[i] = Math.max(-32768, Math.min(32767, Math.round(acc)));
    }
    return output;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const low = Math.floor(pos);
    const high = Math.min(low + 1, input.length - 1);
    const weight = pos - low;
    output[i] = Math.round(input[low]! * (1 - weight) + input[high]! * weight);
  }
  return output;
}

export function mulawBase64ToPcm16k(mulawBase64: string): string {
  const raw = Buffer.from(mulawBase64, "base64");
  const pcm8k = mulawToPcm16(raw);
  const pcm16k = resamplePcm16(pcm8k, 8000, 16000);
  return Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength).toString("base64");
}

export function pcmBase64ToMulaw(pcmBase64: string, inputRate = 24000): string {
  const raw = Buffer.from(pcmBase64, "base64");
  const samples = Math.floor(raw.byteLength / 2);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) pcm[i] = raw.readInt16LE(i * 2);
  const pcm8k = resamplePcm16(pcm, inputRate, 8000);
  return Buffer.from(pcm16ToMulaw(pcm8k)).toString("base64");
}

export function createMulawEncoder() {
  const taps = fir24to8.length;
  const half = (taps - 1) >> 1;
  let pending = new Int16Array(0);
  let history = new Int16Array(taps - 1);

  return {
    reset() {
      pending = new Int16Array(0);
      history = new Int16Array(taps - 1);
    },
    encode(pcmBase64: string, inputRate = 24000): string {
      if (inputRate !== 24000) return pcmBase64ToMulaw(pcmBase64, inputRate);
      const raw = Buffer.from(pcmBase64, "base64");
      const incomingCount = Math.floor(raw.byteLength / 2);
      if (!incomingCount) return "";
      const combined = new Int16Array(history.length + pending.length + incomingCount);
      combined.set(history, 0);
      combined.set(pending, history.length);
      for (let i = 0; i < incomingCount; i++) {
        combined[history.length + pending.length + i] = raw.readInt16LE(i * 2);
      }
      const usable = pending.length + incomingCount;
      const outCount = Math.floor(usable / 3);
      if (!outCount) {
        pending = combined.slice(history.length);
        return "";
      }
      const mulaw = new Uint8Array(outCount);
      const baseOffset = history.length;
      for (let i = 0; i < outCount; i++) {
        const center = baseOffset + i * 3;
        let acc = 0;
        for (let t = 0; t < taps; t++) {
          const idx = Math.min(combined.length - 1, Math.max(0, center + t - half));
          acc += combined[idx]! * fir24to8[t]!;
        }
        const clamped = Math.max(-32768, Math.min(32767, Math.round(acc)));
        mulaw[i] = encodeSample(clamped);
      }
      const consumed = outCount * 3;
      const nextStart = baseOffset + consumed;
      history = combined.slice(nextStart - (taps - 1), nextStart);
      pending = combined.slice(nextStart);
      return Buffer.from(mulaw).toString("base64");
    },
  };
}

const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477];
const KEYPAD = ["123", "456", "789", "*0#"];
const TONE_SAMPLES = 1600;
const GAP_SAMPLES = 800;

export function dtmfTones(digits: string): Buffer {
  const tones: Int16Array[] = [];
  for (const digit of digits) {
    if (digit.toLowerCase() === "w") {
      tones.push(new Int16Array(4000));
      continue;
    }
    const row = KEYPAD.findIndex((keys) => keys.includes(digit));
    if (row < 0) continue;
    const low = ROWS[row]!;
    const high = COLUMNS[KEYPAD[row]!.indexOf(digit)]!;
    const tone = new Int16Array(TONE_SAMPLES + GAP_SAMPLES);
    for (let i = 0; i < TONE_SAMPLES; i++) {
      const at = (2 * Math.PI * i) / 8000;
      tone[i] = Math.round(8000 * (Math.sin(low * at) + Math.sin(high * at)));
    }
    tones.push(tone);
  }
  return Buffer.concat(tones.map((tone) => Buffer.from(pcm16ToMulaw(tone))));
}
