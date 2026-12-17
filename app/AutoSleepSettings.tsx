'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import {
  AUTO_SLEEP_HOURS, SUB_DELETE_HOURS, SUB_SLEEP_HOURS, autoSleepHours, autoSleepLabel, isDozing,
  isRetiredSubSession, subDeleteHours, subSleepHours,
} from '@/lib/autoSleep';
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
 *  all" acts at once. `subSleep`/`subDelete`: the
 *  `sessions.sub_*_hours` of the same form. */
export default function AutoSleepSettings({ value, onChange, subSleep, onSubSleep, subDelete, onSubDelete }: {
  value: string | undefined;
  onChange: (next: string) => void;
  subSleep: string | undefined;
  onSubSleep: (next: string) => void;
  subDelete: string | undefined;
  onSubDelete: (next: string) => void;
}) {
  const dozing = useSessionList().filter((s) => isDozing(s) && !isRetiredSubSession(s));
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
      <SetRow label="Standby after" hint="No message, no background work">
        <Segmented label="Standby after" value={String(autoSleepHours(value))} onChange={onChange}
          options={AUTO_SLEEP_HOURS.map((h) => ({
            id: String(h), label: autoSleepLabel(h),
            title: h === 0 ? 'Never put an idle session on standby' : `On standby after ${autoSleepLabel(h)} idle`,
          }))} />
      </SetRow>
      <SetRow label="On standby"
        hint={waking ? `waking ${waking.done}/${waking.total}…`
          : failed ? `${failed} could not wake` : `${dozing.length} session${dozing.length === 1 ? '' : 's'}`}>
        <button type="button" className="st-btn" onClick={() => void wakeAll()} disabled={!!waking || dozing.length === 0}>
          Wake all
        </button>
      </SetRow>
      <SetRow label="Hide sub-sessions after" hint="Finished, nothing from you · a message from the parent wakes them">
        <Segmented label="Hide sub-sessions after" value={String(subSleepHours(subSleep))} onChange={onSubSleep}
          options={SUB_SLEEP_HOURS.map((h) => ({
            id: String(h), label: autoSleepLabel(h),
            title: h === 0 ? 'Like any other session' : `Asleep, behind the moon, after ${autoSleepLabel(h)} idle`,
          }))} />
      </SetRow>
      <SetRow label="Delete them after">
        <Segmented label="Delete sub-sessions after" value={String(subDeleteHours(subDelete))} onChange={onSubDelete}
          options={SUB_DELETE_HOURS.map((h) => ({
            id: String(h), label: autoSleepLabel(h),
            title: h === 0 ? 'Never delete a finished sub-session' : `Deleted after ${autoSleepLabel(h)} idle`,
          }))} />
      </SetRow>
    </SetCard>
  );
}
