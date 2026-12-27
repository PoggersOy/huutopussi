/** Sound + haptics switches (this device only), shared by Home and the table. */
import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canVibrate,
  getHapticsOn,
  getSoundOn,
  setHapticsOn,
  setSoundOn,
  subscribePrefs,
} from '../feedback';

function PrefRow({
  label,
  on,
  onChange,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own layout quirks
    <div className="prefrow" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="seg">
        {[true, false].map((value) => (
          <button
            type="button"
            key={String(value)}
            className="seg__opt"
            aria-pressed={on === value}
            onClick={() => onChange(value)}
          >
            {t(value ? 'common.on' : 'common.off')}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FeedbackPrefs() {
  const { t } = useTranslation();
  const soundOn = useSyncExternalStore(subscribePrefs, getSoundOn, getSoundOn);
  const hapticsOn = useSyncExternalStore(subscribePrefs, getHapticsOn, getHapticsOn);
  return (
    <>
      <PrefRow label={t('home.prefs.sound')} on={soundOn} onChange={setSoundOn} />
      {canVibrate() && (
        <PrefRow label={t('home.prefs.haptics')} on={hapticsOn} onChange={setHapticsOn} />
      )}
    </>
  );
}
