/**
 * The speech runtime and models Settings > Transcription offers. Every file is pinned by size and SHA-256: a download that does not
 * match is thrown away, so a changed file upstream shows up as a failed download, never as a different program running here.
 */

import { join } from "node:path";

/** A file to fetch: the runtime and the models are .tar.bz2 files with one top folder, which is dropped when unpacked. */
export type Archive = { url: string; bytes: number; sha256: string };

const SHERPA = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
export const RUNTIME_VERSION = "2.0.3";

/** sherpa-onnx's CPU build for each platform it ships one for, keyed by `${process.platform}-${process.arch}`. */
export const RUNTIMES: Readonly<Record<string, Archive>> = {
  "linux-x64": { url: `${SHERPA}/v${RUNTIME_VERSION}/sherpa-onnx-v${RUNTIME_VERSION}-linux-x64-shared-no-tts.tar.bz2`, bytes: 27_264_882, sha256: "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af" },
  "linux-arm64": { url: `${SHERPA}/v${RUNTIME_VERSION}/sherpa-onnx-v${RUNTIME_VERSION}-linux-aarch64-shared-cpu.tar.bz2`, bytes: 29_516_176, sha256: "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53" },
  "darwin-arm64": { url: `${SHERPA}/v${RUNTIME_VERSION}/sherpa-onnx-v${RUNTIME_VERSION}-osx-arm64-shared-no-tts.tar.bz2`, bytes: 20_241_643, sha256: "611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd" },
  "darwin-x64": { url: `${SHERPA}/v${RUNTIME_VERSION}/sherpa-onnx-v${RUNTIME_VERSION}-osx-x64-shared-no-tts.tar.bz2`, bytes: 22_792_603, sha256: "d44a9a15dfd318e4db403676056fd89a4984b363dd466a74f130928eb62a325d" },
};

export type SpeechModel = Archive & {
  id: string;
  name: string;
  /** A short label beside the name, or "" for none. */
  tag: string;
  description: string;
  /** What the row says it hears: "English", or how many languages. */
  languages: string;
  /** Hears more than English, for the language filter. */
  multilingual: boolean;
  /** The flags that load the model from its folder into `sherpa-onnx-vad-with-offline-asr`. */
  asr: (dir: string) => string[];
};

const ASR = `${SHERPA}/asr-models`;

/** Silero VAD, which finds the pauses a recording is cut at. A plain .onnx file, fetched with the runtime. */
export const VAD: Archive = { url: `${ASR}/silero_vad.onnx`, bytes: 643_854, sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" };

const parakeet = (dir: string) => [
  `--encoder=${join(dir, "encoder.int8.onnx")}`, `--decoder=${join(dir, "decoder.int8.onnx")}`, `--joiner=${join(dir, "joiner.int8.onnx")}`,
  `--tokens=${join(dir, "tokens.txt")}`, "--model-type=nemo_transducer",
];
const whisper = (name: string) => (dir: string) => [
  `--whisper-encoder=${join(dir, `${name}-encoder.int8.onnx`)}`, `--whisper-decoder=${join(dir, `${name}-decoder.int8.onnx`)}`,
  `--tokens=${join(dir, `${name}-tokens.txt`)}`, "--model-type=whisper",
];
const moonshine = (dir: string) => [
  `--moonshine-encoder=${join(dir, "encoder_model.ort")}`, `--moonshine-merged-decoder=${join(dir, "decoder_model_merged.ort")}`, `--tokens=${join(dir, "tokens.txt")}`,
];

/** In the order Settings lists them. */
export const MODELS: readonly SpeechModel[] = [
  {
    id: "parakeet-v2", name: "Parakeet TDT 0.6B v2", tag: "Recommended", description: "Best all-round choice for English. Quick on a CPU.", languages: "English", multilingual: false,
    url: `${ASR}/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`, bytes: 482_440_461, sha256: "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714", asr: parakeet,
  },
  {
    id: "whisper-small", name: "Whisper Small", tag: "", description: "Hears 99 languages and finds the language itself.", languages: "99 languages", multilingual: true,
    url: `${ASR}/sherpa-onnx-whisper-small.tar.bz2`, bytes: 639_387_718, sha256: "486a46afbb7ba798507190ffe02fea2dd726049af212e774537efac6afb210a6", asr: whisper("small"),
  },
  {
    id: "parakeet-v3", name: "Parakeet TDT 0.6B v3", tag: "", description: "Parakeet's accuracy for 25 European languages.", languages: "25 languages", multilingual: true,
    url: `${ASR}/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`, bytes: 487_211_443, sha256: "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9", asr: parakeet,
  },
  {
    id: "moonshine-tiny", name: "Moonshine Tiny", tag: "Smallest", description: "Light enough for an old laptop or a Raspberry Pi.", languages: "English", multilingual: false,
    url: `${ASR}/sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2`, bytes: 29_858_559, sha256: "9ec31b342d8fa3240c3b81b8f82e1cf7e3ac467c93ca5a999b741d5887164f8d", asr: moonshine,
  },
  {
    id: "whisper-base", name: "Whisper Base", tag: "", description: "Small and multilingual. Less accurate than Small.", languages: "99 languages", multilingual: true,
    url: `${ASR}/sherpa-onnx-whisper-base.tar.bz2`, bytes: 207_557_382, sha256: "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de", asr: whisper("base"),
  },
  {
    id: "whisper-turbo", name: "Whisper Large v3 Turbo", tag: "Most accurate", description: "The most accurate here, and the slowest.", languages: "99 languages", multilingual: true,
    url: `${ASR}/sherpa-onnx-whisper-turbo.tar.bz2`, bytes: 563_790_207, sha256: "b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22", asr: whisper("turbo"),
  },
];
