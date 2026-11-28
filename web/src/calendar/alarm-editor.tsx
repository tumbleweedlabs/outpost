import { useRef } from 'react';

export type AlarmDraft = { key: number; position?: number; minutes: string };

export function AlarmEditor({ alarms, otherAlarms, onChange }: {
  alarms: AlarmDraft[];
  otherAlarms: number;
  onChange: (alarms: AlarmDraft[]) => void;
}) {
  const nextKey = useRef(-1);
  return (
    <fieldset className="calendar-alarm-fields">
      <legend>Reminders</legend>
      {alarms.map((alarm, index) => (
        <div className="calendar-alarm-row" key={alarm.key}>
          <label>Minutes before start
            <input type="number" name="alarm_offset" aria-label={`Minutes before start for reminder ${index + 1}`} required min={0} max={43200} step={1} value={alarm.minutes}
              onChange={(event) => {
                const minutes = event.currentTarget.value;
                onChange(alarms.map((row) => row.key === alarm.key ? { ...row, minutes } : row));
              }} />
          </label>
          <button type="button" className="secondary-button" aria-label={'Remove reminder ' + (index + 1)}
            onClick={() => onChange(alarms.filter((row) => row.key !== alarm.key))}>Remove</button>
        </div>
      ))}
      {otherAlarms > 0 && <small>{otherAlarms === 1 ? '1 additional native reminder is' : otherAlarms + ' additional native reminders are'} preserved in this event.</small>}
      <button type="button" className="secondary-button"
        onClick={() => onChange([...alarms, { key: nextKey.current--, minutes: '15' }])}>Add reminder</button>
    </fieldset>
  );
}
