'use client';
import { dictationLangLabel } from './dictation';
import { IconMic } from './icons';
import { useDictationLang, type Dictation } from './useDictation';

/** The composer's microphone; absent where the browser cannot dictate. */
export default function DictationButton({ dictation, onToggle }: { dictation: Dictation; onToggle: () => void }) {
  const lang = useDictationLang();
  if (!dictation.supported) return null;
  const { on, heard } = dictation;
  return (
    <button type="button" className={`ci-mic${on ? ' is-on' : ''}${heard ? ' is-heard' : ''}`}
      // The caret stays in the text: that is where the words go.
      onMouseDown={(e) => e.preventDefault()} onClick={onToggle}
      aria-pressed={on} aria-label={on ? 'stop dictation' : 'dictate'}
      title={on ? 'Stop dictation (Esc)' : `Dictate in ${dictationLangLabel(lang)}\nOther language: Settings › General`}>
      {on ? <span className="ci-mic-bars" aria-hidden="true"><i /><i /><i /><i /></span> : <IconMic />}
    </button>
  );
}
