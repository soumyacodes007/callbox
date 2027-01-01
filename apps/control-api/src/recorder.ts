import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const RATE = 8000;
const SILENCE = 0xff;
type Clip = { at: number; audio: Buffer };

function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(58);
  header.write("RIFF", 0);
  header.writeUInt32LE(50 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(18, 16);
  header.writeUInt16LE(7, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(8, 34);
  header.writeUInt16LE(0, 36);
  header.write("fact", 38);
  header.writeUInt32LE(4, 42);
  header.writeUInt32LE(dataBytes / 2, 46);
  header.write("data", 50);
  header.writeUInt32LE(dataBytes, 54);
  return header;
}

export type Recorder = ReturnType<typeof createRecorder>;

export function createRecorder(now: () => number = Date.now) {
  const startedAt = now();
  const caller: Clip[] = [];
  const agent: Clip[] = [];
  let callerEnd = 0;
  const sampleAt = (ms: number) => Math.max(0, Math.round(((ms - startedAt) * RATE) / 1000));

  return {
    caller(audio: Buffer) {
      const arrived = sampleAt(now()) - audio.length;
      const at = arrived - callerEnd > RATE / 5 ? arrived : callerEnd;
      caller.push({ at, audio });
      callerEnd = at + audio.length;
    },
    agent(audio: Buffer, playsAtMs: number) {
      agent.push({ at: sampleAt(playsAtMs), audio });
    },
    cutAgent(atMs = now()) {
      const cut = sampleAt(atMs);
      for (let last = agent.at(-1); last && last.at + last.audio.length > cut; last = agent.at(-1)) {
        agent.pop();
        if (last.at < cut) {
          agent.push({ at: last.at, audio: last.audio.subarray(0, cut - last.at) });
          break;
        }
      }
    },
    wav(): Buffer {
      const length = Math.max(0, ...[caller.at(-1), agent.at(-1)].map((clip) => (clip ? clip.at + clip.audio.length : 0)));
      const data = Buffer.alloc(length * 2, SILENCE);
      for (const [channel, clips] of [caller, agent].entries()) {
        for (const { at, audio } of clips) {
          for (let i = 0; i < audio.length; i++) data[(at + i) * 2 + channel] = audio[i]!;
        }
      }
      return Buffer.concat([wavHeader(data.length), data]);
    },
    async save(file: string) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, this.wav(), { mode: 0o600 });
    },
  };
}
