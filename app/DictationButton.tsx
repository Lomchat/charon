'use client';
import { dictationLangLabel } from './dictation';
import { IconMic } from './icons';
import { useDictationLang, type Dictation } from './useDictation';

/** The composer's microphone; absent where the browser cannot dictate. */
export default function DictationButton({ dictation, onToggle }: { dictation: Dictation; onToggle: () => void }) {
  const lang = useDictationLang();
  if (!dictation.supported) return null;
  const { phase, heard } = dictation;
  const [cls, label, title] = {
    off: ['', 'dictate', `Dictate in ${dictationLangLabel(lang)}\nOther language: Settings › General`],
    waiting: [' is-waiting', 'cancel dictation', 'Waiting for the browser (Esc)\nIts question or its download'],
    live: [' is-on', 'stop dictation', 'Stop dictation (Esc)'],
  }[phase] as [string, string, string];
  return (
    <button type="button" className={`ci-mic${cls}${heard ? ' is-heard' : ''}`}
      // The caret stays in the text: that is where the words go.
      onMouseDown={(e) => e.preventDefault()} onClick={onToggle}
      aria-pressed={phase === 'live'} aria-busy={phase === 'waiting'} aria-label={label} title={title}>
      {phase === 'live' ? <span className="ci-mic-bars" aria-hidden="true"><i /><i /><i /><i /></span> : <IconMic />}
    </button>
  );
}
