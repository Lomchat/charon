'use client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { showNotice } from './dialogs';
import {
  currentDictationLang, DEFAULT_DICTATION_LANG, glue, moveSpan, spliceSpeech, subscribeDictationLang,
  type DictationLang, type SpeechSpan,
} from './dictation';
import { useLatest } from './useStable';

// The browser's own speech recognition (Chrome: Google's), typed here to the
// part we use: TypeScript's DOM library has no `SpeechRecognition`.
type SpeechResult = { readonly isFinal: boolean; readonly 0: { readonly transcript: string } };
type Recogniser = {
  lang: string; continuous: boolean; interimResults: boolean; unspokenPunctuation?: boolean;
  start(): void; stop(): void; abort(): void;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onresult: ((e: { results: ArrayLike<SpeechResult> }) => void) | null;
};
type RecogniserCtor = new () => Recogniser;

function recogniserCtor(): RecogniserCtor | null {
  if (typeof window === 'undefined' || !window.isSecureContext) return null;
  // iOS exposes the API to home-screen apps, where it always fails.
  if ((navigator as { standalone?: boolean }).standalone) return null;
  const w = window as unknown as { SpeechRecognition?: RecogniserCtor; webkitSpeechRecognition?: RecogniserCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Chrome ends a run by itself after a few silent seconds: a pause to think
 *  keeps the microphone on, a forgotten one is turned off. */
const SILENCE_MS = 30_000;
/** Nobody reads and answers a prompt faster than this. */
const PROMPT_MS = 800;
/** Android has no continuous mode, and hands every guess of its one sentence
 *  over as a "final" result: the last one is the sentence so far. */
const oneSentence = () => /Android/i.test(navigator.userAgent);

const NOTICES: Record<string, [title: string, body: string]> = {
  'not-allowed': ['Microphone blocked', 'Allow the microphone for this site in the browser, then try again.'],
  'audio-capture': ['No microphone found', 'Plug one in, or pick one in the browser’s site settings.'],
};
const UNAVAILABLE: [title: string, body: string] = ['Dictation unavailable', 'This browser could not reach its speech service. Chrome has one.'];

type Run = {
  rec: Recogniser;
  /** False once the user (or the silence) stopped it. */
  wanted: boolean;
  /** The browser is listening. Before that it may be asking: for the
   *  microphone (Chrome), for a model to download (Firefox). */
  live: boolean;
  /** The text as this run last wrote it, and its unconfirmed words in it. */
  text: string;
  span: SpeechSpan | null;
  /** Results already settled: written for good, or the user edited them. */
  done: number;
  startedAt: number;
  heardAt: number;
};

export type Dictation = {
  supported: boolean;
  /** `waiting`: clicked, the browser not listening yet (its own prompt is up,
   *  or it is downloading). Nothing said then is heard. */
  phase: 'off' | 'waiting' | 'live';
  /** Somebody is speaking right now. */
  heard: boolean;
  toggle: () => void;
  /** Off at once: what was still being recognised stays as it reads. */
  cancel: () => void;
};

export function useDictation(io: {
  read: () => { text: string; caret: number };
  write: (text: string, caret: number) => void;
}): Dictation {
  const [phase, setPhase] = useState<Dictation['phase']>('off');
  const [heard, setHeard] = useState(false);
  const run = useRef<Run | null>(null);
  const latest = useLatest(io);

  const cancel = useCallback(() => {
    const r = run.current;
    if (!r) return;
    run.current = null;
    setPhase('off');
    setHeard(false);
    r.rec.abort();
  }, []);

  const start = useCallback(() => {
    const Ctor = recogniserCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    const single = oneSentence();
    const r: Run = { rec, wanted: true, live: false, text: '', span: null, done: 0, startedAt: Date.now(), heardAt: Date.now() };
    const mine = () => run.current === r;
    const off = () => {
      if (!mine()) return;
      run.current = null;
      setPhase('off');
      setHeard(false);
    };
    // Counted from here, not from the click: the prompt may have stayed a while.
    const live = () => {
      if (!mine() || r.live) return;
      r.live = true;
      r.startedAt = r.heardAt = Date.now();
      setPhase('live');
    };
    rec.lang = currentDictationLang();
    rec.continuous = !single;
    rec.interimResults = true;
    if ('unspokenPunctuation' in rec) rec.unspokenPunctuation = true;
    rec.onstart = live;
    rec.onspeechstart = () => { live(); if (mine()) setHeard(true); };
    rec.onspeechend = () => { if (mine()) setHeard(false); };
    rec.onresult = ({ results }) => {
      if (!mine()) return;
      live();
      r.heardAt = Date.now();
      const { text, caret } = latest.current.read();
      const at = r.span ? moveSpan(r.text, text, r.span) : { start: caret, end: caret };
      if (!at) {
        // Edited (or sent) while being recognised: the rest of that sentence
        // would write it twice.
        r.span = null;
        r.done = results.length;
        if (single) { off(); rec.abort(); }
        return;
      }
      let finals = '';
      let interim = '';
      const words = (i: number) => results[i]![0].transcript.trim();
      if (single) interim = results.length ? words(results.length - 1) : '';
      else {
        for (let i = r.done; i < results.length; i++) {
          if (results[i]!.isFinal) { finals = glue(finals, words(i)); r.done = i + 1; }
          else interim = glue(interim, words(i));
        }
      }
      if (!finals && !interim && !r.span) return;
      const next = spliceSpeech(text, at, finals, interim, caret);
      r.span = next.span;
      r.text = next.text;
      latest.current.write(next.text, next.caret);
    };
    rec.onerror = ({ error }) => {
      if (!mine() || error === 'no-speech') return;
      r.wanted = false;
      // Refused at once: blocked earlier, nothing on screen says why. Later:
      // the user just said no to the browser's prompt.
      const declined = error === 'not-allowed' && !r.live && Date.now() - r.startedAt > PROMPT_MS;
      if (error !== 'aborted' && !declined) void showNotice(...(NOTICES[error] ?? UNAVAILABLE));
    };
    rec.onend = () => {
      if (!mine()) return;
      const now = Date.now();
      if (!r.wanted || single || now - r.heardAt > SILENCE_MS || now - r.startedAt < 500) { off(); return; }
      r.span = null;
      r.done = 0;
      r.startedAt = now;
      try { rec.start(); } catch { off(); }
    };
    run.current = r;
    setPhase('waiting');
    try { rec.start(); } catch { off(); }
  }, [latest]);

  const toggle = useCallback(() => {
    const r = run.current;
    if (!r) { start(); return; }
    if (!r.wanted) return;
    if (!r.live) { cancel(); return; }
    // `stop`, not `abort`: the last words still come, then `onend`.
    r.wanted = false;
    setHeard(false);
    r.rec.stop();
  }, [start, cancel]);

  // Another session, or the composer left the screen (`<Activity>` runs this too).
  useEffect(() => cancel, [cancel]);

  return { supported: recogniserCtor() !== null, phase, heard, toggle, cancel };
}

export function useDictationLang(): DictationLang {
  return useSyncExternalStore(subscribeDictationLang, currentDictationLang, () => DEFAULT_DICTATION_LANG);
}
