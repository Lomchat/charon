'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { AUTO_SLEEP_HOURS, autoSleepHours, autoSleepLabel, isDozing } from '@/lib/autoSleep';
import { useSessionList } from './sync/summaryStore';
import { Segmented, SetCard, SetRow } from './SettingsKit';

/** How many wakes run at once: each one starts a provider CLI on its VPS. */
const WAKE_LANES = 2;

/** Resume every id, WAKE_LANES at a time; answers how many failed. */
async function wakeEach(ids: string[], onProgress: (done: number) => void): Promise<number> {
  let next = 0;
  let done = 0;
  let errors = 0;
  const lane = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try { await api.resumeSession(id); } catch { errors++; }
      onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WAKE_LANES, ids.length) }, lane));
  return errors;
}

/** Settings › General: auto-sleep of idle sessions (§14.137). `value` is the
 *  form's `sessions.auto_sleep_hours`, saved with the rest of the form; "Wake
 *  all" acts at once. */
export default function AutoSleepSettings({ value, onChange }: {
  value: string | undefined;
  onChange: (next: string) => void;
}) {
  const dozing = useSessionList().filter(isDozing);
  const [waking, setWaking] = useState<{ done: number; total: number } | null>(null);
  const [failed, setFailed] = useState(0);

  const wakeAll = async () => {
    const ids = dozing.map((s) => s.id);
    if (!ids.length) return;
    setFailed(0);
    setWaking({ done: 0, total: ids.length });
    const errors = await wakeEach(ids, (done) => setWaking({ done, total: ids.length }));
    setWaking(null);
    setFailed(errors);
  };

  return (
    <SetCard title="Idle sessions" aside="Whole hub">
      <SetRow label="Auto-sleep after" hint="No message, no background work">
        <Segmented label="Auto-sleep after" value={String(autoSleepHours(value))} onChange={onChange}
          options={AUTO_SLEEP_HOURS.map((h) => ({
            id: String(h), label: autoSleepLabel(h),
            title: h === 0 ? 'Never put an idle session to sleep' : `Put to sleep after ${autoSleepLabel(h)} idle`,
          }))} />
      </SetRow>
      <SetRow label="Dozing now"
        hint={waking ? `waking ${waking.done}/${waking.total}…`
          : failed ? `${failed} could not wake` : `${dozing.length} session${dozing.length === 1 ? '' : 's'}`}>
        <button type="button" className="st-btn" onClick={() => void wakeAll()} disabled={!!waking || dozing.length === 0}>
          Wake all
        </button>
      </SetRow>
    </SetCard>
  );
}
